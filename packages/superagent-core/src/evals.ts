import { UserError } from "./errors.js";
import { key } from "./ids.js";
import {
  liveTicket,
  threadKey,
  type Decision,
  type DecisionKind,
  type Evaluation,
  type Mandate,
  type MandateBasis,
  type Strength,
  type Thread,
  type Trigger
} from "./model.js";
import { EnginePart, type EngineOptions } from "./part.js";
import type { AssessmentOutcome, Candidate, Policy, TxRepositories } from "./ports.js";
import { said, type Reason } from "./reasons.js";
import type { Replies } from "./replies.js";
import type { Tickets } from "./tickets.js";

/**
 * Thread 级评估与路由决策状态机：同 Thread 串行防抖批处理、过期重排、accept/answer/stop/ignore/unavailable 决策。
 * @author ding.shichen
 */

/** 带可选 evalId 的评估结论，用于拒绝已经过期或被替换的评估。 */
export type Outcome = AssessmentOutcome & { evalId?: string };

/** 落库前的裁决草稿。 */
interface Finished {
  kind: DecisionKind;
  reason: Reason[];
  audit?: Record<string, unknown>;
  ticketId?: string;
  mandate?: Mandate;
}

/** 把字符串或 Reason 归一成原因列表；缺省时使用 fallback。 */
const reasonOf = (reason: string | Reason | undefined, fallback: Reason): Reason[] =>
  reason === undefined ? [fallback] : [typeof reason === "string" ? said(reason) : reason];

/** 两档强度取更强的一档。只要有一边是 explicit 就为 explicit。 */
const stronger = (a: Strength, b: Strength): Strength =>
  a === "explicit" || b === "explicit" ? "explicit" : "inferred";

/** 同等授权强度下按触达明确度排序：私聊/点名/例行 > @所有人 > 群聊开放消息 > 话题跟进 > 其余。 */
const basisPriority = (basis: MandateBasis): number => {
  if (basis.via === "routine") return 4;
  if (basis.via === "addressed") {
    if (basis.addressed === "direct" || basis.addressed === "mention") return 4;
    if (basis.addressed === "all") return 3;
    if (basis.addressed === "open") return 2;
  }
  if (basis.via === "followup") return 1;
  return 0;
};

/** 超时后最多重排次数。超过后记为 unavailable。 */
const REQUEUES = 2;

/** 话题评估写者。同一话题同时只有一轮评估。 */
export class Evals extends EnginePart {
  constructor(
    options: EngineOptions,
    private readonly tickets: Tickets,
    private readonly replies: Replies
  ) {
    super(options);
  }

  /**
   * 推进评估计时。
   * 暂停时冻结，恢复时按暂停时长顺延 deadline；送达后超时则重排或记 unavailable。
   */
  async due(tx: TxRepositories, threadKeyValue: string, policy: Policy): Promise<void> {
    const thread = await tx.threads.get(threadKeyValue);
    const evaluation = thread?.evaluating;
    if (!thread || !evaluation || (policy.paused && evaluation.pausedAt)) return;
    const now = this.now();
    if (policy.paused) {
      evaluation.pausedAt = now;
    } else if (evaluation.pausedAt) {
      evaluation.deadline = new Date(
        Date.parse(evaluation.deadline) + Date.parse(now) - Date.parse(evaluation.pausedAt)
      ).toISOString();
      delete evaluation.pausedAt;
    } else if (evaluation.delivered && evaluation.deadline <= now) {
      await this.expire(tx, thread);
      return;
    } else {
      return;
    }
    await tx.threads.save(thread);
  }

  /** 候选卡送达后才开始计时。重复送达忽略。 */
  async delivered(tx: TxRepositories, evalId: string, policy: Policy): Promise<void> {
    const active = await tx.threads.active();
    const thread = active.find((item) => item.evaluating?.id === evalId);
    if (!thread?.evaluating || thread.evaluating.delivered) return;
    const now = this.now();
    thread.evaluating.delivered = now;
    thread.evaluating.deadline = new Date(Date.parse(now) + policy.evalTimeoutMs).toISOString();
    await tx.threads.save(thread);
  }

  /**
   * 把 pending 收成一批评估。
   * 已直通 Worker 的跟进和已经接过单的 Trigger 会先被剔除。
   */
  async start(tx: TxRepositories, threadKeyValue: string, policy: Policy): Promise<void> {
    const thread = await tx.threads.get(threadKeyValue);
    if (!thread || thread.evaluating || !thread.pending.length) return;
    const at = this.now();

    const followups: string[] = [];
    for (const id of thread.pending) {
      const trig = await tx.triggers.get(id);
      if (trig && (await this.owners(tx, trig)).length > 0) {
        followups.push(id);
      }
    }
    if (followups.length) {
      thread.pending = thread.pending.filter((id) => !followups.includes(id));
      await tx.threads.save(thread);
      for (const triggerId of followups) {
        this.emit("trigger.followup", { triggerId });
      }
      if (!thread.pending.length) return;
    }

    const accepted = await this.accepted(tx, thread.key);
    const started = thread.pending.filter((id) => accepted.has(id));
    if (started.length) {
      const reasons: Reason[] = started.map((id) => ({
        code: "startedTicket",
        triggerId: id,
        values: { ticket: accepted.get(id)!.ticketId! }
      }));
      await this.ignore(tx, thread, started, reasons, policy, at);
    }

    const triggers: Trigger[] = [];
    for (const id of thread.pending) {
      const trig = await tx.triggers.get(id);
      if (trig) triggers.push(trig);
    }
    const tickets = await this.ticketsOnThread(tx, thread);
    const reasons: Reason[] = [];
    let strongest: { trigger: Trigger; strength: Strength; basis: MandateBasis } | undefined;

    for (const trigger of triggers) {
      const gate = policy.gate(trigger, thread, tickets);
      if (!gate.admissible) {
        reasons.push({ code: gate.reason, triggerId: trigger.id });
        continue;
      }
      const weaker = !strongest || stronger(strongest.strength, gate.strength) !== strongest.strength;
      const sameStrength = strongest !== undefined && gate.strength === strongest.strength;
      const curRank = basisPriority(gate.basis);
      const prevRank = strongest ? basisPriority(strongest.basis) : -1;
      const higherPriority = sameStrength && curRank > prevRank;
      const later = sameStrength && curRank === prevRank && trigger.at >= strongest!.trigger.at;
      if (weaker || higherPriority || later) {
        strongest = { trigger, strength: gate.strength, basis: gate.basis };
      }
    }

    if (!strongest) {
      if (thread.pending.length) {
        await this.ignore(
          tx,
          thread,
          [...thread.pending],
          reasons.length ? reasons : [{ code: "noAdmissible" }],
          policy,
          at
        );
      }
      await tx.threads.save(thread);
      return;
    }

    const evalId = key("eval", thread.key, policy.version, at, ...thread.pending);
    const deadline = new Date(Date.parse(at) + policy.evalTimeoutMs).toISOString();
    const {
      strength,
      trigger: { actor },
      basis
    } = strongest;
    thread.evaluating = {
      id: evalId,
      threadKey: thread.key,
      triggerIds: [...thread.pending],
      primary: strongest.trigger.id,
      strength,
      actor,
      basis,
      policyVersion: policy.version,
      startedAt: at,
      deadline
    };
    thread.pending = [];
    await tx.threads.save(thread);

    for (const trigger of triggers) {
      const existing = (await tx.triggers.disposition(trigger.id)) ?? { fanout: [], at };
      await tx.triggers.saveDisposition(trigger.id, { ...existing, evalId });
    }

    this.emit("eval.started", {
      evalId,
      threadKey: thread.key,
      triggerIds: thread.evaluating.triggerIds,
      strength: strongest.strength
    });
    await this.options.assessor.request(tx, await this.candidateOf(tx, thread));
  }

  /** 读取 Trigger 当前所在评估的候选卡。不在评估中时返回 undefined。 */
  async candidate(tx: TxRepositories, triggerId: string): Promise<Candidate | undefined> {
    const thread = await this.holding(tx, triggerId);
    return thread ? this.candidateOf(tx, thread) : undefined;
  }

  /**
   * 提交裁决。
   * evalId 必须对应当前评估；除 stop 外，不得越过已经直通 Worker 的跟进。
   */
  async decide(tx: TxRepositories, triggerId: string, outcome: Outcome): Promise<Decision> {
    const trigger = await tx.triggers.get(triggerId);
    if (!trigger) throw new UserError("unknownTrigger");
    const held = await this.holding(tx, triggerId);
    if (outcome.evalId && held?.evaluating?.id !== outcome.evalId) {
      throw new UserError("evalFinished", { eval: outcome.evalId });
    }

    if (outcome.kind === "accept") {
      const earlier = (await this.accepted(tx, threadKey(trigger.threads[0]!))).get(triggerId);
      if (earlier) {
        const others = held?.evaluating?.triggerIds.filter((id) => id !== triggerId) ?? [];
        if (held && others.length) {
          await this.reassess(
            tx,
            held,
            { code: "acceptedBefore", values: { trigger: triggerId } },
            [triggerId]
          );
        } else if (held) {
          await this.finish(tx, held, held.evaluating!, {
            kind: "ignore",
            reason: [{ code: "startedTicket", triggerId, values: { ticket: earlier.ticketId! } }]
          });
        }
        return earlier;
      }
    }

    if (outcome.kind !== "stop") {
      await this.leftToWorkers(tx, trigger);
    }

    const thread = held ?? (await this.thread(tx, trigger.threads[0]!));
    const evaluation =
      held?.evaluating ??
      (await this.directEval(
        tx,
        thread,
        trigger,
        outcome.kind,
        outcome.kind === "stop" ? outcome.ticketId : undefined
      ));

    if (
      outcome.kind === "accept" &&
      evaluation.strength !== "explicit" &&
      !this.policy().admitsInferred(outcome.rules ?? [])
    ) {
      throw new UserError("notExplicit");
    }

    return this.decideEval(tx, thread, evaluation, outcome, trigger);
  }

  /** 人工要求重评。Trigger 仍在评估中时返回 false。 */
  async reevaluate(tx: TxRepositories, triggerId: string): Promise<boolean> {
    const trigger = await tx.triggers.get(triggerId);
    if (!trigger) throw new UserError("unknownTrigger");
    if (await this.holding(tx, triggerId)) return false;
    await this.queueForEval(tx, trigger);
    const disposition = (await tx.triggers.disposition(triggerId)) ?? {
      fanout: [],
      at: this.now()
    };
    await tx.triggers.saveDisposition(triggerId, { ...disposition, requeued: true });
    this.emit("trigger.requeued", { triggerId });
    return true;
  }

  /** Worker 交回超出范围的 Trigger。重复交回拒绝。 */
  async handback(
    tx: TxRepositories,
    ticketId: string,
    triggerId: string,
    reason: string
  ): Promise<boolean> {
    const ticket = await this.require(tx, ticketId);
    if (!ticket.inputs.some((input) => input.kind === "trigger" && input.triggerId === triggerId)) {
      throw new UserError("notReached");
    }
    const disposition = await tx.triggers.disposition(triggerId);
    if (disposition?.handbacks?.some((item) => item.ticketId === ticketId)) {
      throw new UserError("handedBack");
    }
    const trigger = await tx.triggers.get(triggerId);
    if (!trigger) throw new UserError("unknownTrigger");
    return this.handBack(tx, ticketId, trigger, reason);
  }

  /** 把一条 unavailable 裁决标为已忽略。 */
  async dismiss(tx: TxRepositories, decisionId: string): Promise<Decision> {
    const decision = await tx.decisions.get(decisionId);
    if (decision?.kind !== "unavailable") throw new UserError("unknownProblem");
    decision.dismissed = true;
    await tx.decisions.save(decision);
    return decision;
  }

  /**
   * 评估投递遇到不可恢复错误（例如 Bot 运行模型停用）时，记录不可用裁决并解除阻塞评估状态。
   * @author ding.shichen
   */
  async fail(tx: TxRepositories, evalId: string, reason: string): Promise<Decision | null> {
    const active = await tx.threads.active();
    const thread = active.find((t) => t.evaluating?.id === evalId);
    if (!thread?.evaluating) return null;
    return this.finish(tx, thread, thread.evaluating, {
      kind: "unavailable",
      reason: [{ code: "said", values: { text: reason } }]
    });
  }

  /**
   * 终止指定前缀会话下正在评估中或排队待评估的话题，防止用户点击停止后继续或延后触发思考。
   * @author ding.shichen
   */
  async abortByThreadPrefix(
    tx: TxRepositories,
    threadKeyPrefix: string,
    policy: Policy
  ): Promise<{ evalIds: string[]; clearedThreads: string[] }> {
    const active = await tx.threads.active();
    const evalIds: string[] = [];
    const clearedThreads: string[] = [];
    const reason: Reason = { code: "humanStop" };
    for (const thread of active) {
      if (!thread.key.startsWith(threadKeyPrefix)) continue;
      let touched = false;
      if (thread.evaluating) {
        evalIds.push(thread.evaluating.id);
        await this.finish(tx, thread, thread.evaluating, {
          kind: "ignore",
          reason: [reason]
        });
        touched = true;
      }
      if (thread.pending.length > 0) {
        await this.ignore(tx, thread, [...thread.pending], [reason], policy, this.now());
        await tx.threads.save(thread);
        touched = true;
      }
      if (touched) {
        clearedThreads.push(thread.key);
      }
    }
    return { evalIds, clearedThreads };
  }

  /** 挂接成功后，把 Trigger 从待评估队列撤回。 */
  async withdraw(tx: TxRepositories, trigger: Trigger): Promise<void> {
    const thread = await tx.threads.get(threadKey(trigger.threads[0]!));
    if (!thread?.pending.includes(trigger.id)) return;
    thread.pending = thread.pending.filter((id) => id !== trigger.id);
    await tx.threads.save(thread);
  }

  /** 记录 Trigger 已路由到工单。它是当前批次的唯一目标时直接结束评估。 */
  async routed(tx: TxRepositories, triggerId: string, ticketId: string): Promise<void> {
    const held = await this.holding(tx, triggerId);
    const reason: Reason = { code: "routed", values: { ticket: ticketId } };
    if (held?.evaluating?.triggerIds.length === 1) {
      await this.finish(tx, held, held.evaluating, { kind: "ignore", reason: [reason] });
    } else if (held) {
      await this.reassess(tx, held, { ...reason, triggerId }, [triggerId]);
    }
  }

  /** 策略版本变化时，把所有进行中的评估打回重排。 */
  async policyChanged(tx: TxRepositories, from: string, to: string): Promise<void> {
    const active = await tx.threads.active();
    for (const thread of active) {
      if (thread.evaluating) {
        await this.reassess(tx, thread, { code: "policyChanged" });
      }
    }
    this.emit("policy.changed", { from, to });
  }

  /** 评估超时。未超过重排上限时放回 pending，否则记 unavailable。 */
  private async expire(tx: TxRepositories, thread: Thread): Promise<void> {
    const expired = (thread.expired ?? 0) + 1;
    if (expired > REQUEUES) {
      await this.finish(tx, thread, thread.evaluating!, {
        kind: "unavailable",
        reason: [{ code: "timeout" }]
      });
      return;
    }
    const { id, triggerIds } = thread.evaluating!;
    delete thread.evaluating;
    thread.expired = expired;
    thread.pending = [...triggerIds, ...thread.pending.filter((item) => !triggerIds.includes(item))];
    await tx.threads.save(thread);
    await this.options.assessor.release?.(tx, id);
  }

  /** 以 unavailable 结束当前评估，并把未被排除的 Trigger 放回队列。 */
  private async reassess(
    tx: TxRepositories,
    thread: Thread,
    reason: Reason,
    without: string[] = []
  ): Promise<Decision> {
    const ids = thread.evaluating!.triggerIds.filter((id) => !without.includes(id));
    const decision = await this.finish(tx, thread, thread.evaluating!, {
      kind: "unavailable",
      reason: [reason]
    });
    const current = (await tx.threads.get(thread.key))!;
    current.pending = [...ids, ...current.pending.filter((id) => !ids.includes(id))];
    await tx.threads.save(current);
    return decision;
  }

  /** 返回正持有该 Trigger 的评估话题；不在当前批次中则为 undefined。 */
  private async holding(tx: TxRepositories, triggerId: string): Promise<Thread | undefined> {
    const trigger = await tx.triggers.get(triggerId);
    const thread = trigger && trigger.threads[0] ? await tx.threads.get(threadKey(trigger.threads[0])) : undefined;
    return thread?.evaluating?.triggerIds.includes(triggerId) ? thread : undefined;
  }

  /** 把评估运行态展开成送给 Router 的候选卡。 */
  private async candidateOf(tx: TxRepositories, thread: Thread): Promise<Candidate> {
    const evaluation = thread.evaluating!;
    const triggers: Trigger[] = [];
    for (const id of evaluation.triggerIds) {
      const trig = await tx.triggers.get(id);
      if (trig) triggers.push(trig);
    }
    const { id: evalId, primary, strength, policyVersion } = evaluation;
    return {
      evalId,
      thread,
      triggers,
      ...(primary ? { primaryTriggerId: primary } : {}),
      strength,
      policyVersion,
      tickets: await this.ticketsOnThread(tx, thread)
    };
  }

  /** 不经 Router 直接记下 ignore，并从 pending 移除这些 Trigger。 */
  private async ignore(
    tx: TxRepositories,
    thread: Thread,
    ids: string[],
    reason: Reason[],
    policy: Policy,
    at: string
  ): Promise<void> {
    const evaluation: Evaluation = {
      id: key("eval", thread.key, "ignored", policy.version, at, ...ids),
      threadKey: thread.key,
      triggerIds: ids,
      strength: "inferred",
      actor: { source: thread.ref.source, id: "" },
      basis: { via: "followup" },
      policyVersion: policy.version,
      startedAt: at,
      deadline: at
    };
    await this.record(tx, thread, evaluation, { kind: "ignore", reason });
    thread.pending = thread.pending.filter((id) => !ids.includes(id));
    delete thread.expired;
  }

  /** 该话题上已经 accept 过的 Trigger 到其裁决的映射。 */
  private async accepted(tx: TxRepositories, threadKeyValue: string): Promise<Map<string, Decision>> {
    const map = new Map<string, Decision>();
    const decisions = await tx.decisions.byThread(threadKeyValue);
    for (const decision of decisions) {
      if (decision.kind !== "accept" || !decision.ticketId) continue;
      for (const id of decision.triggerIds) {
        if (!map.has(id)) map.set(id, decision);
      }
    }
    return map;
  }

  /** 没有进行中的评估时，为一次直接裁决现场构造评估。未准入则拒绝。 */
  private async directEval(
    tx: TxRepositories,
    thread: Thread,
    trigger: Trigger,
    kind: AssessmentOutcome["kind"],
    ticketId?: string
  ): Promise<Evaluation> {
    const policy = this.policy();
    const gate = policy.gate(trigger, thread, await this.ticketsOnThread(tx, thread));
    if (!gate.admissible) throw new UserError("notAdmissible", { reason: gate.reason });
    const at = this.now();
    if (thread.pending.includes(trigger.id)) {
      thread.pending = thread.pending.filter((id) => id !== trigger.id);
      await tx.threads.save(thread);
    }
    const id = key(
      "eval",
      thread.key,
      "direct",
      trigger.id,
      kind,
      ...(ticketId ? [ticketId] : []),
      at
    );
    return {
      id,
      threadKey: thread.key,
      triggerIds: [trigger.id],
      primary: trigger.id,
      strength: gate.strength,
      actor: trigger.actor,
      basis: gate.basis,
      policyVersion: policy.version,
      startedAt: at,
      deadline: at
    };
  }

  /** 按结论种类落裁决。策略版本已变时改为重排，不执行原结论。 */
  private async decideEval(
    tx: TxRepositories,
    thread: Thread,
    evaluation: Evaluation,
    outcome: AssessmentOutcome,
    trigger: Trigger
  ): Promise<Decision> {
    const audit = outcome.audit ? { audit: outcome.audit } : {};
    if (this.policy().version !== evaluation.policyVersion) {
      if (thread.evaluating?.id === evaluation.id) {
        return this.reassess(tx, thread, { code: "policyChanged" });
      }
      return this.finish(tx, thread, evaluation, {
        kind: "unavailable",
        reason: [{ code: "policyChanged" }],
        ...audit
      });
    }

    const unassessed =
      outcome.kind === "ignore" && evaluation.strength !== "explicit" && !outcome.audit
        ? [{ code: "ignoredFromCard" }]
        : [];
    if (outcome.kind === "ignore" || outcome.kind === "unavailable") {
      return this.finish(tx, thread, evaluation, {
        kind: outcome.kind,
        reason: [...unassessed, ...reasonOf(outcome.reason, { code: "ignoredFromCard" })],
        ...audit
      });
    }

    if (outcome.kind === "answer") {
      const targetTrigger = evaluation.primary
        ? (await tx.triggers.get(evaluation.primary)) ?? trigger
        : trigger;
      await this.replies.answerDirect(tx, targetTrigger, outcome.text);
      return this.finish(tx, thread, evaluation, {
        kind: "answer",
        reason: reasonOf(outcome.reason, { code: "directAnswered" }),
        ...audit
      });
    }

    if (outcome.kind === "stop") {
      const ticket = await tx.tickets.get(outcome.ticketId);
      if (!ticket || !liveTicket(ticket)) {
        return this.finish(tx, thread, evaluation, {
          kind: "ignore",
          reason: [{ code: "stopUnknown" }],
          ...audit
        });
      }
      if (evaluation.strength !== "explicit") {
        return this.finish(tx, thread, evaluation, {
          kind: "ignore",
          reason: [{ code: "stopNotExplicit" }],
          ...audit
        });
      }
      const decision = await this.finish(tx, thread, evaluation, {
        kind: "stop",
        reason: reasonOf(outcome.reason, { code: "humanStop" }),
        ticketId: ticket.id,
        ...audit
      });
      await this.tickets.end(
        tx,
        ticket.id,
        "human",
        "stopped",
        this.now(),
        typeof outcome.reason === "string" ? outcome.reason : undefined
      );
      return decision;
    }

    if (outcome.kind === "accept") {
      return this.accept(tx, thread, evaluation, outcome);
    }

    return this.finish(tx, thread, evaluation, {
      kind: outcome.kind,
      reason: [...unassessed, ...reasonOf(outcome.reason, { code: "ignoredFromCard" })],
      ...audit
    });
  }

  /** 落 accept 裁决，并按授权创建工单。 */
  private async accept(
    tx: TxRepositories,
    thread: Thread,
    evaluation: Evaluation,
    outcome: Extract<AssessmentOutcome, { kind: "accept" }>
  ): Promise<Decision> {
    const at = this.now();
    const basis = { ...evaluation.basis, ...(outcome.rules ? { rules: outcome.rules } : {}) };
    const { strength, policyVersion, actor } = evaluation;
    const mandate: Mandate = { strength, policyVersion, basis, actor, scope: outcome.scope };
    const ticketId = key("ticket", evaluation.id);
    const audit = outcome.audit ? { audit: outcome.audit } : {};
    const decision = await this.finish(tx, thread, evaluation, {
      kind: "accept",
      reason: reasonOf(outcome.reason, { code: "explicitRouted" }),
      ...audit,
      mandate,
      ticketId
    });
    await this.tickets.create(tx, ticketId, decision.id, mandate, evaluation, outcome, at);
    return decision;
  }

  /** 记录裁决。若结束的是话题上的当前评估，则清空评估并释放 Assessor。 */
  private async finish(
    tx: TxRepositories,
    thread: Thread,
    evaluation: Evaluation,
    outcome: Finished
  ): Promise<Decision> {
    const decision = await this.record(tx, thread, evaluation, outcome);
    if (thread.evaluating?.id !== evaluation.id) return decision;
    delete thread.evaluating;
    delete thread.expired;
    await tx.threads.save(thread);
    await this.options.assessor.release?.(tx, evaluation.id);
    return decision;
  }

  /** 写入 Decision，并把 evalId 与 decisionId 回填到本批 Trigger 的处置记录。 */
  private async record(
    tx: TxRepositories,
    thread: Thread,
    evaluation: Evaluation,
    outcome: Finished
  ): Promise<Decision> {
    const at = this.now();
    const decision: Decision = {
      id: key("decision", evaluation.id),
      evalId: evaluation.id,
      threadKey: thread.key,
      triggerIds: evaluation.triggerIds,
      policyVersion: evaluation.policyVersion,
      at,
      kind: outcome.kind,
      reason: outcome.reason,
      strength: evaluation.strength,
      ...(outcome.ticketId ? { ticketId: outcome.ticketId } : {}),
      ...(outcome.mandate ? { mandate: outcome.mandate } : {}),
      ...(outcome.audit ? { audit: outcome.audit } : {})
    };
    await tx.decisions.save(decision);
    for (const id of evaluation.triggerIds) {
      const disposition = (await tx.triggers.disposition(id)) ?? { fanout: [], at };
      await tx.triggers.saveDisposition(id, {
        ...disposition,
        evalId: evaluation.id,
        decisionId: decision.id
      });
    }
    this.emit("decision.recorded", {
      decisionId: decision.id,
      kind: decision.kind,
      threadKey: thread.key
    });
    return decision;
  }
}
