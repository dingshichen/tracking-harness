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
export const TRIGGER_TEXT_LIMIT = 600;
export const WORKER_ASSIGNMENT_LIMIT = 1500;
export const WORKER_INPUT_LIMIT = 1500;
export const WORKER_REPORT_RELAY_LIMIT = 600;
export const PREVIEW_LIMIT = 160;
export const INPUT_INLINE_LIMIT = 80;
export const RELATED_TICKETS_LIMIT = 8;
export const INPUTS_PAGE_SIZE = 10;
export const ASSIGNMENTS_PAGE_SIZE = 3;

export function preview(text: string, maxLen = PREVIEW_LIMIT): string {
  return text.replace(/\s+/g, " ").trim().slice(0, maxLen);
}

export function inputResource(ticketId: string, inputId: string): string {
  return `ticket/${ticketId}/input/${key(inputId)}`;
}

export interface TriggerMessageView {
  trigger_id: string;
  source: string;
  from: string;
  from_name?: string;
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

const stripPolicyVersion = ({ policyVersion: _v, ...mandate }: Mandate) => mandate;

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

export interface TicketThreadRef {
  thread: string;
  context?: true;
  bound?: true;
}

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

export function decisionDetails(decision: Decision) {
  return {
    ...decisionCard(decision),
    ...(decision.mandate ? { mandate: stripPolicyVersion(decision.mandate) } : {}),
    ...(decision.audit ? { audit: decision.audit } : {})
  };
}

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

export function buildCandidateCard(params: {
  candidate: Candidate;
  dispositions: ReadonlyMap<string, TriggerDisposition>;
  repliedTo?: Trigger;
}) {
  const primary = params.candidate.triggers.at(-1)!;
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
  return {
    kind: "candidate" as const,
    eval_id: params.candidate.evalId,
    ...triggerMessage(primary, { repliedTo: params.repliedTo }),
    strength: params.candidate.strength,
    ...(others.length ? { batch: others.map((t) => triggerCard(t)) } : {}),
    ...(handedBack.length ? { handed_back: handedBack } : {}),
    ...relatedTickets(params.candidate.tickets),
    ...(delivered.length ? { delivered_to: delivered } : {}),
    next_action:
      "使用 sa_route 决定：accept（需要工具或耗时执行的新任务）、answer（仅靠已有上下文可直接简洁答复）、attach（明确指向既有工单）、stop（明确叫停某工单）或 ignore（无需介入）。"
  };
}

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

export function buildWorkerAttentionRelay(ticket: Ticket) {
  const { preview: _p, ...card } = ticketCard(ticket);
  return {
    kind: "worker_attention" as const,
    ticket: card,
    state: ticketCardState(ticket),
    read: `ticket/${ticket.id}/result`
  };
}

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
