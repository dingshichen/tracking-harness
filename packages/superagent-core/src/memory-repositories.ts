import { latestAssignment, liveTicket, type Decision, type Thread, type Ticket, type Trigger, type TriggerDisposition } from "./model.js";
import type { Repositories, TxRepositories } from "./ports.js";

/**
 * 内存版事务仓库（带异常快照回滚），用于纯领域单测，行为与 PostgreSQL 仓库保持一致。
 * @author ding.shichen
 */

/** 深拷贝，避免调用方持有并改写仓库内部对象。 */
function clone<T>(value: T): T {
  return structuredClone(value);
}

/** 进程内仓库。每次读写都克隆；atomic 抛错时恢复全部快照。 */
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
    /** 仍有待评估队列或正在评估的话题。 */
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
    /** 按创建时间从新到旧。 */
    list: async () =>
      Array.from(this.ticketMap.values())
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
        .map(clone),
    /** 尚未结束的工单。 */
    open: async () =>
      Array.from(this.ticketMap.values())
        .filter((t) => liveTicket(t))
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
        .map(clone),
    /** 有未投递输入，或最近派工仍为 pending/running。 */
    active: async () =>
      Array.from(this.ticketMap.values())
        .filter((t) => {
          const latest = latestAssignment(t);
          return t.undelivered.length > 0 || latest?.state === "pending" || latest?.state === "running";
        })
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
        .map(clone),
    /** 已结束（且非人工停止）但仍有未投递输入的待唤醒工单 ID。 */
    wakeableIds: async () =>
      Array.from(this.ticketMap.values())
        .filter((t) => !liveTicket(t) && t.ended?.by !== "human" && t.undelivered.length > 0)
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
        .map((t) => t.id)
  };

  readonly decisions: TxRepositories["decisions"] = {
    get: async (id) => {
      const v = this.decisionMap.get(id);
      return v ? clone(v) : undefined;
    },
    save: async (decision) => {
      this.decisionMap.set(decision.id, clone(decision));
    },
    /** 某话题上的裁决，按时间从新到旧。 */
    byThread: async (threadKey) =>
      Array.from(this.decisionMap.values())
        .filter((d) => d.threadKey === threadKey)
        .sort((a, b) => b.at.localeCompare(a.at))
        .map(clone)
  };

  /** 在快照保护下执行 work。任意异常都会回滚五个集合后重新抛出。 */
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
