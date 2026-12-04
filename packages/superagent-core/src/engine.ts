import { Assignments, type WorkerReport } from "./assignments.js";
import { UserError } from "./errors.js";
import { Evals, type Outcome } from "./evals.js";
import { Intake, type ReceiveResult } from "./intake.js";
import { isoTime, liveTicket, type Decision, type PolicyEffect, type ThreadRef, type Ticket, type Trigger } from "./model.js";
import type { EngineOptions } from "./part.js";
import type { Candidate, Repositories } from "./ports.js";
import { Replies, type Reply, type ReplyRequest } from "./replies.js";
import { Tickets } from "./tickets.js";

export type { EngineOptions } from "./part.js";
export type { WorkerReport } from "./assignments.js";
export type { Outcome } from "./evals.js";
export type { ReceiveResult } from "./intake.js";
export type { Reply, ReplyRequest } from "./replies.js";

/**
 * Super-agent 确定性领域引擎：Trigger / Thread / Decision / Ticket / Assignment 的唯一写者。
 * 每个命令在单个数据库事务内完成状态变更并同步写入 Outbox / Effects，确保“先存后做”与幂等一致。
 * @author ding.shichen
 */
export class Engine {
  private readonly repo: Repositories;
  private readonly replies: Replies;
  private readonly tickets: Tickets;
  private readonly assignments: Assignments;
  private readonly evals: Evals;
  private readonly intake: Intake;

  constructor(private readonly options: EngineOptions) {
    this.repo = options.repo;
    this.replies = new Replies(options);
    this.tickets = new Tickets(options, this.replies);
    this.assignments = new Assignments(options, this.tickets, this.replies);
    this.evals = new Evals(options, this.tickets, this.replies);
    this.intake = new Intake(options, this.tickets);
  }

  // --- 信源 ---

  receive(trigger: Trigger): Promise<ReceiveResult> {
    return this.repo.atomic((tx) => this.intake.receive(tx, trigger));
  }

  bindThread(ticketId: string, thread: ThreadRef, own: boolean): Promise<Ticket> {
    return this.repo.atomic((tx) => this.tickets.bind(tx, ticketId, thread, own));
  }

  threadClosed(thread: ThreadRef, outcome: "merged" | "closed", at: string): Promise<void> {
    return this.repo.atomic((tx) => this.tickets.threadClosed(tx, thread, outcome, isoTime(at)));
  }

  // --- 定时推进 pass ---

  async evaluateDue(): Promise<void> {
    const policy = this.options.policy();
    const activeThreads = await this.repo.threads.active();
    for (const thread of activeThreads) {
      if (thread.evaluating) {
        await this.repo.atomic((tx) => this.evals.due(tx, thread.key, policy));
      }
    }
    if (policy.paused) return;

    const activeTickets = await this.repo.tickets.active();
    for (const ticket of activeTickets) {
      if (!liveTicket(ticket) && ticket.undelivered.length) {
        await this.repo.atomic((tx) => this.tickets.wake(tx, ticket.id));
      }
    }

    const pendingThreads = await this.repo.threads.active();
    for (const thread of pendingThreads) {
      if (thread.pending.length && !thread.evaluating) {
        await this.repo.atomic((tx) => this.evals.start(tx, thread.key, policy));
      }
    }
  }

  // --- Router（主 Session）---

  candidate(triggerId: string): Promise<Candidate | undefined> {
    return this.evals.candidate(this.repo, triggerId);
  }

  decide(triggerId: string, outcome: Outcome): Promise<Decision> {
    return this.repo.atomic((tx) => this.evals.decide(tx, triggerId, outcome));
  }

  attach(ticketId: string, triggerId: string, note?: string): Promise<Ticket> {
    return this.repo.atomic(async (tx) => {
      const disp = await tx.triggers.disposition(triggerId);
      if (disp?.handbacks?.some((item) => item.ticketId === ticketId)) {
        throw new UserError("handedBackHere");
      }
      const trigger = await this.tickets.attachable(tx, ticketId, triggerId);
      await this.evals.withdraw(tx, trigger);
      await this.tickets.attach(tx, ticketId, trigger, note);
      await this.evals.routed(tx, triggerId, ticketId);
      await this.tickets.wake(tx, ticketId);
      return (await tx.tickets.get(ticketId))!;
    });
  }

  requestStatus(ticketId: string): Promise<boolean> {
    return this.repo.atomic((tx) => this.tickets.requestStatus(tx, ticketId));
  }

  reply(request: ReplyRequest): Promise<Reply> {
    return this.repo.atomic((tx) => this.replies.reply(tx, request));
  }

  // --- 人类操作与管理 ---

  candidateDelivered(evalId: string): Promise<void> {
    return this.repo.atomic((tx) => this.evals.delivered(tx, evalId, this.options.policy()));
  }

  /**
   * 永久失败时安全收敛并释放卡住的评估会话，避免毒消息循环阻塞后续输入。
   * @author ding.shichen
   */
  failAssessment(evalId: string, reason: string): Promise<Decision | null> {
    return this.repo.atomic((tx) => this.evals.fail(tx, evalId, reason));
  }

  /**
   * 取消指定话题前缀（如 `chat:<sessionId>:`）下正在评估与待评估的输入，用于打断 Bot 思考中状态。
   * @author ding.shichen
   */
  abortSessionEvaluations(
    threadKeyPrefix: string
  ): Promise<{ evalIds: string[]; clearedThreads: string[] }> {
    return this.repo.atomic((tx) =>
      this.evals.abortByThreadPrefix(tx, threadKeyPrefix, this.options.policy())
    );
  }

  reevaluate(triggerId: string): Promise<boolean> {
    return this.repo.atomic((tx) => this.evals.reevaluate(tx, triggerId));
  }

  dismiss(decisionId: string): Promise<Decision> {
    return this.repo.atomic((tx) => this.evals.dismiss(tx, decisionId));
  }

  unsubscribe(thread: string): Promise<boolean> {
    return this.repo.atomic((tx) => this.tickets.dropSubscriptions(tx, thread, "person"));
  }

  stopTicket(ticketId: string, reason?: string): Promise<Ticket> {
    return this.repo.atomic((tx) => this.tickets.stop(tx, ticketId, reason));
  }

  retryTicket(ticketId: string): Promise<Ticket> {
    return this.repo.atomic((tx) => this.tickets.retry(tx, ticketId));
  }

  // --- Executor / Worker ---

  assignmentStarted(ticketId: string, assignmentId: string): Promise<void> {
    return this.repo.atomic((tx) => this.assignments.started(tx, ticketId, assignmentId));
  }

  inputsDelivered(ticketId: string, assignmentId: string, inputIds: string[]): Promise<void> {
    return this.repo.atomic((tx) => this.assignments.delivered(tx, ticketId, assignmentId, inputIds));
  }

  inputsRead(ticketId: string, inputIds: string[]): Promise<void> {
    return this.repo.atomic((tx) => this.assignments.read(tx, ticketId, inputIds));
  }

  turnEnded(ticketId: string, assignmentId: string): Promise<void> {
    return this.repo.atomic((tx) => this.assignments.turnEnded(tx, ticketId, assignmentId));
  }

  deliveryFailed(ticketId: string, assignmentId: string, error: string): Promise<void> {
    return this.repo.atomic((tx) => this.assignments.deliveryFailed(tx, ticketId, assignmentId, error));
  }

  markUnrelated(ticketId: string, thread: string, reason: string): Promise<void> {
    return this.repo.atomic((tx) => this.tickets.markUnrelated(tx, ticketId, thread, reason));
  }

  followForContext(ticketId: string, thread: ThreadRef): Promise<boolean> {
    return this.repo.atomic((tx) => this.tickets.followForContext(tx, ticketId, thread));
  }

  note(ticketId: string, text: string): Promise<Ticket> {
    return this.repo.atomic((tx) => this.tickets.note(tx, ticketId, text));
  }

  handback(ticketId: string, triggerId: string, reason: string): Promise<boolean> {
    return this.repo.atomic((tx) => this.evals.handback(tx, ticketId, triggerId, reason));
  }

  report(ticketId: string, report: WorkerReport): Promise<Ticket> {
    return this.repo.atomic((tx) => this.assignments.report(tx, ticketId, report));
  }

  assignmentInterrupted(ticketId: string, assignmentId: string): Promise<void> {
    return this.repo.atomic((tx) => this.assignments.interrupted(tx, ticketId, assignmentId));
  }

  // --- 策略变更 ---

  policyChanged(
    from: string,
    to: string,
    effects: ReadonlyMap<string, PolicyEffect> = new Map()
  ): Promise<void> {
    return this.repo.atomic(async (tx) => {
      await this.tickets.policyChanged(tx, from, to, effects);
      await this.evals.policyChanged(tx, from, to);
    });
  }
}

export type EngineForSources = Pick<Engine, "receive" | "bindThread" | "threadClosed">;
export type EngineForMainSession = Pick<
  Engine,
  "candidate" | "candidateDelivered" | "decide" | "attach" | "reply" | "requestStatus" | "note"
>;
export type EngineForPeople = Pick<
  Engine,
  "stopTicket" | "retryTicket" | "reevaluate" | "unsubscribe" | "dismiss"
>;
export type EngineForSettings = Pick<Engine, "policyChanged">;
export type EngineForExecutor = Pick<
  Engine,
  | "assignmentStarted"
  | "inputsDelivered"
  | "inputsRead"
  | "turnEnded"
  | "deliveryFailed"
  | "assignmentInterrupted"
  | "report"
  | "markUnrelated"
  | "handback"
  | "followForContext"
  | "reply"
>;
