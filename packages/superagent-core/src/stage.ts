import { latestAssignment, waitsForPerson, type Ticket } from "./model.js";

/**
 * 任务工单阶段判定（对齐 dsh-superagent docs/003 优先级表）。
 * @author ding.shichen
 */
export type TicketStage =
  | { stage: "person"; action: "delivery" | "answer" | "review" | "blocked" | "failed" }
  | { stage: "working"; action?: "queued" }
  | { stage: "idle" }
  | { stage: "ended" };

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

export type TicketCardState = (typeof TICKET_STATES)[number];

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

export function ticketCardState(ticket: Ticket): TicketCardState {
  if (ticket.ended) return ticket.ended.outcome;
  const stage = ticketStage(ticket);
  if (stage.stage === "person") return `person/${stage.action}`;
  if (stage.stage === "idle") return "idle";
  return stage.stage === "working" && stage.action ? "working/queued" : "working";
}

export function canRetry(ticket: Ticket): boolean {
  return !ticket.ended && (waitsForPerson(ticket) || Boolean(ticket.delivery));
}
