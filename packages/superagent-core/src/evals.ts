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
export type Outcome = AssessmentOutcome & { evalId?: string };

interface Finished {
  kind: DecisionKind;
  reason: Reason[];
  audit?: Record<string, unknown>;
  ticketId?: string;
  mandate?: Mandate;
}

const reasonOf = (reason: string | Reason | undefined, fallback: Reason): Reason[] =>
  reason === undefined ? [fallback] : [typeof reason === "string" ? said(reason) : reason];

const stronger = (a: Strength, b: Strength): Strength =>
  a === "explicit" || b === "explicit" ? "explicit" : "inferred";

const REQUEUES = 2;

export class Evals extends EnginePart {
  constructor(
    options: EngineOptions,
    private readonly tickets: Tickets,
    private readonly replies: Replies
  ) {
    super(options);
  }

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

  async delivered(tx: TxRepositories, evalId: string, policy: Policy): Promise<void> {
    const active = await tx.threads.active();
    const thread = active.find((item) => item.evaluating?.id === evalId);
    if (!thread?.evaluating || thread.evaluating.delivered) return;
    const now = this.now();
    thread.evaluating.delivered = now;
    thread.evaluating.deadline = new Date(Date.parse(now) + policy.evalTimeoutMs).toISOString();
    await tx.threads.save(thread);
  }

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
      const later = gate.strength === strongest?.strength && trigger.at >= strongest.trigger.at;
      const weaker = !strongest || stronger(strongest.strength, gate.strength) !== strongest.strength;
      if (weaker || later) {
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

  async candidate(tx: TxRepositories, triggerId: string): Promise<Candidate | undefined> {
    const thread = await this.holding(tx, triggerId);
    return thread ? this.candidateOf(tx, thread) : undefined;
  }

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

  async withdraw(tx: TxRepositories, trigger: Trigger): Promise<void> {
    const thread = await tx.threads.get(threadKey(trigger.threads[0]!));
    if (!thread?.pending.includes(trigger.id)) return;
    thread.pending = thread.pending.filter((id) => id !== trigger.id);
    await tx.threads.save(thread);
  }

  async routed(tx: TxRepositories, triggerId: string, ticketId: string): Promise<void> {
    const held = await this.holding(tx, triggerId);
    const reason: Reason = { code: "routed", values: { ticket: ticketId } };
    if (held?.evaluating?.triggerIds.length === 1) {
      await this.finish(tx, held, held.evaluating, { kind: "ignore", reason: [reason] });
    } else if (held) {
      await this.reassess(tx, held, { ...reason, triggerId }, [triggerId]);
    }
  }

  async policyChanged(tx: TxRepositories, from: string, to: string): Promise<void> {
    const active = await tx.threads.active();
    for (const thread of active) {
      if (thread.evaluating) {
        await this.reassess(tx, thread, { code: "policyChanged" });
      }
    }
    this.emit("policy.changed", { from, to });
  }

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

  private async holding(tx: TxRepositories, triggerId: string): Promise<Thread | undefined> {
    const trigger = await tx.triggers.get(triggerId);
    const thread = trigger && trigger.threads[0] ? await tx.threads.get(threadKey(trigger.threads[0])) : undefined;
    return thread?.evaluating?.triggerIds.includes(triggerId) ? thread : undefined;
  }

  private async candidateOf(tx: TxRepositories, thread: Thread): Promise<Candidate> {
    const evaluation = thread.evaluating!;
    const triggers: Trigger[] = [];
    for (const id of evaluation.triggerIds) {
      const trig = await tx.triggers.get(id);
      if (trig) triggers.push(trig);
    }
    const { id: evalId, strength, policyVersion } = evaluation;
    return {
      evalId,
      thread,
      triggers,
      strength,
      policyVersion,
      tickets: await this.ticketsOnThread(tx, thread)
    };
  }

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
