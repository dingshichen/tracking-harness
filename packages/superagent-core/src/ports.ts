import type {
  Assignment,
  ChannelRef,
  Decision,
  DecisionKind,
  Mandate,
  MandateBasis,
  Strength,
  Thread,
  Ticket,
  TicketEndBy,
  TicketOutcome,
  Trigger,
  TriggerDisposition
} from "./model.js";
import type { Reason } from "./reasons.js";

/**
 * 领域核心对外端口：策略、信源范围、评估器、执行器、发件箱与异步事务仓库。
 * 所有副作用端口均接收当前事务句柄 tx，实现“先存后做”的事务型 Outbox 语义。
 * @author ding.shichen
 */

export type GateResult =
  | { admissible: false; reason: string }
  | { admissible: true; strength: Strength; basis: MandateBasis };

export type ScopeResult =
  | { listened: true; observed: boolean; row?: string }
  | { listened: false; reason: string };

export interface SourceScope {
  scope(input: Pick<Trigger, "source" | "meta" | "conversation">): ScopeResult;
}

export interface Policy {
  version: string;
  paused: boolean;
  evalTimeoutMs: number;
  gate(trigger: Trigger, thread: Thread, tickets: readonly Ticket[]): GateResult;
  revalidate(mandate: Mandate): boolean;
  admitsInferred(rules: readonly string[]): boolean;
}

export interface Candidate {
  evalId: string;
  thread: Thread;
  triggers: Trigger[];
  strength: Strength;
  policyVersion: string;
  tickets: Ticket[];
}

export type AssessmentOutcome =
  | { kind: "ignore" | "unavailable"; reason: string | Reason; audit?: Record<string, unknown> }
  | {
      kind: "accept";
      title: string;
      scope: string;
      reason: string | Reason;
      acknowledgement?: string;
      rules?: string[];
      audit?: Record<string, unknown>;
      name?: string;
      note?: string;
    }
  | {
      /** Router 基于已有上下文直接答复简单问题（不创建 Worker）。 */
      kind: "answer";
      text: string;
      reason?: string | Reason;
      audit?: Record<string, unknown>;
    }
  | { kind: "stop"; ticketId: string; reason: string | Reason; audit?: Record<string, unknown> };

export type ReplyStatus = "pending" | "sent" | "dropped";

export interface OutboundMessage {
  id: string;
  channel: ChannelRef;
  text: string;
  kind: "acknowledgement" | "reply" | "attention" | "notice";
  ticketId?: string;
  attentionId?: string;
  question?: string;
}

export interface TxRepositories {
  triggers: {
    get(id: string): Promise<Trigger | undefined>;
    save(trigger: Trigger): Promise<void>;
    disposition(id: string): Promise<TriggerDisposition | undefined>;
    saveDisposition(id: string, disposition: TriggerDisposition): Promise<void>;
  };
  threads: {
    get(key: string): Promise<Thread | undefined>;
    save(thread: Thread): Promise<void>;
    list(): Promise<Thread[]>;
    active(): Promise<Thread[]>;
  };
  tickets: {
    get(id: string): Promise<Ticket | undefined>;
    save(ticket: Ticket): Promise<void>;
    list(): Promise<Ticket[]>;
    open(): Promise<Ticket[]>;
    active(): Promise<Ticket[]>;
  };
  decisions: {
    get(id: string): Promise<Decision | undefined>;
    save(decision: Decision): Promise<void>;
    byThread(threadKey: string): Promise<Decision[]>;
  };
}

export interface Repositories extends TxRepositories {
  atomic<T>(work: (tx: TxRepositories) => Promise<T>): Promise<T>;
}

export interface Assessor {
  request(tx: TxRepositories, candidate: Candidate): Promise<void> | void;
  release?(tx: TxRepositories, evalId: string): Promise<void> | void;
}

export interface Executor {
  start(tx: TxRepositories, ticket: Ticket, assignment: Assignment): Promise<void> | void;
  deliver(tx: TxRepositories, ticket: Ticket, assignment: Assignment): Promise<void> | void;
  stop(tx: TxRepositories, ticket: Ticket, assignment: Assignment, reason: string): Promise<void> | void;
}

export interface Outbox {
  send(tx: TxRepositories, message: OutboundMessage): Promise<void> | void;
  status(tx: TxRepositories, id: string): Promise<ReplyStatus | undefined> | ReplyStatus | undefined;
  withdraw(tx: TxRepositories, id: string): Promise<void> | void;
}

export interface DomainEvents {
  "trigger.received": { triggerId: string; threads: string[] };
  "trigger.followup": { triggerId: string };
  "trigger.requeued": { triggerId: string };
  "eval.started": { evalId: string; threadKey: string; triggerIds: string[]; strength: Strength };
  "decision.recorded": { decisionId: string; kind: DecisionKind; threadKey: string };
  "ticket.created": { ticketId: string; decisionId: string; strength: Strength };
  "ticket.resumed": { ticketId: string; triggerId: string };
  "ticket.ended": { ticketId: string; by: TicketEndBy; outcome: TicketOutcome; reason?: string };
  "assignment.started": { ticketId: string; assignmentId: string };
  "assignment.ended": { ticketId: string; assignmentId: string; reason: string };
  "thread.subscribed": { threadKey: string; ticketId: string };
  "thread.unsubscribed": { threadKey: string; ticketId: string; by: "person" | "executor"; reason?: string };
  "policy.changed": { from: string; to: string };
}

export type DomainEvent = {
  [K in keyof DomainEvents]: { type: K; at: string; data: DomainEvents[K] };
}[keyof DomainEvents];
