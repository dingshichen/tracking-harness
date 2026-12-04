import { UserError } from "./errors.js";
import { key } from "./ids.js";
import { latestAssignment, liveTicket, runningAssignment, type ReportState, type Ticket } from "./model.js";
import { EnginePart, type EngineOptions } from "./part.js";
import type { TxRepositories } from "./ports.js";
import type { Replies } from "./replies.js";
import { automatic, type Tickets } from "./tickets.js";

/**
 * Assignment 生命周期事实与 Worker 状态汇报处理。
 * @author ding.shichen
 */
export interface WorkerReport {
  state: ReportState;
  summary: string;
  /** 向人类提出的问题：字符串为提问，null 为清除，undefined 为保留现状。 */
  question?: string | null;
  askedBy?: string;
  answers?: string;
}

export const RECOVERY_NOTE =
  "服务重启中断了本次执行。继续前请先检查当前工作目录与既有产物，避免重复执行已经完成的外部操作，然后继续完成原任务并汇报状态。";

export class Assignments extends EnginePart {
  constructor(
    options: EngineOptions,
    private readonly tickets: Tickets,
    private readonly replies: Replies
  ) {
    super(options);
  }

  async started(tx: TxRepositories, ticketId: string, assignmentId: string): Promise<void> {
    const ticket = await this.require(tx, ticketId);
    const assignment = ticket.assignments.find((item) => item.id === assignmentId);
    if (!assignment || assignment.state === "ended") return;
    assignment.state = "running";
    assignment.startedAt ??= this.now();
    ticket.updatedAt = this.now();
    await tx.tickets.save(ticket);
    if (liveTicket(ticket) && ticket.undelivered.length) {
      await this.options.executor.deliver(tx, ticket, assignment);
    }
    this.emit("assignment.started", { ticketId, assignmentId });
  }

  async delivered(
    tx: TxRepositories,
    ticketId: string,
    assignmentId: string,
    inputIds: string[]
  ): Promise<void> {
    const ticket = await this.running(tx, ticketId, assignmentId);
    if (!ticket) return;
    ticket.undelivered = ticket.undelivered.filter((id) => !inputIds.includes(id));
    ticket.updatedAt = this.now();
    runningAssignment(ticket)!.deliveredAt = ticket.updatedAt;
    for (const input of ticket.inputs) {
      if (input.kind === "trigger" && inputIds.includes(input.id)) {
        input.readAt ??= null;
        input.deliveredTo = assignmentId;
      }
    }
    delete ticket.delivery;
    await tx.tickets.save(ticket);
  }

  async read(tx: TxRepositories, ticketId: string, inputIds: string[]): Promise<void> {
    const ticket = await this.require(tx, ticketId);
    if (!liveTicket(ticket)) return;
    for (const input of ticket.inputs) {
      if (input.kind === "trigger" && inputIds.includes(input.id)) {
        input.readAt ||= this.now();
      }
    }
    await tx.tickets.save(ticket);
  }

  async turnEnded(tx: TxRepositories, ticketId: string, assignmentId: string): Promise<void> {
    const ticket = await this.running(tx, ticketId, assignmentId);
    if (!ticket) return;
    runningAssignment(ticket)!.idleAt = this.now();
    await tx.tickets.save(ticket);
  }

  async deliveryFailed(
    tx: TxRepositories,
    ticketId: string,
    assignmentId: string,
    error: string
  ): Promise<void> {
    const ticket = await this.running(tx, ticketId, assignmentId);
    if (!ticket) return;
    ticket.delivery = { error: error.slice(0, 300), at: this.now() };
    await tx.tickets.save(ticket);
  }

  async interrupted(tx: TxRepositories, ticketId: string, assignmentId: string): Promise<void> {
    const ticket = await this.running(tx, ticketId, assignmentId);
    const running = ticket && runningAssignment(ticket);
    if (!ticket || !running) return;
    const report = running.report;
    const busy = Boolean(running.deliveredAt && report && running.deliveredAt >= report.at);
    const settledState =
      Boolean(report && ["waiting", "ready", "blocked", "failed"].includes(report.state)) && !busy;
    if (!settledState) {
      await this.tickets.restart(tx, ticket, running, "hostRestarted", RECOVERY_NOTE);
    } else if (ticket.undelivered.length) {
      await this.options.executor.deliver(tx, ticket, running);
    }
  }

  async report(tx: TxRepositories, ticketId: string, report: WorkerReport): Promise<Ticket> {
    const ticket = await this.require(tx, ticketId);
    if (!liveTicket(ticket)) throw new UserError("ticketEnded");
    if (report.question && (report.state === "ready" || report.answers)) {
      throw new UserError("questionWithResult");
    }
    if (report.askedBy && !report.question) throw new UserError("askerWithoutQuestion");

    const isPersonTrigger = async (id: string, requireChannel: boolean): Promise<boolean> => {
      const trigger = await tx.triggers.get(id);
      if (!trigger?.human) return false;
      if (requireChannel && !trigger.channel) return false;
      return this.reaches(tx, ticket, trigger, false);
    };

    if (report.askedBy && !(await isPersonTrigger(report.askedBy, true))) {
      throw new UserError("notAsker");
    }
    if (report.answers && !(await isPersonTrigger(report.answers, false))) {
      throw new UserError("notAnswerable");
    }

    const assignment = runningAssignment(ticket) ?? latestAssignment(ticket);
    if (!assignment) throw new UserError("unknownAssignment");
    if (assignment.state === "ended") throw new UserError("assignmentEnded");

    const at = this.now();
    const previous = ticket.attention;
    const makeAttention = (question: string) => ({
      id: key("attention", ticketId, question, at),
      question,
      ...(report.askedBy ? { triggerId: report.askedBy } : {})
    });
    const asked =
      report.question && report.question !== previous?.question
        ? makeAttention(report.question)
        : previous;
    const attention = report.question === null || report.state === "ready" ? undefined : asked;

    if (attention) ticket.attention = attention;
    else delete ticket.attention;

    if (previous && previous.id !== attention?.id) {
      await this.replies.withdrawAttention(tx, previous.id);
    }

    assignment.report = { state: report.state, summary: report.summary, at };
    ticket.updatedAt = at;

    if (report.answers && !ticket.answers?.includes(report.answers)) {
      ticket.answers = [...(ticket.answers ?? []), report.answers];
    }
    if (report.answers) {
      await this.takeUp(tx, ticketId, report.answers);
    }
    if (report.state === "blocked" || report.state === "failed") {
      ticket.undelivered = ticket.undelivered.filter(
        (id) => !automatic(ticket.inputs.find((input) => input.id === id))
      );
    }

    await tx.tickets.save(ticket);

    const readyOutcome = !ticket.follows?.length
      ? "completed"
      : this.tickets.followsDone(ticket)?.outcome;
    const outcome =
      report.state === "dropped"
        ? this.tickets.followsDone(ticket)?.outcome ?? "dropped"
        : report.state === "ready"
          ? readyOutcome
          : undefined;
    if (outcome) {
      await this.tickets.end(tx, ticketId, "executor", outcome, at);
    }
    return this.require(tx, ticketId);
  }

  private async running(
    tx: TxRepositories,
    ticketId: string,
    assignmentId: string
  ): Promise<Ticket | undefined> {
    const ticket = await this.require(tx, ticketId);
    return liveTicket(ticket) && runningAssignment(ticket)?.id === assignmentId ? ticket : undefined;
  }
}
