import { latestAssignment, liveTicket, type Decision, type Thread, type Ticket, type Trigger, type TriggerDisposition } from "./model.js";
import type { Repositories, TxRepositories } from "./ports.js";

/**
 * 内存版事务仓库（带异常快照回滚），用于纯领域单测，行为与 PostgreSQL 仓库保持一致。
 * @author ding.shichen
 */
function clone<T>(value: T): T {
  return structuredClone(value);
}

export class MemoryRepositories implements Repositories {
  private triggerMap = new Map<string, Trigger>();
  private dispositionMap = new Map<string, TriggerDisposition>();
  private threadMap = new Map<string, Thread>();
  private ticketMap = new Map<string, Ticket>();
  private decisionMap = new Map<string, Decision>();

  readonly triggers: TxRepositories["triggers"] = {
    get: async (id) => {
      const v = this.triggerMap.get(id);
      return v ? clone(v) : undefined;
    },
    save: async (trigger) => {
      this.triggerMap.set(trigger.id, clone(trigger));
    },
    disposition: async (id) => {
      const v = this.dispositionMap.get(id);
      return v ? clone(v) : undefined;
    },
    saveDisposition: async (id, disposition) => {
      this.dispositionMap.set(id, clone(disposition));
    }
  };

  readonly threads: TxRepositories["threads"] = {
    get: async (k) => {
      const v = this.threadMap.get(k);
      return v ? clone(v) : undefined;
    },
    save: async (thread) => {
      this.threadMap.set(thread.key, clone(thread));
    },
    list: async () => Array.from(this.threadMap.values()).map(clone),
    active: async () =>
      Array.from(this.threadMap.values())
        .filter((t) => t.pending.length > 0 || Boolean(t.evaluating))
        .map(clone)
  };

  readonly tickets: TxRepositories["tickets"] = {
    get: async (id) => {
      const v = this.ticketMap.get(id);
      return v ? clone(v) : undefined;
    },
    save: async (ticket) => {
      this.ticketMap.set(ticket.id, clone(ticket));
    },
    list: async () =>
      Array.from(this.ticketMap.values())
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
        .map(clone),
    open: async () =>
      Array.from(this.ticketMap.values())
        .filter((t) => liveTicket(t))
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
        .map(clone),
    active: async () =>
      Array.from(this.ticketMap.values())
        .filter((t) => {
          const latest = latestAssignment(t);
          return t.undelivered.length > 0 || latest?.state === "pending" || latest?.state === "running";
        })
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
        .map(clone)
  };

  readonly decisions: TxRepositories["decisions"] = {
    get: async (id) => {
      const v = this.decisionMap.get(id);
      return v ? clone(v) : undefined;
    },
    save: async (decision) => {
      this.decisionMap.set(decision.id, clone(decision));
    },
    byThread: async (threadKey) =>
      Array.from(this.decisionMap.values())
        .filter((d) => d.threadKey === threadKey)
        .sort((a, b) => b.at.localeCompare(a.at))
        .map(clone)
  };

  async atomic<T>(work: (tx: TxRepositories) => Promise<T>): Promise<T> {
    const snapTriggers = clone(this.triggerMap);
    const snapDispositions = clone(this.dispositionMap);
    const snapThreads = clone(this.threadMap);
    const snapTickets = clone(this.ticketMap);
    const snapDecisions = clone(this.decisionMap);
    try {
      return await work(this);
    } catch (err) {
      this.triggerMap = snapTriggers;
      this.dispositionMap = snapDispositions;
      this.threadMap = snapThreads;
      this.ticketMap = snapTickets;
      this.decisionMap = snapDecisions;
      throw err;
    }
  }
}
