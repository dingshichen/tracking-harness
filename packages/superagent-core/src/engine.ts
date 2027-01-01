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

  /** 摄入一条 Trigger：去重、过滤、扇出到已订阅工单，或进入待评估队列。 */
  receive(trigger: Trigger): Promise<ReceiveResult> {
    return this.repo.atomic((tx) => this.intake.receive(tx, trigger));
  }

  /** 把工单绑定到外部话题。own 为 true 时该话题计入工单自己的完成条件。 */
  bindThread(ticketId: string, thread: ThreadRef, own: boolean): Promise<Ticket> {
    return this.repo.atomic((tx) => this.tickets.bind(tx, ticketId, thread, own));
  }

  /** 外部话题已合并或关闭。自有话题全部结束且没有未读工作时，工单随之收尾。 */
  threadClosed(thread: ThreadRef, outcome: "merged" | "closed", at: string): Promise<void> {
    return this.repo.atomic((tx) => this.tickets.threadClosed(tx, thread, outcome, isoTime(at)));
  }

  // --- 定时推进 pass ---

  /**
   * 推进到期工作：处理评估超时与暂停、唤醒有未投递输入的已结束工单、
   * 并为空闲话题上的 pending 启动下一轮评估。
   */
  async evaluateDue(): Promise<void> {
    const policy = this.options.policy();
    const activeThreads = await this.repo.threads.active();
    for (const thread of activeThreads) {
      if (thread.evaluating) {
        await this.repo.atomic((tx) => this.evals.due(tx, thread.key, policy));
      }
    }
    if (policy.paused) return;

    const wakeableIds = this.repo.tickets.wakeableIds
      ? await this.repo.tickets.wakeableIds()
      : (await this.repo.tickets.active())
          .filter((ticket) => !liveTicket(ticket) && ticket.ended?.by !== "human" && ticket.undelivered.length > 0)
          .map((ticket) => ticket.id);
    for (const ticketId of wakeableIds) {
      await this.repo.atomic((tx) => this.tickets.wake(tx, ticketId));
    }

    const pendingThreads = await this.repo.threads.active();
    for (const thread of pendingThreads) {
      if (thread.pending.length && !thread.evaluating) {
        await this.repo.atomic((tx) => this.evals.start(tx, thread.key, policy));
      }
    }
  }

  // --- Router（主 Session）---

  /** 读取 Trigger 当前所在评估的候选卡。不在评估中时返回 undefined。 */
  candidate(triggerId: string): Promise<Candidate | undefined> {
    return this.evals.candidate(this.repo, triggerId);
  }

  /** 提交 Router 裁决。evalId 与当前评估不一致时拒绝，避免处理过期批次。 */
  decide(triggerId: string, outcome: Outcome): Promise<Decision> {
    return this.repo.atomic((tx) => this.evals.decide(tx, triggerId, outcome));
  }

  /** 把尚未被 Worker 认领的 Trigger 挂到既有工单，并唤醒该工单。已交回的目标会被拒绝。 */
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

  /** 向处于 waiting 的工单注入一次纯状态询问。不满足条件时返回 false。 */
  requestStatus(ticketId: string): Promise<boolean> {
    return this.repo.atomic((tx) => this.tickets.requestStatus(tx, ticketId));
  }

  /** 经过门禁后写入一条对外回复。相同幂等 ID 会复用已有 Outbox 记录。 */
  reply(request: ReplyRequest): Promise<Reply> {
    return this.repo.atomic((tx) => this.replies.reply(tx, request));
  }

  // --- 人类操作与管理 ---

  /** 标记候选卡已送达 Router。送达时刻起才开始计算评估超时。 */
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

  /** 把已结束评估的 Trigger 重新入队。仍在评估中时返回 false。 */
  reevaluate(triggerId: string): Promise<boolean> {
    return this.repo.atomic((tx) => this.evals.reevaluate(tx, triggerId));
  }

  /** 人工忽略一条 unavailable 裁决，使其不再出现在待处理问题中。 */
  dismiss(decisionId: string): Promise<Decision> {
    return this.repo.atomic((tx) => this.evals.dismiss(tx, decisionId));
  }

  /** 人工取消某话题上的全部工单订阅。 */
  unsubscribe(thread: string): Promise<boolean> {
    return this.repo.atomic((tx) => this.tickets.dropSubscriptions(tx, thread, "person"));
  }

  /** 人工停止工单。停止后新消息不再唤醒，只能作为新任务接单。 */
  stopTicket(ticketId: string, reason?: string): Promise<Ticket> {
    return this.repo.atomic((tx) => this.tickets.stop(tx, ticketId, reason));
  }

  /** 对受阻、失败或投递失败的进行中工单重新派工。 */
  retryTicket(ticketId: string): Promise<Ticket> {
    return this.repo.atomic((tx) => this.tickets.retry(tx, ticketId));
  }

  // --- Executor / Worker ---

  /** 执行器确认派工已开始运行；若有积压输入则立即投递。 */
  assignmentStarted(ticketId: string, assignmentId: string): Promise<void> {
    return this.repo.atomic((tx) => this.assignments.started(tx, ticketId, assignmentId));
  }

  /** 确认输入已投递到指定派工，并从 undelivered 中移除。 */
  inputsDelivered(ticketId: string, assignmentId: string, inputIds: string[]): Promise<void> {
    return this.repo.atomic((tx) => this.assignments.delivered(tx, ticketId, assignmentId, inputIds));
  }

  /** 确认模型已把这些输入读入上下文。 */
  inputsRead(ticketId: string, inputIds: string[]): Promise<void> {
    return this.repo.atomic((tx) => this.assignments.read(tx, ticketId, inputIds));
  }

  /** 记录一轮推理结束，更新派工空闲水位。 */
  turnEnded(ticketId: string, assignmentId: string): Promise<void> {
    return this.repo.atomic((tx) => this.assignments.turnEnded(tx, ticketId, assignmentId));
  }

  /** 记录向 Worker 投递失败，工单进入 person/delivery。 */
  deliveryFailed(ticketId: string, assignmentId: string, error: string): Promise<void> {
    return this.repo.atomic((tx) => this.assignments.deliveryFailed(tx, ticketId, assignmentId, error));
  }

  /** Worker 声明某话题与本任务无关，退订并把仍归本工单的消息交回。 */
  markUnrelated(ticketId: string, thread: string, reason: string): Promise<void> {
    return this.repo.atomic((tx) => this.tickets.markUnrelated(tx, ticketId, thread, reason));
  }

  /** 以只读上下文方式关注一个话题。已订阅时返回 false。 */
  followForContext(ticketId: string, thread: ThreadRef): Promise<boolean> {
    return this.repo.atomic((tx) => this.tickets.followForContext(tx, ticketId, thread));
  }

  /** 向进行中的工单追加一条 Router 备注。 */
  note(ticketId: string, text: string): Promise<Ticket> {
    return this.repo.atomic((tx) => this.tickets.note(tx, ticketId, text));
  }

  /** Worker 把超出范围的 Trigger 交回 Router。无人继续认领时重新入评估队列。 */
  handback(ticketId: string, triggerId: string, reason: string): Promise<boolean> {
    return this.repo.atomic((tx) => this.evals.handback(tx, ticketId, triggerId, reason));
  }

  /** 记录 Worker 汇报。ready 且没有未关闭的自有话题时自动结束工单。 */
  report(ticketId: string, report: WorkerReport): Promise<Ticket> {
    return this.repo.atomic((tx) => this.assignments.report(tx, ticketId, report));
  }

  /** 宿主重启打断了派工。忙碌中的派工以恢复说明重启，已收尾的只补投未送达输入。 */
  assignmentInterrupted(ticketId: string, assignmentId: string): Promise<void> {
    return this.repo.atomic((tx) => this.assignments.interrupted(tx, ticketId, assignmentId));
  }

  // --- 策略变更 ---

  /** 切换策略版本：向受影响的工单下发变更，并作废进行中的评估。 */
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

/** 信源适配器可见的引擎命令。 */
export type EngineForSources = Pick<Engine, "receive" | "bindThread" | "threadClosed">;
/** Router 主会话可见的引擎命令。 */
export type EngineForMainSession = Pick<
  Engine,
  "candidate" | "candidateDelivered" | "decide" | "attach" | "reply" | "requestStatus" | "note"
>;
/** 人工操作可见的引擎命令。 */
export type EngineForPeople = Pick<
  Engine,
  "stopTicket" | "retryTicket" | "reevaluate" | "unsubscribe" | "dismiss"
>;
/** 策略管理可见的引擎命令。 */
export type EngineForSettings = Pick<Engine, "policyChanged">;
/** Worker 执行器可见的引擎命令。 */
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
