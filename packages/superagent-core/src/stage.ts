import { latestAssignment, waitsForPerson, type Ticket } from "./model.js";

/**
 * 任务工单阶段判定（对齐 dsh-superagent docs/003 优先级表）。
 * @author ding.shichen
 */

/** 工单所处阶段：等人处理、执行中、空闲，或已结束。 */
export type TicketStage =
  | { stage: "person"; action: "delivery" | "answer" | "review" | "blocked" | "failed" }
  | { stage: "working"; action?: "queued" }
  | { stage: "idle" }
  | { stage: "ended" };

/** 卡片与界面使用的稳定状态串。已结束时直接使用结局名。 */
export const TICKET_STATES = [
  "person/delivery",
  "person/answer",
  "person/review",
  "person/blocked",
  "person/failed",
  "working",
  "working/queued",
  "idle",
  "completed",
  "merged",
  "closed",
  "dropped",
  "stopped"
] as const;

/** TICKET_STATES 中的一个状态。 */
export type TicketCardState = (typeof TICKET_STATES)[number];

/**
 * 按优先级判定阶段：已结束、投递失败、待回答、待验收、受阻或失败、排队、空闲，其余为执行中。
 */
export function ticketStage(ticket: Ticket): TicketStage {
  if (ticket.ended) return { stage: "ended" };
  if (ticket.delivery) return { stage: "person", action: "delivery" };
  if (ticket.attention) return { stage: "person", action: "answer" };
  const assignment = latestAssignment(ticket);
  const report = assignment?.report?.state;
  if (report === "ready") return { stage: "person", action: "review" };
  if ((report === "blocked" || report === "failed") && waitsForPerson(ticket)) {
    return { stage: "person", action: report };
  }
  if (!assignment || assignment.state === "pending") return { stage: "working", action: "queued" };
  if (report === "waiting" || assignment.state === "ended") return { stage: "idle" };
  return { stage: "working" };
}

/** 把阶段投影成卡片状态。已结束时直接返回结局。 */
export function ticketCardState(ticket: Ticket): TicketCardState {
  if (ticket.ended) return ticket.ended.outcome;
  const stage = ticketStage(ticket);
  if (stage.stage === "person") return `person/${stage.action}`;
  if (stage.stage === "idle") return "idle";
  return stage.stage === "working" && stage.action ? "working/queued" : "working";
}

/** 是否允许人工重试：未结束，且正在等人或存在投递失败。 */
export function canRetry(ticket: Ticket): boolean {
  return !ticket.ended && (waitsForPerson(ticket) || Boolean(ticket.delivery));
}
