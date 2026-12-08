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

/** 引擎构造依赖。策略以函数注入，便于运行中切换版本而不重建引擎。 */
export interface EngineOptions {
  /** 带事务边界的领域仓库。 */
  repo: Repositories;
  /** 读取当前策略快照。 */
  policy: () => Policy;
  /** 信源监听范围。 */
  scope: SourceScope;
  /** 评估器：把候选交给 Router。 */
  assessor: Assessor;
  /** 执行器：启动、投递和停止 Worker。 */
  executor: Executor;
  /** 发件箱：在事务内登记对外消息。 */
  outbox: Outbox;
  /** 接单前改写工单草稿，例如注入执行目录与短名。 */
  prepareTicket?: (ticket: Ticket, outcome: Extract<AssessmentOutcome, { kind: "accept" }>) => Ticket;
  /** 可注入的当前时间，供测试固定时钟。 */
  now?: () => string;
  /** 领域事件监听；缺省时不发出。 */
  emit?: (event: DomainEvent) => void;
}

/**
 * 领域子模块基类。
 * 子类通过这些受保护方法读写聚合，把跟进归属、入队与话题懒创建等不变量收口在一处。
 */
export abstract class EnginePart {
  constructor(protected readonly options: EngineOptions) {}

  /** 当前时刻的 ISO 时间。未注入时钟时使用系统时间。 */
  protected now(): string {
    return this.options.now?.() ?? new Date().toISOString();
  }

  /** 读取当前策略快照。 */
  protected policy(): Policy {
    return this.options.policy();
  }

  /** 解析仍应直接处理该 Trigger 的工单；空数组表示应交回评估。 */
  protected async owners(tx: TxRepositories, trigger: Trigger): Promise<string[]> {
    return followupOwners(trigger, tx);
  }

  /** 消息已直通 Worker 时拒绝 Router 代决。调用方对 stop 不应使用本方法。 */
  protected async leftToWorkers(tx: TxRepositories, trigger: Trigger): Promise<void> {
    const list = await this.owners(tx, trigger);
    if (list.length > 0) {
      throw new UserError("workerDecides", { tickets: list.join(", ") });
    }
  }

  /**
   * 记录 Worker 把 Trigger 交回。
   * 仅当该工单原本拥有跟进归属、且交回后不再有任何归属工单时，重新入评估队列。
   * @returns 是否已重新入队
   */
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

  /** 标记工单已认领该 Trigger（确认或回答），避免结束时被当成未处理跟进。 */
  protected async takeUp(tx: TxRepositories, ticketId: string, triggerId: string): Promise<void> {
    const disposition = await tx.triggers.disposition(triggerId);
    if (disposition && !disposition.acked?.includes(ticketId)) {
      await tx.triggers.saveDisposition(triggerId, {
        ...disposition,
        acked: [...(disposition.acked ?? []), ticketId]
      });
    }
  }

  /**
   * 将 Trigger 放入主话题的 pending 队列。
   * 已在 pending 或当前评估批次中时不重复入队。
   * @returns 是否新入队
   */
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

  /** 发出领域事件；未配置监听器时为空操作。 */
  protected emit<K extends keyof DomainEvents>(type: K, data: DomainEvents[K]): void {
    this.options.emit?.({ type, at: this.now(), data } as DomainEvent);
  }

  /** 读取工单，不存在时抛出 unknownTicket。 */
  protected async require(tx: TxRepositories, ticketId: string): Promise<Ticket> {
    const ticket = await tx.tickets.get(ticketId);
    if (!ticket) throw new UserError("unknownTicket");
    return ticket;
  }

  /** 按引用获取话题；不存在则创建空话题，不立即落库。 */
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

  /** 按订阅顺序展开话题上仍能读到的工单。 */
  protected async ticketsOnThread(tx: TxRepositories, thread: Thread): Promise<Ticket[]> {
    const out: Ticket[] = [];
    for (const id of thread.subscriptions) {
      const ticket = await tx.tickets.get(id);
      if (ticket) out.push(ticket);
    }
    return out;
  }

  /** 读取工单的起源 Trigger。 */
  protected async source(tx: TxRepositories, ticket: Ticket): Promise<Trigger | undefined> {
    return tx.triggers.get(ticket.origin.triggerId);
  }

  /**
   * 判断 Trigger 是否触达工单。
   * context 为 false 时，只读上下文订阅不算触达。
   */
  protected async reaches(
    tx: TxRepositories,
    ticket: Ticket,
    trigger: Trigger,
    context = true
  ): Promise<boolean> {
    return reached(ticket, trigger, (k) => tx.threads.get(k), context);
  }
}
