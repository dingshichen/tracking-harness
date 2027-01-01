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

/** 准入结果：拒绝并给出原因码，或放行并声明授权强度与依据。 */
export type GateResult =
  | { admissible: false; reason: string }
  | { admissible: true; strength: Strength; basis: MandateBasis };

/** 信源监听结果：未监听并给出原因，或已监听并标明是否属于被观察会话。 */
export type ScopeResult =
  | { listened: true; observed: boolean; row?: string }
  | { listened: false; reason: string };

/** 信源范围：判断一条 Trigger 是否在本 Bot 的监听范围内。 */
export interface SourceScope {
  /** 返回监听结论。observed 为 true 表示该会话可被主动观察。 */
  scope(input: Pick<Trigger, "source" | "meta" | "conversation">): ScopeResult;
}

/** 运行时策略。版本变化会使进行中的评估作废并重排。 */
export interface Policy {
  /** 策略版本号。 */
  version: string;
  /** 为 true 时不启动新评估，并把进行中的计时冻结。 */
  paused: boolean;
  /** 候选送达 Router 之后的评估超时（毫秒）。送达前不计时。 */
  evalTimeoutMs: number;
  /** 程序层准入，不调用模型。 */
  gate(trigger: Trigger, thread: Thread, tickets: readonly Ticket[]): GateResult;
  /** 策略变更后，既有授权是否仍允许被唤醒。 */
  revalidate(mandate: Mandate): boolean;
  /** 是否允许以 inferred 强度接单。本期默认关闭。 */
  admitsInferred(rules: readonly string[]): boolean;
}

/** 送往 Assessor（Router）的一轮评估候选。 */
export interface Candidate {
  /** 本轮评估 ID，决策时用于拒绝过期评估。 */
  evalId: string;
  /** 评估所在话题。 */
  thread: Thread;
  /** 本批待裁决的 Trigger，按入队顺序排列。 */
  triggers: Trigger[];
  /** 本批中授权最强、时间最新的主 Trigger ID。 */
  primaryTriggerId?: string;
  /** 本批最强授权强度。 */
  strength: Strength;
  /** 开评时的策略版本。 */
  policyVersion: string;
  /** 该话题上已订阅的工单，供挂接或停止时参考。 */
  tickets: Ticket[];
}

/** Router 可提交的评估结论。 */
export type AssessmentOutcome =
  | {
      /** 忽略本批，或评估器不可用。 */
      kind: "ignore" | "unavailable";
      reason: string | Reason;
      audit?: Record<string, unknown>;
    }
  | {
      /** 创建新工单并启动 Worker。 */
      kind: "accept";
      title: string;
      scope: string;
      reason: string | Reason;
      /** 可选的接单确认，发给起源消息的人类渠道。 */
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
  | {
      /** 明确叫停一个仍在进行的工单。 */
      kind: "stop";
      ticketId: string;
      reason: string | Reason;
      audit?: Record<string, unknown>;
    };

/** 出站消息在 Outbox 中的投递状态。 */
export type ReplyStatus = "pending" | "sent" | "dropped";

/** 待写入 Outbox 的对外消息。 */
export interface OutboundMessage {
  /** 幂等 ID。相同 ID 重复 send 不得产生第二条消息。 */
  id: string;
  /** 回复渠道。 */
  channel: ChannelRef;
  /** 已通过词数上限校验的正文。 */
  text: string;
  /** acknowledgement 确认、reply 答复、attention 待人工决定、notice 通知。 */
  kind: "acknowledgement" | "reply" | "attention" | "notice";
  ticketId?: string;
  /** attention 被替换或撤回时，用它定位待撤回的出站消息。 */
  attentionId?: string;
  /** attention 必须原样转达的问题文本。 */
  question?: string;
}

/** 单事务内可读写的领域仓库。同一 tx 内的写入必须对后续读取可见。 */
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
    /** 仍有 pending 或正在评估的话题。 */
    active(): Promise<Thread[]>;
  };
  tickets: {
    get(id: string): Promise<Ticket | undefined>;
    save(ticket: Ticket): Promise<void>;
    list(): Promise<Ticket[]>;
    /** 尚未结束的工单。 */
    open(): Promise<Ticket[]>;
    /** 有未投递输入，或最近派工仍为 pending/running 的工单。 */
    active(): Promise<Ticket[]>;
    /** 已结束（且非人工停止）但仍有未投递输入、可被周期推进唤醒的工单 ID 列表。 */
    wakeableIds?(): Promise<string[]>;
  };
  decisions: {
    get(id: string): Promise<Decision | undefined>;
    save(decision: Decision): Promise<void>;
    /** 某话题上的裁决，按时间从新到旧。 */
    byThread(threadKey: string): Promise<Decision[]>;
  };
}

/** 带原子事务边界的仓库。work 抛错时必须整体回滚。 */
export interface Repositories extends TxRepositories {
  atomic<T>(work: (tx: TxRepositories) => Promise<T>): Promise<T>;
}

/** 评估器端口。调用发生在状态已落库的同一事务内。 */
export interface Assessor {
  /** 请求 Router 评估该候选。 */
  request(tx: TxRepositories, candidate: Candidate): Promise<void> | void;
  /** 评估结束、超时或被替换时释放 Router 会话。 */
  release?(tx: TxRepositories, evalId: string): Promise<void> | void;
}

/** 执行器端口。调用方已在事务内写好派工与输入，实现只负责副作用。 */
export interface Executor {
  /** 启动一次新派工。 */
  start(tx: TxRepositories, ticket: Ticket, assignment: Assignment): Promise<void> | void;
  /** 向运行中的派工投递未读输入。 */
  deliver(tx: TxRepositories, ticket: Ticket, assignment: Assignment): Promise<void> | void;
  /** 停止派工。reason 为结束原因码或调用方给出的说明。 */
  stop(tx: TxRepositories, ticket: Ticket, assignment: Assignment, reason: string): Promise<void> | void;
}

/** 发件箱端口：幂等发送、查询状态、撤回尚未发出的消息。 */
export interface Outbox {
  send(tx: TxRepositories, message: OutboundMessage): Promise<void> | void;
  /** 未知 ID 返回 undefined。 */
  status(tx: TxRepositories, id: string): Promise<ReplyStatus | undefined> | ReplyStatus | undefined;
  withdraw(tx: TxRepositories, id: string): Promise<void> | void;
}

/** 领域事件负载。键为事件名。 */
export interface DomainEvents {
  /** 新 Trigger 已入库。 */
  "trigger.received": { triggerId: string; threads: string[] };
  /** 人类跟进已直通既有工单，不再进入评估。 */
  "trigger.followup": { triggerId: string };
  /** Trigger 被重新排入评估队列。 */
  "trigger.requeued": { triggerId: string };
  /** 一轮评估开始。 */
  "eval.started": { evalId: string; threadKey: string; triggerIds: string[]; strength: Strength };
  /** 记录了一条裁决。 */
  "decision.recorded": { decisionId: string; kind: DecisionKind; threadKey: string };
  /** 接单创建了工单。 */
  "ticket.created": { ticketId: string; decisionId: string; strength: Strength };
  /** 已结束工单被新的人类消息唤醒。 */
  "ticket.resumed": { ticketId: string; triggerId: string };
  /** 工单结束。 */
  "ticket.ended": { ticketId: string; by: TicketEndBy; outcome: TicketOutcome; reason?: string };
  /** 派工进入 running。 */
  "assignment.started": { ticketId: string; assignmentId: string };
  /** 派工结束。 */
  "assignment.ended": { ticketId: string; assignmentId: string; reason: string };
  /** 工单订阅了话题。 */
  "thread.subscribed": { threadKey: string; ticketId: string };
  /** 工单退订话题。by 区分人工与执行者。 */
  "thread.unsubscribed": { threadKey: string; ticketId: string; by: "person" | "executor"; reason?: string };
  /** 策略版本已切换。 */
  "policy.changed": { from: string; to: string };
}

/** 带发生时间的领域事件。 */
export type DomainEvent = {
  [K in keyof DomainEvents]: { type: K; at: string; data: DomainEvents[K] };
}[keyof DomainEvents];
