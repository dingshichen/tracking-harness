import { key } from "./ids.js";
import { isoTime, liveTicket, threadKey, type Ticket, type Trigger } from "./model.js";
import { EnginePart, type EngineOptions } from "./part.js";
import type { TxRepositories } from "./ports.js";
import type { Tickets } from "./tickets.js";

/**
 * 事件摄入、话题关联、订阅直通扇出（Fast Path）与待评估入队（Slow Path）。
 * @author ding.shichen
 */
export type ReceiveResult = "stored" | "duplicate" | "filtered";

export class Intake extends EnginePart {
  constructor(
    options: EngineOptions,
    private readonly tickets: Tickets
  ) {
    super(options);
  }

  async receive(tx: TxRepositories, received: Trigger): Promise<ReceiveResult> {
    const trigger: Trigger = { ...received, at: isoTime(received.at) };
    if (!trigger.threads.length) {
      throw new Error("A trigger must belong to at least one thread");
    }
    if (await tx.triggers.get(trigger.id)) return "duplicate";

    const at = this.now();
    const filter = this.options.scope.scope(trigger);
    if (!filter.listened) {
      await tx.triggers.save(trigger);
      await tx.triggers.saveDisposition(trigger.id, {
        filtered: { code: filter.reason },
        fanout: [],
        at
      });
      return "filtered";
    }

    await tx.triggers.save(trigger);
    const keys = trigger.threads.map(threadKey);
    const reachedMap = new Map<string, { ticket: Ticket; context: boolean }>();

    for (const ref of trigger.threads) {
      const thread = await this.thread(tx, ref);
      if (!thread.lastAt || trigger.at > thread.lastAt) thread.lastAt = trigger.at;
      thread.correlated = [
        ...new Set([...thread.correlated, ...keys.filter((other) => other !== thread.key)])
      ];

      for (const ticketId of thread.subscriptions) {
        const ticket = await tx.tickets.get(ticketId);
        const followed = Boolean(thread.context?.includes(ticketId));
        const resumes = trigger.human && ticket?.ended?.by !== "human" && !followed;
        if (!ticket || (!liveTicket(ticket) && !resumes)) continue;
        reachedMap.set(ticketId, {
          ticket,
          context: followed && (reachedMap.get(ticketId)?.context ?? true)
        });
      }
      await tx.threads.save(thread);
    }

    for (const [ticketId, { ticket, context: followed }] of reachedMap) {
      await this.tickets.addInput(tx, ticket, {
        id: key("input", ticketId, "trigger", trigger.id),
        kind: "trigger",
        triggerId: trigger.id,
        at,
        ...(trigger.human ? { human: true as const } : {}),
        ...(followed ? { context: true as const } : {})
      });
    }

    const fanout = [...reachedMap.keys()];
    const context = fanout.filter((id) => reachedMap.get(id)!.context);
    await tx.triggers.saveDisposition(trigger.id, {
      fanout,
      ...(context.length ? { context } : {}),
      at
    });

    if ((await this.owners(tx, trigger)).length === 0) {
      await this.queueForEval(tx, trigger);
    }

    for (const ticketId of fanout) {
      await this.tickets.wake(tx, ticketId);
    }

    this.emit("trigger.received", { triggerId: trigger.id, threads: keys });
    return "stored";
  }
}
