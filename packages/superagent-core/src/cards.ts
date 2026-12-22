import { key } from "./ids.js";
import {
  latestReport,
  threadKey,
  type Decision,
  type Mandate,
  type Thread,
  type Ticket,
  type TicketInput,
  type Trigger,
  type TriggerAddressing,
  type TriggerDisposition
} from "./model.js";
import type { Candidate } from "./ports.js";
import { reasonText } from "./reasons.js";
import { ticketCardState, type TicketCardState } from "./stage.js";

/**
 * Inline & Spill 紧凑卡片投影与链式召回（Chain of Recall）渲染工具。
 * 所有截断均按 dsh-superagent 预算执行，并在截断时附带 chars 与 read 续读资源指针。
 * @author ding.shichen
 */
/** 候选卡里单条 Trigger 正文的字符上限。 */
export const TRIGGER_TEXT_LIMIT = 600;
/** Worker 启动消息中任务说明的字符上限。 */
export const WORKER_ASSIGNMENT_LIMIT = 1500;
/** 投递给 Worker 的单条输入字符上限。 */
export const WORKER_INPUT_LIMIT = 1500;
/** 转给 Router 的 Worker 汇报摘要字符上限。 */
export const WORKER_REPORT_RELAY_LIMIT = 600;
/** 通用预览截断长度。 */
export const PREVIEW_LIMIT = 160;
/** 输入行内直接展示正文的长度，超出则改为预览加续读指针。 */
export const INPUT_INLINE_LIMIT = 80;
/** 候选卡内联展示的相关工单数量。 */
export const RELATED_TICKETS_LIMIT = 8;
/** 工单详情首页展示的最新输入条数。 */
export const INPUTS_PAGE_SIZE = 10;
/** 工单详情首页展示的最新派工条数。 */
export const ASSIGNMENTS_PAGE_SIZE = 3;

/** 折叠空白并截断为单行预览。 */
export function preview(text: string, maxLen = PREVIEW_LIMIT): string {
  return text.replace(/\s+/g, " ").trim().slice(0, maxLen);
}

/** 单条工单输入的续读资源路径。 */
export function inputResource(ticketId: string, inputId: string): string {
  return `ticket/${ticketId}/input/${key(inputId)}`;
}

/** 给模型看的 Trigger 投影。超长正文附带 chars 与 read。 */
export interface TriggerMessageView {
  trigger_id: string;
  source: string;
  from: string;
  from_name?: string;
  addressed?: TriggerAddressing;
  conversation: { id: string; kind: "bot_dm" | "group" | "routine"; label: string };
  thread: string;
  at: string;
  text: string;
  chars?: number;
  read?: string;
  attachments?: { id: string; name: string; mimeType?: string; path?: string }[];
  replies_to?: { trigger_id: string; from: string; preview: string };
  context?: true;
  routing_note?: string;
}

/** 把 Trigger 投影成消息视图，可选附上被回复消息、上下文标记和路由备注。 */
export function triggerMessage(
  trigger: Trigger,
  options?: {
    repliedTo?: Trigger;
    context?: boolean;
    routingNote?: string;
  }
): TriggerMessageView {
  const truncated = trigger.text.length > TRIGGER_TEXT_LIMIT;
  const text = truncated ? trigger.text.slice(0, TRIGGER_TEXT_LIMIT) : trigger.text;
  return {
    trigger_id: trigger.id,
    source: trigger.source,
    from: trigger.actor.id,
    ...(trigger.actor.name ? { from_name: trigger.actor.name } : {}),
    ...(trigger.addressed ? { addressed: trigger.addressed } : {}),
    conversation: trigger.conversation,
    thread: trigger.threads[0] ? threadKey(trigger.threads[0]) : "",
    at: trigger.at,
    text,
    ...(truncated ? { chars: trigger.text.length, read: `trigger/${trigger.id}` } : {}),
    ...(trigger.attachments?.length
      ? {
          attachments: trigger.attachments.map((a) => ({
            id: a.id,
            name: a.name,
            ...(a.mimeType ? { mimeType: a.mimeType } : {}),
            ...(a.path ? { path: a.path } : {})
          }))
        }
      : {}),
    ...(options?.repliedTo
      ? {
          replies_to: {
            trigger_id: options.repliedTo.id,
            from: options.repliedTo.actor.name || options.repliedTo.actor.id,
            preview: preview(options.repliedTo.text)
          }
        }
      : {}),
    ...(options?.context ? { context: true as const } : {}),
    ...(options?.routingNote ? { routing_note: options.routingNote } : {})
  };
}

/** 同一评估批次里其余 Trigger 的一行摘要。 */
export function batchLine(trigger: Trigger) {
  return {
    trigger_id: trigger.id,
    source: trigger.source,
    actor: trigger.actor.name || trigger.actor.id,
    thread: trigger.threads[0] ? threadKey(trigger.threads[0]) : "",
    human: trigger.human,
    at: trigger.at,
    preview: preview(trigger.text),
    chars: trigger.text.length,
    read: `trigger/${trigger.id}`
  };
}

/** Trigger 卡片。有处置记录时附上过滤原因、裁决和扇出工单。 */
export function triggerCard(trigger: Trigger, disposition?: TriggerDisposition) {
  return {
    trigger_id: trigger.id,
    source: trigger.source,
    conversation: trigger.conversation,
    actor: trigger.actor.id,
    ...(trigger.actor.name ? { actor_name: trigger.actor.name } : {}),
    thread: trigger.threads[0] ? threadKey(trigger.threads[0]) : "",
    human: trigger.human,
    at: trigger.at,
    preview: preview(trigger.text),
    chars: trigger.text.length,
    read: `trigger/${trigger.id}`,
    ...(disposition
      ? {
          disposition: {
            ...(disposition.filtered ? { filtered: reasonText(disposition.filtered) } : {}),
            ...(disposition.decisionId ? { decision_id: disposition.decisionId } : {}),
            delivered_to: disposition.fanout
          }
        }
      : {})
  };
}

/** 工单卡片：阶段、授权强度、待处理问题和续读指针。 */
export interface TicketCardView {
  ticket_id: string;
  title: string;
  state: TicketCardState;
  strength: "explicit" | "inferred";
  ended?: { at: string; by: "executor" | "human"; reason: string };
  attention?: { id: string; question: string; trigger_id?: string };
  preview: string;
  read: string;
  created_at: string;
  updated_at: string;
}

/** 把工单投影成卡片。预览取最近一次汇报摘要。 */
export function ticketCard(ticket: Ticket): TicketCardView {
  const ended = ticket.ended
    ? {
        at: ticket.ended.at,
        by: ticket.ended.by,
        reason: ticket.ended.reason ?? ticket.ended.outcome
      }
    : undefined;
  const { attention } = ticket;
  return {
    ticket_id: ticket.id,
    title: ticket.title,
    state: ticketCardState(ticket),
    strength: ticket.mandate.strength,
    ...(ended ? { ended } : {}),
    ...(attention
      ? {
          attention: {
            id: attention.id,
            question: attention.question,
            ...(attention.triggerId ? { trigger_id: attention.triggerId } : {})
          }
        }
      : {}),
    preview: preview(latestReport(ticket)?.summary ?? ""),
    read: `ticket/${ticket.id}`,
    created_at: ticket.createdAt,
    updated_at: ticket.updatedAt
  };
}

/** 对外详情去掉内部策略版本，避免把实现字段暴露给模型。 */
const stripPolicyVersion = ({ policyVersion: _v, ...mandate }: Mandate) => mandate;

/** 输入队列中的一行。短文本内联，长文本改为预览和续读指针。 */
export function inputLine(ticket: Ticket, input: TicketInput) {
  const read = { read: inputResource(ticket.id, input.id) };
  const body =
    input.kind === "trigger" || input.kind === "resumed"
      ? { trigger_id: input.triggerId }
      : input.kind !== "text" && input.kind !== "note"
        ? read
        : input.text.length <= INPUT_INLINE_LIMIT
          ? { text: input.text }
          : { preview: preview(input.text, INPUT_INLINE_LIMIT), chars: input.text.length, ...read };
  return {
    kind: input.kind,
    at: input.at,
    ...body,
    ...(ticket.undelivered.includes(input.id) ? { undelivered: true } : {})
  };
}

/** 派工历史中的一行，汇报只给预览。 */
export function assignmentLine(ticket: Ticket, item: Ticket["assignments"][number]) {
  return {
    id: item.id,
    state: item.state,
    at: item.createdAt,
    ...(item.endedReason ? { ended_reason: reasonText({ code: item.endedReason }) } : {}),
    ...(item.report
      ? {
          report: {
            state: item.report.state,
            at: item.report.at,
            preview: preview(item.report.summary, 100),
            chars: item.report.summary.length,
            read: `ticket/${ticket.id}/report/${item.id}`
          }
        }
      : {})
  };
}

/** 按从新到旧分页。还有更多时返回 next_resource 与 next_offset。 */
export function newestPage<T, L>(
  items: readonly T[],
  offset: number,
  size: number,
  line: (item: T) => L,
  next: string
) {
  const newest = items.slice().reverse();
  const more = offset + size < newest.length;
  return {
    items: newest.slice(offset, offset + size).map(line),
    ...(more ? { next_resource: next, next_offset: offset + size } : {})
  };
}

/** 工单详情里的一条话题引用，区分只读上下文和工单自有绑定。 */
export interface TicketThreadRef {
  thread: string;
  context?: true;
  bound?: true;
}

/** 工单详情首页：卡片、授权、话题、最新派工和最新输入。 */
export function ticketDetails(
  ticket: Ticket,
  threads: TicketThreadRef[],
  batch: readonly Trigger[],
  worker = false
) {
  const { preview: _p, ...card } = ticketCard(ticket);
  return {
    ...card,
    trigger_id: ticket.origin.triggerId,
    ...(batch.length ? { batch: batch.map(batchLine) } : {}),
    ...(worker ? {} : { decision_id: ticket.decisionId }),
    threads,
    ...(ticket.execution?.directory ? { directory: ticket.execution.directory } : {}),
    scope: ticket.mandate.scope,
    requested_by: ticket.mandate.actor.name || ticket.mandate.actor.id,
    assignments: newestPage(
      ticket.assignments,
      0,
      ASSIGNMENTS_PAGE_SIZE,
      (item) => assignmentLine(ticket, item),
      `ticket/${ticket.id}/assignments`
    ),
    inputs: newestPage(
      ticket.inputs,
      0,
      INPUTS_PAGE_SIZE,
      (input) => inputLine(ticket, input),
      `ticket/${ticket.id}/inputs`
    ),
    assignment: `ticket/${ticket.id}/assignment`,
    result: `ticket/${ticket.id}/result`,
    transcript: `ticket/${ticket.id}/transcript`
  };
}

/** 话题卡片：订阅工单、是否正在评估，以及待评估条数。 */
export function threadCard(thread: Thread, label: string) {
  return {
    thread: thread.key,
    label,
    source: thread.ref.source,
    tickets: thread.subscriptions,
    ...(thread.evaluating
      ? { evaluating: { since: thread.evaluating.startedAt, deadline: thread.evaluating.deadline } }
      : {}),
    pending: thread.pending.length,
    read: `thread/${thread.key}`
  };
}

/** 裁决卡片。原因渲染为可读文本。 */
export function decisionCard(decision: Decision) {
  return {
    decision_id: decision.id,
    kind: decision.kind,
    reason: reasonText(decision.reason),
    strength: decision.strength,
    thread: decision.threadKey,
    trigger_ids: decision.triggerIds,
    ...(decision.ticketId ? { ticket_id: decision.ticketId } : {}),
    at: decision.at,
    read: `decision/${decision.id}`
  };
}

/** 裁决详情。附带去掉策略版本后的授权和审计信息。 */
export function decisionDetails(decision: Decision) {
  return {
    ...decisionCard(decision),
    ...(decision.mandate ? { mandate: stripPolicyVersion(decision.mandate) } : {}),
    ...(decision.audit ? { audit: decision.audit } : {})
  };
}

/** 按字符偏移读取一段正文，并给出下一次偏移。 */
export function textPage(resource: string, text: string, offset: number, limit: number) {
  const safeOffset = Math.max(0, offset);
  const end = Math.min(text.length, safeOffset + limit);
  return {
    resource,
    offset: safeOffset,
    total_chars: text.length,
    next_offset: end < text.length ? end : null,
    text: text.slice(safeOffset, end)
  };
}

/** 相关工单列表。进行中的排在前面，同类按创建时间从新到旧。 */
export function relatedTickets(tickets: readonly Ticket[]) {
  const ordered = [...tickets].sort((a, b) =>
    Number(!a.ended) === Number(!b.ended)
      ? b.createdAt.localeCompare(a.createdAt)
      : a.ended
        ? 1
        : -1
  );
  return {
    related_tickets: ordered.slice(0, RELATED_TICKETS_LIMIT).map(ticketCard),
    tickets_total: tickets.length
  };
}

/** 按 Candidate 透传的 primaryTriggerId 解析主 Trigger，缺省时回退到批次最后一条。 */
export function resolvePrimaryTrigger(candidate: Candidate): Trigger {
  return (
    (candidate.primaryTriggerId
      ? candidate.triggers.find((t) => t.id === candidate.primaryTriggerId)
      : undefined) ?? candidate.triggers.at(-1)!
  );
}

/** 组装送给 Router 的候选卡，含批次、交回记录和相关工单。 */
export function buildCandidateCard(params: {
  candidate: Candidate;
  dispositions: ReadonlyMap<string, TriggerDisposition>;
  repliedTo?: Trigger;
}) {
  const primary = resolvePrimaryTrigger(params.candidate);
  const primaryDisp = params.dispositions.get(primary.id);
  const delivered = primaryDisp?.fanout ?? [];
  const handedBack = params.candidate.triggers.flatMap((t) =>
    (params.dispositions.get(t.id)?.handbacks ?? []).map((item) => ({
      trigger_id: t.id,
      ticket_id: item.ticketId,
      reason: item.reason
    }))
  );
  const others = params.candidate.triggers.filter((t) => t.id !== primary.id);
  const nextAction =
    primary.conversation.kind === "group" && primary.addressed === "all"
      ? "群聊 @所有人 消息：请结合自身职责判断；涉及本 Bot 职责或需要全员响应时执行 accept 或 answer，与本 Bot 无关的纯人类通知选择 ignore。"
      : primary.conversation.kind === "group" && primary.addressed === "open"
        ? "群聊无 @ 开放消息（未指定具体成员）：请保持克制，仅当消息明确求助/布置任务且契合本 Bot 职责时执行 accept 或 answer；普通群内闲聊、简短附和或与职责无关的讨论一律选择 ignore 静默。"
        : "使用 sa_route 决定：accept（需要工具或耗时执行的新任务）、answer（仅靠已有上下文可直接简洁答复）、attach（明确指向既有工单）、stop（明确叫停某工单）或 ignore（无需介入）。";
  return {
    kind: "candidate" as const,
    eval_id: params.candidate.evalId,
    ...triggerMessage(primary, { repliedTo: params.repliedTo }),
    strength: params.candidate.strength,
    ...(others.length ? { batch: others.map((t) => triggerCard(t)) } : {}),
    ...(handedBack.length ? { handed_back: handedBack } : {}),
    ...relatedTickets(params.candidate.tickets),
    ...(delivered.length ? { delivered_to: delivered } : {}),
    next_action: nextAction
  };
}

/** 把 Worker 汇报转成 Router 侧的紧凑通知。 */
export function buildWorkerReportRelay(params: {
  ticket: Ticket;
  state: string;
  summary: string;
  answerTo?: string;
}) {
  const { preview: _p, ...card } = ticketCard(params.ticket);
  const truncated = params.summary.length > WORKER_REPORT_RELAY_LIMIT;
  return {
    kind: "worker_report" as const,
    ticket: card,
    trigger_id: params.ticket.origin.triggerId,
    state: params.state,
    ...(params.answerTo ? { answer_to: params.answerTo } : {}),
    summary: truncated ? params.summary.slice(0, WORKER_REPORT_RELAY_LIMIT) : params.summary,
    ...(truncated ? { chars: params.summary.length, read: `ticket/${params.ticket.id}/result` } : {})
  };
}

/** 通知 Router：Worker 正在等待人工回答。 */
export function buildWorkerAttentionRelay(ticket: Ticket) {
  const { preview: _p, ...card } = ticketCard(ticket);
  return {
    kind: "worker_attention" as const,
    ticket: card,
    state: ticketCardState(ticket),
    read: `ticket/${ticket.id}/result`
  };
}

/** 通知 Router：这条人类跟进已直通既有工单，默认保持静默。 */
export function buildFollowupRelay(params: {
  trigger: Trigger;
  deliveredTickets: { ticket: Ticket; context?: boolean }[];
  repliedTo?: Trigger;
}) {
  return {
    kind: "follow_up" as const,
    ...triggerMessage(params.trigger, { repliedTo: params.repliedTo }),
    delivered_to: params.deliveredTickets.map(({ ticket, context }) => ({
      ticket_id: ticket.id,
      title: ticket.title,
      state: ticketCardState(ticket),
      ...(context ? { context: true as const } : {})
    })),
    note: "该人类跟进已直通上述工单的执行者；Router 仅可在用户明确要求停止时执行 sa_route stop，否则保持静默。"
  };
}

/** 生成 Worker 启动消息。已有历史时只给工单号和派工序号。 */
export function buildWorkerLaunchMessage(params: {
  ticket: Ticket;
  primaryTrigger: Trigger;
  batchTriggers?: readonly Trigger[];
  repliedTo?: Trigger;
  note?: string;
  assignmentSeq: number;
  hasInitialHistory?: boolean;
}) {
  if (params.hasInitialHistory) {
    return JSON.stringify({
      ticket_id: params.ticket.id,
      assignment: params.assignmentSeq,
      ...(params.note ? { note: params.note } : {})
    });
  }
  const assignmentText = params.ticket.execution?.assignment ?? params.ticket.mandate.scope;
  const assignmentTruncated = assignmentText.length > WORKER_ASSIGNMENT_LIMIT;
  const others = (params.batchTriggers ?? []).filter((t) => t.id !== params.primaryTrigger.id);
  return JSON.stringify({
    ticket_id: params.ticket.id,
    title: params.ticket.title,
    assignment: assignmentTruncated
      ? assignmentText.slice(0, WORKER_ASSIGNMENT_LIMIT)
      : assignmentText,
    ...(assignmentTruncated
      ? {
          assignment_chars: assignmentText.length,
          assignment_read: `ticket/${params.ticket.id}/assignment`
        }
      : {}),
    trigger: triggerMessage(params.primaryTrigger, { repliedTo: params.repliedTo }),
    ...(others.length ? { batch: others.map(batchLine) } : {}),
    ...(params.note ? { note: params.note } : {})
  });
}

/** 把一条工单输入格式化成 Worker 可读文本，超长时改为预览。 */
export function formatWorkerInputText(params: {
  ticket: Ticket;
  input: TicketInput;
  trigger?: Trigger;
  repliedTo?: Trigger;
}): string {
  const { ticket, input, trigger, repliedTo } = params;
  let text = "";
  if (input.kind === "trigger" && trigger) {
    text = JSON.stringify(
      triggerMessage(trigger, {
        repliedTo,
        context: input.context,
        routingNote: input.note
      })
    );
  } else if (input.kind === "resumed") {
    text = `该任务由用户在新消息（trigger_id=${input.triggerId}）中唤醒，请在原授权范围内继续处理并汇报。`;
  } else if (input.kind === "note") {
    text = `来自 Router 的跨任务参考信息（仅供上下文参考，不扩大原授权）：${input.text}`;
  } else if (input.kind === "policy-changed") {
    text = `策略版本已从 ${input.from} 变更为 ${input.to}，请注意最新约束。`;
  } else if (input.kind === "text") {
    text = input.text;
  }

  if (text.length > WORKER_INPUT_LIMIT) {
    return JSON.stringify({
      input_id: input.id,
      preview: text.slice(0, WORKER_INPUT_LIMIT),
      chars: text.length,
      read: inputResource(ticket.id, input.id)
    });
  }
  return text;
}
