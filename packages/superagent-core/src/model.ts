import type { Reason } from "./reasons.js";

/**
 * Super-agent 核心领域模型：Trigger、Thread、Evaluation、Decision、Mandate、Ticket、Assignment、Subscription。
 * 完全参照《Super-agent 设计探索》与 dsh-superagent-prototype 领域不变量。
 * @author ding.shichen
 */

export interface ActorRef {
  source: string;
  id: string;
  name?: string;
}

export interface ThreadRef {
  source: string;
  id: string;
}

export interface ChannelRef {
  source: string;
  thread: string;
  address: Record<string, string>;
}

export interface ConversationRef {
  id: string;
  kind: "bot_dm" | "group" | "routine";
  label: string;
}

export interface TriggerAttachment {
  id: string;
  name: string;
  mimeType?: string;
  sizeBytes?: number;
  url?: string;
  path?: string;
}

export const threadKey = (ref: ThreadRef): string => `${ref.source}:${ref.id}`;

export function isoTime(value: string): string {
  const time = Date.parse(value);
  return Number.isFinite(time) ? new Date(time).toISOString() : value;
}

export interface Trigger {
  id: string;
  source: string;
  /** 该事件归属的所有话题；threads[0] 为主话题，评估在其上进行。 */
  threads: ThreadRef[];
  actor: ActorRef;
  /** 信源声明：由真实人类发出（非 Bot、系统或例行任务）。 */
  human: boolean;
  /** 信源声明：发送者是否直接指向该 Bot（群 @ 或私聊直发）。 */
  addressed?: "mention" | "direct";
  at: string;
  text: string;
  channel?: ChannelRef;
  url?: string;
  /** 会话可见性标签，供全局 Router 遵守跨会话隐私边界与卡片展示。 */
  conversation: ConversationRef;
  attachments?: TriggerAttachment[];
  /** 信源私有元数据（如 replyToMessageId、rootMessageId 等），核心不解释。 */
  meta: Record<string, unknown>;
}

export interface TriggerDisposition {
  filtered?: Reason;
  evalId?: string;
  decisionId?: string;
  /** 经订阅扇出或 attach 触达的任务工单列表。 */
  fanout: string[];
  /** fanout 中仅通过“只读上下文订阅”触达的工单列表。 */
  context?: string[];
  /** 人工或 Router 主动重新排入评估队列。 */
  requeued?: true;
  /** Worker 将超出范围的消息交回 Router 的记录。 */
  handbacks?: { ticketId: string; reason: string; at: string }[];
  /** 已通过 sa_ack 或回答认领该消息的工单列表。 */
  acked?: string[];
  at: string;
}

export type Strength = "explicit" | "inferred";
export type AcceptMode = "off" | "observe" | "auto";

export type MandateBasis = {
  source?: string;
  row?: string;
  sender?: string;
  rules?: string[];
} & (
  | { via: "addressed"; addressed: "mention" | "direct" }
  | { via: "followup"; authority?: string }
  | { via: "routine"; routineId: string }
  | { via: "admission"; addressed?: "mention" | "direct"; observation?: { mode: AcceptMode } }
);

/** 接单后产生的不可变授权；扩展范围必须创建新工单。 */
export interface Mandate {
  strength: Strength;
  policyVersion: string;
  basis: MandateBasis;
  actor: ActorRef;
  scope: string;
}

export interface Evaluation {
  id: string;
  threadKey: string;
  triggerIds: string[];
  primary?: string;
  strength: Strength;
  actor: ActorRef;
  basis: MandateBasis;
  policyVersion: string;
  startedAt: string;
  /** 候选卡真正送达 Router 会话的时刻；未送达前不计时过期。 */
  delivered?: string;
  deadline: string;
  pausedAt?: string;
}

export interface Thread {
  key: string;
  ref: ThreadRef;
  createdAt: string;
  lastAt?: string;
  /** 订阅此话题的工单 ID 列表（多对多）。 */
  subscriptions: string[];
  /** 仅作为只读上下文订阅的工单 ID 列表。 */
  context?: string[];
  /** 曾共享同一 Trigger 的关联话题键（仅补充上下文，不用于路由）。 */
  correlated: string[];
  /** 等待下一轮评估的 Trigger ID 队列（防抖批处理缓冲）。 */
  pending: string[];
  evaluating?: Evaluation;
  expired?: number;
  meta: Record<string, unknown>;
}

export type DecisionKind = "ignore" | "accept" | "answer" | "stop" | "unavailable";

export interface Decision {
  id: string;
  evalId: string;
  threadKey: string;
  triggerIds: string[];
  policyVersion: string;
  at: string;
  kind: DecisionKind;
  reason: Reason[];
  strength: Strength;
  ticketId?: string;
  mandate?: Mandate;
  audit?: Record<string, unknown>;
  dismissed?: true;
}

export type AssignmentState = "pending" | "running" | "ended";
export type ReportState = "progress" | "waiting" | "ready" | "blocked" | "failed" | "dropped";

export interface Assignment {
  id: string;
  state: AssignmentState;
  createdAt: string;
  startedAt?: string;
  endedAt?: string;
  endedReason?: string;
  report?: { state: ReportState; summary: string; at: string };
  deliveredAt?: string;
  idleAt?: string;
}

export type TicketInput =
  | {
      id: string;
      kind: "trigger";
      triggerId: string;
      at: string;
      note?: string;
      human?: true;
      context?: true;
      /** null 表示已投递但尚未被模型消费入上下文；非空 ISO 表示已被模型消费。 */
      readAt?: string | null;
      deliveredTo?: string;
      deliveredAt?: string;
    }
  | { id: string; kind: "policy-changed"; from: string; to: string; at: string; effect?: PolicyEffect }
  | { id: string; kind: "resumed"; triggerId: string; at: string }
  | { id: string; kind: "text"; text: string; at: string }
  | { id: string; kind: "note"; text: string; at: string };

export interface PolicyEffect {
  rules?: { id: string; name: string; change: "changed" | "disabled"; instruction?: string }[];
  proactive?: false;
  requesterAllowed?: false;
  requester?: ActorRef;
}

export type TicketEndBy = "executor" | "human";
export type TicketOutcome = "completed" | "merged" | "closed" | "dropped" | "stopped";

export interface Attention {
  id: string;
  question: string;
  triggerId?: string;
}

export interface Follow {
  thread: string;
  own: boolean;
  closed?: { at: string; outcome: "merged" | "closed" };
}

export interface Execution {
  name: string;
  directory: string;
  assignment: string;
}

export interface Ticket {
  id: string;
  title: string;
  decisionId: string;
  mandate: Mandate;
  channels: ChannelRef[];
  ended?: { at: string; by: TicketEndBy; outcome: TicketOutcome; reason?: string };
  attention?: Attention;
  assignments: Assignment[];
  inputs: TicketInput[];
  undelivered: string[];
  follows?: Follow[];
  answers?: string[];
  createdAt: string;
  updatedAt: string;
  origin: { triggerId: string; triggerIds: string[] };
  execution?: Execution;
  delivery?: { error: string; at: string };
}

export interface FollowupLookup {
  tickets: { get(id: string): Promise<Ticket | undefined> };
  threads: { get(key: string): Promise<Thread | undefined> };
  triggers: { disposition(id: string): Promise<TriggerDisposition | undefined> };
}

export const liveTicket = (ticket: Pick<Ticket, "ended">): boolean => !ticket.ended;
export const ticketOutcome = (ticket: Pick<Ticket, "ended">): TicketOutcome | undefined => ticket.ended?.outcome;
export const runningAssignment = (ticket: Ticket): Assignment | undefined =>
  ticket.assignments.find((assignment) => assignment.state === "running");
export const latestAssignment = (ticket: Ticket): Assignment | undefined => ticket.assignments.at(-1);
export const latestReport = (ticket: Pick<Ticket, "assignments">): Assignment["report"] => {
  for (let i = ticket.assignments.length - 1; i >= 0; i -= 1) {
    const r = ticket.assignments[i]?.report;
    if (r) return r;
  }
  return undefined;
};

export function readUntil(ticket: Pick<Ticket, "assignments">, progress = true): string {
  let reportAt = "";
  for (let i = ticket.assignments.length - 1; i >= 0; i -= 1) {
    const r = ticket.assignments[i]?.report;
    if (r && (progress || r.state !== "progress")) {
      reportAt = r.at;
      break;
    }
  }
  let max = reportAt;
  for (const a of ticket.assignments) {
    if (a.idleAt && a.idleAt > max) max = a.idleAt;
  }
  return max;
}

export function waitsForPerson(ticket: Ticket): boolean {
  const report = latestAssignment(ticket)?.report;
  if (report?.state !== "blocked" && report?.state !== "failed") return false;
  return !ticket.inputs.some(
    (input) => input.kind === "trigger" && input.human && !input.context && input.at > report.at
  );
}

export const settled = (decision: Pick<Decision, "kind" | "reason">): boolean =>
  !["stop", "unavailable"].includes(decision.kind) &&
  !decision.reason.some((reason) => ["stopNotExplicit", "stopUnknown", "routed"].includes(reason.code));

export async function followupOwners(
  trigger: Pick<Trigger, "id" | "human" | "threads">,
  records: FollowupLookup
): Promise<string[]> {
  if (!trigger.human) return [];
  const disposition = await records.triggers.disposition(trigger.id);
  if (!disposition || disposition.requeued) return [];
  const returned = new Set(disposition.handbacks?.map((item) => item.ticketId));
  const reachedIds = disposition.fanout.filter(
    (id) => !returned.has(id) && !disposition.context?.includes(id)
  );
  if (!reachedIds.length) return [];
  const primaryThread = trigger.threads[0] ? await records.threads.get(threadKey(trigger.threads[0])) : undefined;
  if (primaryThread?.evaluating?.triggerIds.includes(trigger.id)) return [];

  const owners: string[] = [];
  for (const id of reachedIds) {
    const ticket = await records.tickets.get(id);
    if (!ticket) continue;
    const canWake =
      ticket.ended?.by !== "human" &&
      ticket.inputs.some(
        (input) =>
          input.kind === "trigger" && input.triggerId === trigger.id && ticket.undelivered.includes(input.id)
      );
    if (liveTicket(ticket) || canWake) {
      owners.push(id);
    }
  }
  return owners;
}

export async function reached(
  ticket: Ticket,
  trigger: Trigger,
  getThread: (key: string) => Promise<Thread | undefined>,
  context = true
): Promise<boolean> {
  if (ticket.origin.triggerId === trigger.id) return true;
  const hasInput = ticket.inputs.some((item) => item.kind === "trigger" && item.triggerId === trigger.id);
  const threads: (Thread | undefined)[] = [];
  for (const ref of trigger.threads) {
    const current = await getThread(threadKey(ref));
    threads.push(current);
    if (current?.subscriptions.includes(ticket.id) && (context || !current.context?.includes(ticket.id))) {
      return true;
    }
  }
  if (!hasInput) return false;
  if (context) return true;
  return !threads.every((current) => current?.context?.includes(ticket.id));
}
