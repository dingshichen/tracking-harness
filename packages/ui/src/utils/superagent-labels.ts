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
