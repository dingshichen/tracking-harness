import type { Reason } from "./reasons.js";

/**
 * Super-agent 核心领域模型：Trigger、Thread、Evaluation、Decision、Mandate、Ticket、Assignment、Subscription。
 * 完全参照《Super-agent 设计探索》与 dsh-superagent-prototype 领域不变量。
 * @author ding.shichen
 */

/** 信源中的参与者：来源系统、稳定 ID 与可选展示名。 */
export interface ActorRef {
  /** 来源系统，如 chat、routine。 */
  source: string;
  /** 来源内稳定 ID。 */
  id: string;
  /** 展示名。缺省时界面回退到 id。 */
  name?: string;
}

/** 话题引用。与 source 组成全系统唯一的 Thread 键。 */
export interface ThreadRef {
  /** 来源系统。 */
  source: string;
  /** 来源内的话题 ID。 */
  id: string;
}

/** 对外回复渠道。核心只保存寻址参数，不解释各信源字段。 */
export interface ChannelRef {
  /** 来源系统。 */
  source: string;
  /** 渠道所属话题。 */
  thread: string;
  /** 信源私有寻址参数，如会话或消息 ID。 */
  address: Record<string, string>;
}

/** 会话可见性标签，供 Router 遵守跨会话隐私边界。 */
export interface ConversationRef {
  /** 会话 ID。 */
  id: string;
  /** bot_dm 私聊、group 群聊、routine 例行任务。 */
  kind: "bot_dm" | "group" | "routine";
  /** 展示用标签。 */
  label: string;
}

/** Trigger 携带的附件元数据。核心只保存引用，不解析内容。 */
export interface TriggerAttachment {
  id: string;
  name: string;
  mimeType?: string;
  sizeBytes?: number;
  url?: string;
  /** 已落到执行环境中的本地路径。 */
  path?: string;
}

/** 话题的稳定键，格式为 `source:id`。 */
export const threadKey = (ref: ThreadRef): string => `${ref.source}:${ref.id}`;

/** 把时间字符串规范为 ISO 8601；无法解析时原样返回。 */
export function isoTime(value: string): string {
  const time = Date.parse(value);
  return Number.isFinite(time) ? new Date(time).toISOString() : value;
}

/**
 * 信源声明：发送者指向该 Bot 的触达方式：
 * - direct：私聊直发或例行任务直达；
 * - mention：群聊显式 @该Bot 或直接回复该 Bot 消息；
 * - all：群聊显式 @所有人；
 * - open：群聊无定向开放消息（未 @ 任何指定成员且未回复/引用特定消息）。
 * @author ding.shichen
 */
export type TriggerAddressing = "direct" | "mention" | "all" | "open";

/** 进入引擎的一条外部事件。核心不解释 meta，只消费声明好的字段。 */
export interface Trigger {
  id: string;
  source: string;
  /** 该事件归属的所有话题；threads[0] 为主话题，评估在其上进行。 */
  threads: ThreadRef[];
  actor: ActorRef;
  /** 信源声明：由真实人类发出（非 Bot、系统或例行任务）。 */
  human: boolean;
  /** 信源声明：发送者指向该 Bot 的触达方式（私聊直发、群显式点名、@所有人 或群内开放消息）。 */
  addressed?: TriggerAddressing;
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

/** Trigger 被摄入后的处置记录：过滤、扇出、交回与认领。 */
export interface TriggerDisposition {
  /** 因不在监听范围而被过滤的原因。 */
  filtered?: Reason;
  /** 最近一次评估 ID。 */
  evalId?: string;
  /** 已落库的裁决 ID。 */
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

/** 授权强度：explicit 为明确请求，inferred 为推断请求。 */
export type Strength = "explicit" | "inferred";
/** 观察模式下的接单方式：关闭、仅观察，或自动接单。 */
export type AcceptMode = "off" | "observe" | "auto";

/**
 * 授权依据。via 说明这条 Mandate 从哪条路径获得：
 * addressed 点名、followup 话题跟进、routine 例行任务、admission 策略准入。
 */
export type MandateBasis = {
  source?: string;
  row?: string;
  /** 授权来源会话 ID（用于 revalidate 校验 canUseBot）。 */
  conversationId?: string;
  sender?: string;
  rules?: string[];
} & (
  | { via: "addressed"; addressed: TriggerAddressing }
  | { via: "followup"; authority?: string }
  | { via: "routine"; routineId: string }
  | { via: "admission"; addressed?: TriggerAddressing; observation?: { mode: AcceptMode } }
);

/** 接单后产生的不可变授权；扩展范围必须创建新工单。 */
export interface Mandate {
  strength: Strength;
  /** 产生该授权时的策略版本。 */
  policyVersion: string;
  basis: MandateBasis;
  /** 提出请求的参与者。 */
  actor: ActorRef;
  /** 授权范围说明，Worker 不得自行扩大。 */
  scope: string;
}

/** 一次 Thread 级评估的运行态。同一话题同时最多挂一个。 */
export interface Evaluation {
  id: string;
  threadKey: string;
  /** 本批一起评估的 Trigger。 */
  triggerIds: string[];
  /** 本批中授权最强、时间最新的主 Trigger。 */
  primary?: string;
  strength: Strength;
  actor: ActorRef;
  basis: MandateBasis;
  policyVersion: string;
  startedAt: string;
  /** 候选卡真正送达 Router 会话的时刻；未送达前不计时过期。 */
  delivered?: string;
  /** 送达后的超时时刻。暂停期间顺延。 */
  deadline: string;
  /** 策略暂停开始的时刻；恢复时用它顺延 deadline。 */
  pausedAt?: string;
}

/** 话题聚合：订阅、关联话题、待评估队列与当前评估。 */
export interface Thread {
  key: string;
  ref: ThreadRef;
  createdAt: string;
  /** 该话题上最近一条 Trigger 的时间。 */
  lastAt?: string;
  /** 订阅此话题的工单 ID 列表（多对多）。 */
  subscriptions: string[];
  /** 仅作为只读上下文订阅的工单 ID 列表。 */
  context?: string[];
  /** 曾共享同一 Trigger 的关联话题键（仅补充上下文，不用于路由）。 */
  correlated: string[];
  /** 等待下一轮评估的 Trigger ID 队列（防抖批处理缓冲）。 */
  pending: string[];
  /** 当前进行中的评估。缺省表示空闲。 */
  evaluating?: Evaluation;
  /** 本轮评估已超时并重排的次数。 */
  expired?: number;
  meta: Record<string, unknown>;
}

/** 裁决类型：忽略、接单、直接回答、停止或评估不可用。 */
export type DecisionKind = "ignore" | "accept" | "answer" | "stop" | "unavailable";

/** Router 对一批 Trigger 做出的不可变裁决。 */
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
  /** accept 或 stop 所指向的工单。 */
  ticketId?: string;
  /** 仅 accept 携带，且此后不可变。 */
  mandate?: Mandate;
  audit?: Record<string, unknown>;
  /** 人工忽略一条 unavailable 裁决后置位。 */
  dismissed?: true;
}

/** 派工状态：待启动、执行中、已结束。同一工单同时至多一个 running。 */
export type AssignmentState = "pending" | "running" | "ended";
/** Worker 汇报状态。ready 表示可对外交付，waiting 表示主动空闲。 */
export type ReportState = "progress" | "waiting" | "ready" | "blocked" | "failed" | "dropped";

/** 一次 Worker 派工及其最新汇报。 */
export interface Assignment {
  id: string;
  state: AssignmentState;
  createdAt: string;
  /** 执行器确认开始运行的时刻。 */
  startedAt?: string;
  endedAt?: string;
  /** 结束原因码，如 retried、hostRestarted。 */
  endedReason?: string;
  report?: { state: ReportState; summary: string; at: string };
  /** 最近一次向该派工投递输入的时刻。 */
  deliveredAt?: string;
  /** 最近一轮推理结束的时刻，用作已读水位。 */
  idleAt?: string;
}

/** 工单输入队列元素：外部事件、策略变更、唤醒、纯文本或 Router 备注。 */
export type TicketInput =
  | {
      id: string;
      /** 外部 Trigger。context 为只读上下文，不取得跟进归属。 */
      kind: "trigger";
      triggerId: string;
      at: string;
      note?: string;
      /** 来自人类。只有人类输入能唤醒已结束工单。 */
      human?: true;
      /** 只读上下文，不取得跟进归属。 */
      context?: true;
      /** null 表示已投递但尚未被模型消费入上下文；非空 ISO 表示已被模型消费。 */
      readAt?: string | null;
      /** 接收这次投递的派工 ID。 */
      deliveredTo?: string;
      deliveredAt?: string;
    }
  | {
      id: string;
      /** 策略版本变化，可附带对该工单的具体影响。 */
      kind: "policy-changed";
      from: string;
      to: string;
      at: string;
      effect?: PolicyEffect;
    }
  | {
      id: string;
      /** 已结束工单被新的人类消息唤醒。 */
      kind: "resumed";
      triggerId: string;
      at: string;
    }
  | {
      id: string;
      /** 引擎注入的纯文本，如状态询问或恢复说明。 */
      kind: "text";
      text: string;
      at: string;
    }
  | {
      id: string;
      /** Router 备注。只作参考，不扩大原授权。 */
      kind: "note";
      text: string;
      at: string;
    };

/** 策略变更对单个工单的具体影响，随 policy-changed 输入下发。 */
export interface PolicyEffect {
  /** 发生变化或被停用的规则。 */
  rules?: { id: string; name: string; change: "changed" | "disabled"; instruction?: string }[];
  /** 主动执行被关闭。 */
  proactive?: false;
  /** 原请求者不再被允许使用该 Bot。 */
  requesterAllowed?: false;
  requester?: ActorRef;
}

/** 结束工单的主体：执行者自行收尾，或人工停止。 */
export type TicketEndBy = "executor" | "human";
/** 工单结局。stopped 仅由人工产生，之后不再被唤醒。 */
export type TicketOutcome = "completed" | "merged" | "closed" | "dropped" | "stopped";

/** 浏览器人工接管元数据（扫码登录 / 验证码 / MFA）。 */
export interface AttentionBrowserTakeover {
  leaseId: string;
  reason: "captcha" | "login" | "mfa" | "manual";
  url: string;
  channel?: "vnc" | "cdp_screencast";
  screenshotBase64?: string;
  hasScreenshot?: boolean;
  expiresAt?: string;
}

/** Worker 向人类提出、须原样转达的结构化问题或浏览器人工接管请求。 */
export interface Attention {
  id: string;
  /** 默认 question；browser_takeover 表示需要人工远程接管浏览器完成扫码/验证。 */
  kind?: "question" | "browser_takeover";
  /** 必须与对外 attention 回复中的问题完全一致。 */
  question: string;
  /** 提问所针对的人类消息。 */
  triggerId?: string;
  /** 浏览器接管上下文元数据（kind 为 browser_takeover 时存在）。 */
  takeover?: AttentionBrowserTakeover;
}

/** 工单绑定或关注的外部话题，及其合并/关闭结果。 */
export interface Follow {
  /** 话题键。 */
  thread: string;
  /** 为 true 时计入工单自己的完成条件；否则只作旁路关注。 */
  own: boolean;
  /** 外部话题已合并或关闭。 */
  closed?: { at: string; outcome: "merged" | "closed" };
}

/** Worker 执行现场：短名、工作目录与当前派工说明。 */
export interface Execution {
  /** 工作目录短名。 */
  name: string;
  directory: string;
  /** 交给 Worker 的任务说明；缺省时回退到 mandate.scope。 */
  assignment: string;
}

/** 任务工单：授权、渠道、输入队列与派工历史的聚合根。 */
export interface Ticket {
  id: string;
  title: string;
  decisionId: string;
  mandate: Mandate;
  /** 可回复的来源渠道，按首次出现去重。 */
  channels: ChannelRef[];
  /** 缺省表示仍在进行。人工停止后不再唤醒。 */
  ended?: { at: string; by: TicketEndBy; outcome: TicketOutcome; reason?: string };
  /** 当前待人类回答的问题。被替换或 ready 时清除。 */
  attention?: Attention;
  assignments: Assignment[];
  inputs: TicketInput[];
  /** 尚未成功投递给当前派工的输入 ID。 */
  undelivered: string[];
  /** 绑定的外部话题。全部自有话题关闭后可自动收尾。 */
  follows?: Follow[];
  /** Worker 已提交回答、但 Router 尚未发出的 Trigger ID。 */
  answers?: string[];
  createdAt: string;
  updatedAt: string;
  /** 起源 Trigger 与接单时的整批 Trigger。 */
  origin: { triggerId: string; triggerIds: string[] };
  execution?: Execution;
  /** 最近一次向 Worker 投递失败。存在时阶段为 person/delivery。 */
  delivery?: { error: string; at: string };
}

/** 解析跟进归属时所需的只读仓库切片。 */
export interface FollowupLookup {
  tickets: { get(id: string): Promise<Ticket | undefined> };
  threads: { get(key: string): Promise<Thread | undefined> };
  triggers: { disposition(id: string): Promise<TriggerDisposition | undefined> };
}

/** 工单是否仍在进行（尚未写入 ended）。 */
export const liveTicket = (ticket: Pick<Ticket, "ended">): boolean => !ticket.ended;
/** 已结束工单的结局；未结束时为 undefined。 */
export const ticketOutcome = (ticket: Pick<Ticket, "ended">): TicketOutcome | undefined => ticket.ended?.outcome;
/** 当前正在执行的派工。 */
export const runningAssignment = (ticket: Ticket): Assignment | undefined =>
  ticket.assignments.find((assignment) => assignment.state === "running");
/** 最近一次派工，含已结束的。 */
export const latestAssignment = (ticket: Ticket): Assignment | undefined => ticket.assignments.at(-1);
/** 从新到旧找到最近一份 Worker 汇报。 */
export const latestReport = (ticket: Pick<Ticket, "assignments">): Assignment["report"] => {
  for (let i = ticket.assignments.length - 1; i >= 0; i -= 1) {
    const r = ticket.assignments[i]?.report;
    if (r) return r;
  }
  return undefined;
};

/**
 * 计算“已被模型读到”的时间水位。
 * progress 为 false 时忽略 progress 汇报，只认收尾类汇报与派工空闲时间。
 */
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

/** blocked 或 failed 之后，是否仍在等人类回复（期间没有新的人类非上下文输入）。 */
export function waitsForPerson(ticket: Ticket): boolean {
  const report = latestAssignment(ticket)?.report;
  if (report?.state !== "blocked" && report?.state !== "failed") return false;
  return !ticket.inputs.some(
    (input) => input.kind === "trigger" && input.human && !input.context && input.at > report.at
  );
}

/** 裁决是否已终局。stop、unavailable 以及路由/停止被拒都不算终局。 */
export const settled = (decision: Pick<Decision, "kind" | "reason">): boolean =>
  !["stop", "unavailable"].includes(decision.kind) &&
  !decision.reason.some((reason) => ["stopNotExplicit", "stopUnknown", "routed"].includes(reason.code));

/**
 * 找出仍应直接处理该跟进（人类消息或活跃期例行任务触发）的工单。
 * 非人类且非例行任务、已重排、已交回、只读上下文、正在评估或人工停止的都不算归属。
 */
export async function followupOwners(
  trigger: Pick<Trigger, "id" | "human" | "threads"> & Partial<Pick<Trigger, "source">>,
  records: FollowupLookup
): Promise<string[]> {
  if (!trigger.human && trigger.source !== "routine") return [];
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
      trigger.human &&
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

/**
 * 判断 Trigger 是否已触达工单（起源、订阅或已作为输入）。
 * context 为 false 时，只读上下文订阅不算触达。
 */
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
