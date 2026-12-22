import { UserError } from "./errors.js";
import { key } from "./ids.js";
import {
  latestAssignment,
  liveTicket,
  readUntil,
  runningAssignment,
  settled,
  threadKey,
  waitsForPerson,
  type Assignment,
  type ChannelRef,
  type Evaluation,
  type Follow,
  type Mandate,
  type PolicyEffect,
  type ThreadRef,
  type Ticket,
  type TicketEndBy,
  type TicketInput,
  type TicketOutcome,
  type Trigger,
  type TriggerDisposition
} from "./model.js";
import { EnginePart, type EngineOptions } from "./part.js";
import type { AssessmentOutcome, TxRepositories } from "./ports.js";
import type { Replies } from "./replies.js";
import { canRetry } from "./stage.js";

/**
 * Ticket 生命周期、订阅关系、输入队列与唤醒/重试/停止管理。
 * @author ding.shichen
 */

/** 渠道按 JSON 全等比较，避免信源私有地址字段漏比。 */
const sameChannel = (a: ChannelRef, b: ChannelRef): boolean => JSON.stringify(a) === JSON.stringify(b);

/** 备注和非人类 Trigger 属于自动输入。等人期间这类输入先扣住，不打断等待。 */
export const automatic = (input: TicketInput | undefined): boolean =>
  input?.kind === "note" || (input?.kind === "trigger" && !input.human);

/** 该 Trigger 输入是否在水位时间之前已被模型读过。 */
const readBefore = (input: Extract<TicketInput, { kind: "trigger" }>, until: string): boolean =>
  input.readAt === undefined
    ? (input.deliveredAt && input.deliveredAt > input.at ? input.deliveredAt : input.at) <= until
    : Boolean(input.readAt) && input.readAt! <= until;

/** 注入 waiting 工单的纯状态询问，明确禁止恢复执行或产生副作用。 */
const STATUS_REQUEST =
  "请使用 sa_report 汇报当前任务状态。这是一次纯状态询问：不要擅自恢复执行或触发外部副作用。";

/** 工单聚合的写者：创建、订阅、输入队列、唤醒、重试与结束。 */
export class Tickets extends EnginePart {
  constructor(
    options: EngineOptions,
    private readonly replies: Replies
  ) {
    super(options);
  }

  /** 按 accept 裁决创建工单、订阅来源话题、发送确认并启动首个派工。 */
  async create(
    tx: TxRepositories,
    id: string,
    decisionId: string,
    mandate: Mandate,
    evaluation: Pick<Evaluation, "triggerIds" | "primary">,
    outcome: Extract<AssessmentOutcome, { kind: "accept" }>,
    at: string
  ): Promise<void> {
    const { triggerIds } = evaluation;
    const primaryId = evaluation.primary ?? triggerIds.at(-1)!;
    const primary = await tx.triggers.get(primaryId);
    const origin = { triggerId: primary?.id ?? triggerIds[0]!, triggerIds };

    let ticket: Ticket = {
      id,
      title: outcome.title,
      decisionId,
      mandate,
      channels: [],
      assignments: [],
      inputs: [],
      undelivered: [],
      createdAt: at,
      updatedAt: at,
      origin
    };

    for (const triggerId of triggerIds) {
      const trig = await tx.triggers.get(triggerId);
      const channel = trig?.channel;
      if (channel && !ticket.channels.some((item) => sameChannel(item, channel))) {
        ticket.channels.push(channel);
      }
    }

    ticket = this.options.prepareTicket?.(ticket, outcome) ?? ticket;
    const assignment = this.newAssignment(ticket);
    await tx.tickets.save(ticket);

    for (const triggerId of triggerIds) {
      const trig = await tx.triggers.get(triggerId);
      for (const ref of trig?.threads ?? []) {
        await this.subscribe(tx, id, ref);
      }
    }

    if (outcome.acknowledgement && primary) {
      await this.replies.acknowledgeAccepted(tx, id, primary, outcome.acknowledgement);
    }

    const saved = await this.require(tx, id);
    await this.options.executor.start(tx, saved, assignment);
    this.emit("ticket.created", { ticketId: id, decisionId, strength: mandate.strength });
  }

  /** 订阅外部话题并记入 follows。own 为 true 时该话题计入工单自己的完成条件。 */
  async bind(tx: TxRepositories, ticketId: string, thread: ThreadRef, own: boolean): Promise<Ticket> {
    if (!liveTicket(await this.require(tx, ticketId))) throw new UserError("ticketEnded");
    await this.subscribe(tx, ticketId, thread);
    const ticket = await this.require(tx, ticketId);
    const followed = threadKey(thread);
    const follow = ticket.follows?.find((item) => item.thread === followed);
    if (follow) {
      follow.own ||= own;
      delete follow.closed;
    } else {
      ticket.follows = [...(ticket.follows ?? []), { thread: followed, own }];
    }
    ticket.updatedAt = this.now();
    await tx.tickets.save(ticket);
    return ticket;
  }

  /** 外部话题合并或关闭后，检查绑定它的工单是否可以随之收尾。 */
  async threadClosed(
    tx: TxRepositories,
    thread: ThreadRef,
    outcome: "merged" | "closed",
    at: string
  ): Promise<void> {
    const closed = threadKey(thread);
    const openTickets = await tx.tickets.open();
    for (const ticket of openTickets) {
      const follow = ticket.follows?.find((item) => item.thread === closed && !item.closed);
      if (!follow) continue;
      follow.closed = { at, outcome };
      await tx.tickets.save(ticket);
      const done = this.followsDone(ticket);
      if (!done || (await this.unfinished(tx, ticket, at))) continue;
      const resumed = Date.parse(latestAssignment(ticket)?.createdAt ?? "") > Date.parse(at);
      await this.end(tx, ticket.id, "executor", done.outcome, resumed ? this.now() : done.at);
    }
  }

  /** 自有话题（没有自有话题时取全部）均已关闭时，返回最晚的关闭记录。 */
  followsDone(ticket: Ticket): Follow["closed"] {
    const follows = ticket.follows ?? [];
    const own = follows.filter((item) => item.own);
    const counted = own.length ? own : follows;
    if (!counted.length || counted.some((item) => !item.closed)) return undefined;
    return counted
      .map((item) => item.closed!)
      .sort((a, b) => a.at.localeCompare(b.at))
      .at(-1);
  }

  /** 校验 Trigger 可以挂到该工单：未被 Worker 认领，且目标未被人工停止或撤销授权。 */
  async attachable(tx: TxRepositories, ticketId: string, triggerId: string): Promise<Trigger> {
    const trigger = await tx.triggers.get(triggerId);
    if (!trigger) throw new UserError("unknownTrigger");
    await this.leftToWorkers(tx, trigger);
    const current = await this.require(tx, ticketId);
    if (current.ended?.by === "human") throw new UserError("ticketStopped");
    if (!liveTicket(current) && !this.policy().revalidate(current.mandate)) {
      throw new UserError("mandateRevoked");
    }
    return trigger;
  }

  /** 订阅 Trigger 的话题、更新扇出，并按是否已投递决定追加输入或只补备注。 */
  async attach(tx: TxRepositories, ticketId: string, trigger: Trigger, note?: string): Promise<void> {
    for (const ref of trigger.threads) {
      await this.subscribe(tx, ticketId, ref);
    }
    const current: TriggerDisposition = (await tx.triggers.disposition(trigger.id)) ?? {
      fanout: [],
      at: this.now()
    };
    const { context, requeued, ...disposition } = current;
    const followed = context?.filter((id) => id !== ticketId);
    await tx.triggers.saveDisposition(trigger.id, {
      ...disposition,
      fanout: [...new Set([...disposition.fanout, ticketId])],
      ...(followed?.length ? { context: followed } : {})
    });

    const ticket = await this.require(tx, ticketId);
    const id = key("input", ticketId, "trigger", trigger.id);
    const existing = ticket.inputs.find((input) => input.id === id);
    const at = this.now();
    const mkInput = (inputId: string): TicketInput => ({
      id: inputId,
      kind: "trigger",
      triggerId: trigger.id,
      at,
      ...(note ? { note } : {}),
      ...(trigger.human ? { human: true as const } : {})
    });

    if (existing?.kind !== "trigger") {
      await this.addInput(tx, ticket, mkInput(id));
    } else if (note && ticket.undelivered.includes(id)) {
      existing.note = note;
      ticket.updatedAt = at;
      await tx.tickets.save(ticket);
    } else if (
      requeued ||
      !current.fanout.includes(ticketId) ||
      context?.includes(ticketId) ||
      !liveTicket(ticket)
    ) {
      await this.addInput(tx, ticket, mkInput(key("input", ticketId, "trigger", trigger.id, "attached", at)));
    } else if (note) {
      await this.addInput(tx, ticket, mkInput(key("input", ticketId, "trigger", trigger.id, "note", note)));
    }
  }

  /** 仅当工单进行中且最近汇报为 waiting 时注入状态询问。 */
  async requestStatus(tx: TxRepositories, ticketId: string): Promise<boolean> {
    const ticket = await this.require(tx, ticketId);
    if (!liveTicket(ticket) || runningAssignment(ticket)?.report?.state !== "waiting") return false;
    await this.addInput(tx, ticket, {
      id: `status:${ticketId}:${ticket.updatedAt}`,
      kind: "text",
      text: STATUS_REQUEST,
      at: this.now()
    });
    return true;
  }

  /** 以人工身份停止工单。停止后不再被后续消息唤醒。 */
  async stop(tx: TxRepositories, ticketId: string, reason?: string): Promise<Ticket> {
    await this.end(tx, ticketId, "human", "stopped", this.now(), reason);
    return this.require(tx, ticketId);
  }

  /** 结束当前派工、把未读输入重新入队，并启动新派工。 */
  async retry(tx: TxRepositories, ticketId: string): Promise<Ticket> {
    const ticket = await this.require(tx, ticketId);
    const latest = latestAssignment(ticket);
    if (!canRetry(ticket) || !latest) throw new UserError("notRetryable");
    this.endAssignment(ticket, latest, "retried");
    this.requeueUntaken(ticket, latest);
    const assignment = this.newAssignment(ticket);
    ticket.updatedAt = this.now();
    await tx.tickets.save(ticket);
    await this.options.executor.stop(tx, ticket, latest, "retried");
    await this.options.executor.start(tx, ticket, assignment);
    return ticket;
  }

  /** 退订与任务无关的话题。起源话题和工单自有话题不可退订。 */
  async markUnrelated(tx: TxRepositories, ticketId: string, thread: string, reason: string): Promise<void> {
    const ticket = await this.require(tx, ticketId);
    const src = await this.source(tx, ticket);
    if (src?.threads.some((ref) => threadKey(ref) === thread)) throw new UserError("sourceThread");
    if (ticket.follows?.some((item) => item.thread === thread)) throw new UserError("followedThread");
    const currentThread = await tx.threads.get(thread);
    if (!currentThread?.subscriptions.includes(ticketId)) throw new UserError("notFollowing");
    await this.dropSubscriptions(tx, thread, "executor", ticketId, reason);
    const triggers = await this.triggersOf(tx, ticket);
    for (const trigger of triggers) {
      if (
        trigger.threads.some((ref) => threadKey(ref) === thread) &&
        (await this.owners(tx, trigger)).includes(ticketId)
      ) {
        await this.handBack(tx, ticketId, trigger, reason);
      }
    }
  }

  /** 按 effects 给仍开启的工单追加一条 policy-changed 输入。 */
  async policyChanged(
    tx: TxRepositories,
    from: string,
    to: string,
    effects: ReadonlyMap<string, PolicyEffect>
  ): Promise<void> {
    const at = this.now();
    const openTickets = (await tx.tickets.open()).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    for (const ticket of openTickets) {
      const effect = effects.get(ticket.id);
      if (effect) {
        await this.addInput(tx, ticket, {
          id: key("input", ticket.id, "policy", from, to, at),
          kind: "policy-changed",
          from,
          to,
          at,
          effect
        });
      }
    }
  }

  /** 从话题移除订阅与只读上下文，并同步删掉工单上对应的 follow。 */
  async dropSubscriptions(
    tx: TxRepositories,
    thread: string,
    by: "person" | "executor",
    ticketId?: string,
    reason?: string
  ): Promise<boolean> {
    const current = await tx.threads.get(thread);
    const tickets =
      current?.subscriptions.filter((id) => ticketId === undefined || id === ticketId) ?? [];
    if (!current || !tickets.length) return false;
    current.subscriptions = current.subscriptions.filter((id) => !tickets.includes(id));
    if (current.context) {
      const nextCtx = current.context.filter((id) => !tickets.includes(id));
      if (nextCtx.length) current.context = nextCtx;
      else delete current.context;
    }
    await tx.threads.save(current);

    for (const id of tickets) {
      const ticket = await tx.tickets.get(id);
      if (!ticket?.follows?.some((item) => item.thread === thread)) continue;
      const { follows: before, ...rest } = ticket;
      const follows = before.filter((item) => item.thread !== thread);
      await tx.tickets.save(follows.length ? { ...rest, follows } : rest);
    }

    for (const id of tickets) {
      this.emit("thread.unsubscribed", {
        threadKey: current.key,
        ticketId: id,
        by,
        ...(reason ? { reason } : {})
      });
    }
    return true;
  }

  /** 幂等追加输入。等人期间的自动输入先扣住；否则投递给运行中或待启动的派工。 */
  async addInput(tx: TxRepositories, ticket: Ticket, input: TicketInput): Promise<void> {
    if (ticket.inputs.some((existing) => existing.id === input.id)) return;
    ticket.inputs.push(input);
    ticket.updatedAt = this.now();
    const held = liveTicket(ticket) && automatic(input) && waitsForPerson(ticket);
    if (!held) ticket.undelivered.push(input.id);
    await tx.tickets.save(ticket);
    if (!liveTicket(ticket) || held) return;
    const running = runningAssignment(ticket);
    const latest = latestAssignment(ticket);
    if (running) {
      await this.options.executor.deliver(tx, ticket, running);
    } else if (latest?.state === "pending" && !waitsForPerson(ticket)) {
      await this.options.executor.start(tx, ticket, latest);
    }
  }

  /** 用尚未投递的人类消息唤醒已结束工单。人工停止、暂停或授权失效时不唤醒。 */
  async wake(tx: TxRepositories, ticketId: string): Promise<void> {
    const ticket = await tx.tickets.get(ticketId);
    if (!ticket || liveTicket(ticket) || ticket.ended?.by === "human" || !ticket.undelivered.length) {
      return;
    }
    const policy = this.policy();
    if (policy.paused) return;
    if (!policy.revalidate(ticket.mandate)) {
      await this.refuse(tx, ticket);
      return;
    }
    const first = ticket.undelivered
      .map((id) => ticket.inputs.find((input) => input.id === id))
      .find((input) => input?.kind === "trigger" && input.human);
    if (first?.kind !== "trigger") return;
    const at = this.now();
    delete ticket.ended;
    ticket.updatedAt = at;
    const assignment = this.newAssignment(ticket);
    const resumed: TicketInput = {
      id: key("input", ticket.id, "resumed", first.triggerId),
      kind: "resumed",
      triggerId: first.triggerId,
      at
    };
    ticket.inputs.push(resumed);
    ticket.undelivered.unshift(resumed.id);
    await tx.tickets.save(ticket);
    await this.options.executor.start(tx, ticket, assignment);
    this.emit("ticket.resumed", { ticketId, triggerId: first.triggerId });
  }

  /** 结束被打断的派工，写入恢复说明并启动新派工。 */
  async restart(
    tx: TxRepositories,
    ticket: Ticket,
    running: Assignment,
    reason: string,
    note: string
  ): Promise<void> {
    this.endAssignment(ticket, running, reason);
    this.requeueUntaken(ticket, running);
    const assignment = this.newAssignment(ticket);
    const at = this.now();
    const input: TicketInput = {
      id: key("input", ticket.id, "restart", assignment.id),
      kind: "text",
      text: note,
      at
    };
    ticket.inputs.push(input);
    ticket.undelivered.push(input.id);
    ticket.updatedAt = at;
    await tx.tickets.save(ticket);
    await this.options.executor.start(tx, ticket, assignment);
  }

  /** 结束工单、清空未投递队列，并把未被认领的 Trigger 交回评估。 */
  async end(
    tx: TxRepositories,
    ticketId: string,
    by: TicketEndBy,
    outcome: TicketOutcome,
    at = this.now(),
    reason?: string
  ): Promise<void> {
    const ticket = await this.require(tx, ticketId);
    if (!liveTicket(ticket)) return;
    const stopping = ticket.assignments.filter((assignment) => assignment.state !== "ended");
    const why = reason && reason !== outcome ? { reason } : {};
    const until = readUntil(ticket);
    const waiting = await this.triggersOf(tx, ticket, ticket.undelivered);
    const unreadIds = ticket.inputs.flatMap((input) =>
      input.kind === "trigger" && (!readBefore(input, until) || ticket.undelivered.includes(input.id))
        ? [input.id]
        : []
    );
    const left = await this.untaken(tx, ticket, unreadIds);
    ticket.ended = { at, by, outcome, ...why };
    ticket.undelivered = [];
    ticket.updatedAt = this.now();
    delete ticket.attention;
    delete ticket.delivery;
    for (const assignment of stopping) {
      assignment.state = "ended";
      assignment.endedAt = at;
    }
    await tx.tickets.save(ticket);
    await this.letGo(tx, ticketId, waiting, left);
    this.emit("ticket.ended", { ticketId, by, outcome, ...why });
    for (const assignment of stopping) {
      await this.options.executor.stop(tx, ticket, assignment, reason ?? outcome);
    }
  }

  /** 向进行中的工单追加一条不扩大授权的备注。 */
  async note(tx: TxRepositories, ticketId: string, text: string): Promise<Ticket> {
    const ticket = await this.require(tx, ticketId);
    if (!liveTicket(ticket)) throw new UserError("ticketEnded");
    const at = this.now();
    await this.addInput(tx, ticket, {
      id: key("input", ticketId, "note", at, text),
      kind: "note",
      text,
      at
    });
    return this.require(tx, ticketId);
  }

  /** 以只读上下文订阅话题。已有正式订阅时返回 false，不降级为上下文。 */
  async followForContext(tx: TxRepositories, ticketId: string, ref: ThreadRef): Promise<boolean> {
    if (!liveTicket(await this.require(tx, ticketId))) throw new UserError("ticketEnded");
    const current = await this.thread(tx, ref);
    if (current.subscriptions.includes(ticketId)) return false;
    await this.subscribe(tx, ticketId, ref);
    const updated = await this.thread(tx, ref);
    updated.context = [...(updated.context ?? []), ticketId];
    await tx.threads.save(updated);
    return true;
  }

  /** 展开工单输入所指向的 Trigger。ids 缺省时展开全部。 */
  private async triggersOf(tx: TxRepositories, ticket: Ticket, ids?: readonly string[]): Promise<Trigger[]> {
    const out: Trigger[] = [];
    for (const input of ticket.inputs) {
      if (input.kind !== "trigger") continue;
      if (ids && !ids.includes(input.id)) continue;
      const trig = await tx.triggers.get(input.triggerId);
      if (trig) out.push(trig);
    }
    return out;
  }

  /** 工单是否已通过确认或回答认领该 Trigger。 */
  private async takenUp(tx: TxRepositories, ticket: Ticket, trigger: Trigger): Promise<boolean> {
    const disposition = await tx.triggers.disposition(trigger.id);
    if (disposition?.acked) return disposition.acked.includes(ticket.id);
    return (await this.options.outbox.status(tx, key("ack", trigger.id))) !== undefined;
  }

  /** 仍归本工单、但尚未被认领的 Trigger。 */
  private async untaken(tx: TxRepositories, ticket: Ticket, ids: readonly string[]): Promise<Trigger[]> {
    const list = await this.triggersOf(tx, ticket, ids);
    const out: Trigger[] = [];
    for (const trigger of list) {
      const ownerIds = await this.owners(tx, trigger);
      if (ownerIds.includes(ticket.id) && !(await this.takenUp(tx, ticket, trigger))) {
        out.push(trigger);
      }
    }
    return out;
  }

  /** 从扇出中移除本工单；无人认领且没有终局裁决时，把 Trigger 重新入队。 */
  private async letGo(
    tx: TxRepositories,
    ticketId: string,
    waiting: readonly Trigger[],
    left: readonly Trigger[]
  ): Promise<void> {
    const seen = new Set<string>();
    for (const trigger of [...waiting, ...left]) {
      if (seen.has(trigger.id)) continue;
      seen.add(trigger.id);
      const disposition = await tx.triggers.disposition(trigger.id);
      if (disposition?.fanout.includes(ticketId)) {
        await tx.triggers.saveDisposition(trigger.id, {
          ...disposition,
          fanout: disposition.fanout.filter((id) => id !== ticketId)
        });
      }
    }
    for (const trigger of left) {
      const disposition = await tx.triggers.disposition(trigger.id);
      const decision = disposition?.decisionId ? await tx.decisions.get(disposition.decisionId) : undefined;
      const stopped =
        decision?.kind === "stop" &&
        decision.ticketId === ticketId &&
        !disposition?.handbacks?.length;
      const decided = Boolean(decision && (settled(decision) || stopped));
      const ownerIds = await this.owners(tx, trigger);
      if (!ownerIds.length && !disposition?.acked?.length && !decided) {
        await this.queueForEval(tx, trigger);
      }
    }
  }

  /** 授权失效时放弃未投递输入，并把未认领的 Trigger 交回。 */
  private async refuse(tx: TxRepositories, ticket: Ticket): Promise<void> {
    const waiting = await this.triggersOf(tx, ticket, ticket.undelivered);
    const left = await this.untaken(tx, ticket, ticket.undelivered);
    ticket.undelivered = [];
    await tx.tickets.save(ticket);
    await this.letGo(tx, ticket.id, waiting, left);
  }

  /** 把已投递给被替换派工、但模型尚未读取的输入放回队列头部。 */
  private requeueUntaken(ticket: Ticket, replaced: Assignment): void {
    const untaken = ticket.inputs.filter(
      (input) =>
        input.kind === "trigger" &&
        input.readAt === null &&
        input.deliveredTo === replaced.id &&
        !ticket.undelivered.includes(input.id)
    );
    ticket.undelivered.unshift(...untaken.map((input) => input.id));
  }

  /** 话题关闭后，工单是否仍有已认领或晚于关闭时间的未完成工作。 */
  private async unfinished(tx: TxRepositories, ticket: Ticket, at: string): Promise<boolean> {
    const until = readUntil(ticket, false);
    const unreadIds = ticket.inputs.flatMap((input) =>
      input.kind === "trigger" && !readBefore(input, until) ? [input.id] : []
    );
    const triggers = await this.triggersOf(tx, ticket, unreadIds);
    let taken = false;
    for (const trigger of triggers) {
      if ((await this.owners(tx, trigger)).includes(ticket.id) && (await this.takenUp(tx, ticket, trigger))) {
        taken = true;
        break;
      }
    }
    const latest = latestAssignment(ticket);
    if (taken || !(Date.parse(latest?.createdAt ?? "") > Date.parse(at))) return taken;
    const report = latest?.report;
    const later = ticket.inputs.some(
      (input) => input.kind !== "policy-changed" && Date.parse(input.at) > Date.parse(report?.at ?? "")
    );
    return report?.state !== "ready" || ticket.undelivered.length > 0 || later;
  }

  /** 追加一个 pending 派工并清除旧的投递失败。 */
  private newAssignment(ticket: Ticket): Assignment {
    const assignment: Assignment = {
      id: key("assignment", ticket.id, String(ticket.assignments.length)),
      state: "pending",
      createdAt: this.now()
    };
    ticket.assignments.push(assignment);
    delete ticket.delivery;
    return assignment;
  }

  /** 就地结束派工并发出 assignment.ended。 */
  private endAssignment(ticket: Ticket, assignment: Assignment, reason: string): void {
    assignment.state = "ended";
    assignment.endedAt = this.now();
    assignment.endedReason = reason;
    this.emit("assignment.ended", { ticketId: ticket.id, assignmentId: assignment.id, reason });
  }

  /** 建立正式订阅，并把同一工单从只读上下文提升出来。 */
  private async subscribe(tx: TxRepositories, ticketId: string, ref: ThreadRef): Promise<void> {
    const thread = await this.thread(tx, ref);
    if (!thread.subscriptions.includes(ticketId)) {
      thread.subscriptions.push(ticketId);
      this.emit("thread.subscribed", { threadKey: thread.key, ticketId });
    }
    if (thread.context?.includes(ticketId)) {
      const next = thread.context.filter((id) => id !== ticketId);
      if (next.length) thread.context = next;
      else delete thread.context;
    }
    await tx.threads.save(thread);
  }
}
