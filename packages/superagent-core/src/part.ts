import { UserError } from "./errors.js";
import { followupOwners, reached, threadKey, type Thread, type ThreadRef, type Ticket, type Trigger } from "./model.js";
import type {
  Assessor,
  AssessmentOutcome,
  DomainEvent,
  DomainEvents,
  Executor,
  Outbox,
  Policy,
  Repositories,
  SourceScope,
  TxRepositories
} from "./ports.js";

/**
 * 领域引擎共享配置与子模块基类。
 * @author ding.shichen
 */
export interface EngineOptions {
  repo: Repositories;
  policy: () => Policy;
  scope: SourceScope;
  assessor: Assessor;
  executor: Executor;
  outbox: Outbox;
  prepareTicket?: (ticket: Ticket, outcome: Extract<AssessmentOutcome, { kind: "accept" }>) => Ticket;
  now?: () => string;
  emit?: (event: DomainEvent) => void;
}

export abstract class EnginePart {
  constructor(protected readonly options: EngineOptions) {}

  protected now(): string {
    return this.options.now?.() ?? new Date().toISOString();
  }

  protected policy(): Policy {
    return this.options.policy();
  }

  protected async owners(tx: TxRepositories, trigger: Trigger): Promise<string[]> {
    return followupOwners(trigger, tx);
  }

  protected async leftToWorkers(tx: TxRepositories, trigger: Trigger): Promise<void> {
    const list = await this.owners(tx, trigger);
    if (list.length > 0) {
      throw new UserError("workerDecides", { tickets: list.join(", ") });
    }
  }

  protected async handBack(
    tx: TxRepositories,
    ticketId: string,
    trigger: Trigger,
    reason: string
  ): Promise<boolean> {
    const decided = (await this.owners(tx, trigger)).includes(ticketId);
    const disposition = (await tx.triggers.disposition(trigger.id)) ?? { fanout: [], at: this.now() };
    const handbacks = [...(disposition.handbacks ?? []), { ticketId, reason, at: this.now() }];
    await tx.triggers.saveDisposition(trigger.id, { ...disposition, handbacks });
    if (!decided) return false;
    const remaining = await this.owners(tx, trigger);
    if (remaining.length > 0) return false;
    return this.queueForEval(tx, trigger);
  }

  protected async takeUp(tx: TxRepositories, ticketId: string, triggerId: string): Promise<void> {
    const disposition = await tx.triggers.disposition(triggerId);
    if (disposition && !disposition.acked?.includes(ticketId)) {
      await tx.triggers.saveDisposition(triggerId, {
        ...disposition,
        acked: [...(disposition.acked ?? []), ticketId]
      });
    }
  }

  protected async queueForEval(tx: TxRepositories, trigger: Trigger): Promise<boolean> {
    const primaryRef = trigger.threads[0];
    if (!primaryRef) return false;
    const primary = await this.thread(tx, primaryRef);
    if (primary.pending.includes(trigger.id) || primary.evaluating?.triggerIds.includes(trigger.id)) {
      return false;
    }
    primary.pending.push(trigger.id);
    await tx.threads.save(primary);
    return true;
  }

  protected emit<K extends keyof DomainEvents>(type: K, data: DomainEvents[K]): void {
    this.options.emit?.({ type, at: this.now(), data } as DomainEvent);
  }

  protected async require(tx: TxRepositories, ticketId: string): Promise<Ticket> {
    const ticket = await tx.tickets.get(ticketId);
    if (!ticket) throw new UserError("unknownTicket");
    return ticket;
  }

  protected async thread(tx: TxRepositories, ref: ThreadRef): Promise<Thread> {
    const k = threadKey(ref);
    const existing = await tx.threads.get(k);
    if (existing) return existing;
    return {
      key: k,
      ref: { source: ref.source, id: ref.id },
      createdAt: this.now(),
      subscriptions: [],
      correlated: [],
      pending: [],
      meta: {}
    };
  }

  protected async ticketsOnThread(tx: TxRepositories, thread: Thread): Promise<Ticket[]> {
    const out: Ticket[] = [];
    for (const id of thread.subscriptions) {
      const ticket = await tx.tickets.get(id);
      if (ticket) out.push(ticket);
    }
    return out;
  }

  protected async source(tx: TxRepositories, ticket: Ticket): Promise<Trigger | undefined> {
    return tx.triggers.get(ticket.origin.triggerId);
  }

  protected async reaches(
    tx: TxRepositories,
    ticket: Ticket,
    trigger: Trigger,
    context = true
  ): Promise<boolean> {
    return reached(ticket, trigger, (k) => tx.threads.get(k), context);
  }
}
