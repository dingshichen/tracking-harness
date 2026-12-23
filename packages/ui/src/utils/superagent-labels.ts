import type { BotRouterState, BotTicketCard, BotTicketState } from "@tracking-harness/protocol";

export type TicketBadgeTone = "neutral" | "accent" | "success" | "warn" | "danger";

export type TicketGroupKey = "attention" | "working" | "done";

export interface TicketStateDisplay {
  label: string;
  tone: TicketBadgeTone;
  group: TicketGroupKey;
  isLive: boolean;
}

const TICKET_STATE_MAP: Record<BotTicketState, TicketStateDisplay> = {
  "person/answer": {
    label: "待你回答",
    tone: "warn",
    group: "attention",
    isLive: true
  },
  "person/review": {
    label: "待验收",
    tone: "accent",
    group: "attention",
    isLive: true
  },
  "person/delivery": {
    label: "投递异常",
    tone: "danger",
    group: "attention",
    isLive: true
  },
  "person/blocked": {
    label: "受阻",
    tone: "danger",
    group: "attention",
    isLive: true
  },
  "person/failed": {
    label: "失败",
    tone: "danger",
    group: "attention",
    isLive: true
  },
  "working/queued": {
    label: "排队中",
    tone: "neutral",
    group: "working",
    isLive: true
  },
  working: {
    label: "执行中",
    tone: "accent",
    group: "working",
    isLive: true
  },
  idle: {
    label: "等待中",
    tone: "neutral",
    group: "working",
    isLive: true
  },
  completed: {
    label: "已完成",
    tone: "success",
    group: "done",
    isLive: false
  },
  merged: {
    label: "已合并",
    tone: "success",
    group: "done",
    isLive: false
  },
  closed: {
    label: "已关闭",
    tone: "neutral",
    group: "done",
    isLive: false
  },
  dropped: {
    label: "已放弃",
    tone: "neutral",
    group: "done",
    isLive: false
  },
  stopped: {
    label: "已停止",
    tone: "neutral",
    group: "done",
    isLive: false
  }
};

/**
 * 将 Super-agent 工单状态枚举映射为规范简体中文标签、语义色与展示分组。
 * @author ding.shichen
 */
export function getTicketStateDisplay(state: BotTicketState): TicketStateDisplay {
  return TICKET_STATE_MAP[state];
}

/**
 * 为非终态工单返回准确的结束动作文案：
 * 运行中或等待人工答复/验收的工单使用「停止」；失败、受阻或投递异常等非运行态工单使用「关闭任务」。
 * @author ding.shichen
 */
export function getTicketStopActionLabel(state: BotTicketState): "停止" | "关闭任务" {
  if (
    state === "person/failed" ||
    state === "person/blocked" ||
    state === "person/delivery"
  ) {
    return "关闭任务";
  }
  return "停止";
}

export function formatTicketGroupLabel(group: TicketGroupKey): string {
  switch (group) {
    case "attention":
      return "需要处理";
    case "working":
      return "进行中";
    case "done":
      return "已结束";
  }
}

export function formatRouterStateLabel(state: BotRouterState): string {
  switch (state) {
    case "thinking":
      return "思考中";
    default:
      return "空闲";
  }
}

export function formatAssignmentStateLabel(
  state: "pending" | "running" | "ended"
): string {
  switch (state) {
    case "pending":
      return "排队中";
    case "running":
      return "执行中";
    case "ended":
      return "已结束";
  }
}

export function formatAssignmentReportStateLabel(
  state: "progress" | "waiting" | "ready" | "blocked" | "failed" | "dropped"
): string {
  switch (state) {
    case "progress":
      return "进展汇报";
    case "waiting":
      return "等待中";
    case "ready":
      return "已就绪";
    case "blocked":
      return "受阻";
    case "failed":
      return "失败";
    case "dropped":
      return "已放弃";
  }
}

const ENDED_REASON_LABELS: Record<string, string> = {
  retried: "已重新派发执行",
  "retried by a person": "已重新派发执行",
  hostrestarted: "服务重启后已重新派发",
  "super-agent host restarted": "服务重启后已重新派发",
  humanstop: "已由用户停止",
  "human asked to stop": "已由用户停止",
  timeout: "处理超时",
  "assessment timed out": "处理超时",
  policychanged: "配置已更新，已重新处理",
  "policy changed during assessment": "配置已更新，已重新处理",
  ignoredfromcard: "已忽略",
  "ignored from its card": "已忽略",
  completed: "已完成",
  stopped: "已停止",
  closed: "已关闭",
  dropped: "已放弃",
  merged: "已合并",
  superseded_by_new_assignment: "已由新的执行任务接替"
};

/**
 * 将执行记录的结束原因映射为简体中文；无法识别为可读说明的内部英文码返回 null 以便隐藏。
 * @author ding.shichen
 */
export function formatAssignmentEndedReason(reason?: string): string | null {
  const trimmed = reason?.trim();
  if (!trimmed) return null;
  const mapped = ENDED_REASON_LABELS[trimmed.toLowerCase()];
  if (mapped) return mapped;
  if (/super-?agent/i.test(trimmed)) return null;
  if (/[\u4e00-\u9fff]/.test(trimmed)) return trimmed;
  return null;
}

/**
 * 将后台投递失败的原始技术错误信息收拢为面向用户的简短中文说明。
 * @author ding.shichen
 */
export function formatDeliveryFailureMessage(rawError?: string): string {
  const trimmed = rawError?.trim() ?? "";
  if (!trimmed) {
    return "消息暂未送达执行环境，系统将自动重试；若持续失败可点击重试。";
  }
  if (/402|quota|配额/i.test(trimmed)) {
    return "可用额度不足，消息未能送达执行环境。";
  }
  if (/timeout|timed out|aborterror|etimedout|超时/i.test(trimmed)) {
    return "连接执行环境超时，消息暂未送达，系统将自动重试。";
  }
  if (
    /econnrefused|fetch failed|503|sandbox|draining|unavailable|http\s*\d{3}/i.test(trimmed)
  ) {
    return "执行环境暂未就绪，消息正在等待重新投递。";
  }
  if (/[\u4e00-\u9fff]/.test(trimmed) && !/[a-z_]{3,}\s*[:=]/i.test(trimmed) && trimmed.length <= 80) {
    return trimmed;
  }
  return "消息暂未送达执行环境，系统将自动重试；若持续失败可点击重试。";
}

/**
 * 过滤掉回落的内部用户 ID，仅在存在可读人名时返回展示名称。
 * @author ding.shichen
 */
export function formatRequestedByDisplayName(requestedBy?: string): string | null {
  const trimmed = requestedBy?.trim();
  if (!trimmed) return null;
  if (
    /^(?:usr|user|bot|actor)_[a-zA-Z0-9_-]{4,}$/i.test(trimmed) ||
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(trimmed)
  ) {
    return null;
  }
  return trimmed;
}

export function isAttentionTicketState(state: BotTicketState): boolean {
  return (
    state === "person/review" ||
    state === "person/blocked" ||
    state === "person/failed" ||
    state === "person/delivery"
  );
}

export function isTicketLive(ticket: Pick<BotTicketCard, "state" | "ended">): boolean {
  return !ticket.ended && TICKET_STATE_MAP[ticket.state].isLive;
}

export function isTicketActivelyRunning(ticket: Pick<BotTicketCard, "state" | "ended">): boolean {
  return (
    !ticket.ended &&
    (ticket.state === "working" || ticket.state === "working/queued")
  );
}

export function ticketToneBadgeClass(tone: TicketBadgeTone): string {
  switch (tone) {
    case "accent":
      return "bg-status-accent-bg text-status-accent-fg";
    case "success":
      return "bg-status-success-bg text-status-success-fg";
    case "warn":
      return "bg-status-warn-bg text-status-warn-fg";
    case "danger":
      return "bg-status-danger-bg text-status-danger-fg";
    default:
      return "bg-status-neutral-bg text-status-neutral-fg";
  }
}
