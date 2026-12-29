import type {
  BotTicketCard,
  BotTicketDependency,
  BotTicketDetail,
  BotTicketPriority
} from "@tracking-harness/protocol";
import {
  formatAssignmentReportStateLabel,
  formatDeliveryFailureMessage,
  getTicketStateDisplay,
  isTicketLive
} from "./superagent-labels.js";

/**
 * 同一目标聚合后的任务组数据结构：主卡为最新活跃或最近更新工单，
 * `runs` 按时间倒序保留每次执行记录。
 * @author ding.shichen
 */
export interface AggregatedTicketGroup {
  groupKey: string;
  primary: BotTicketCard;
  runs: BotTicketCard[];
  runCount: number;
}

export interface TicketCheckpointRecoveryInfo {
  canRecover: boolean;
  mode: "direct_retry" | "resume_prompt";
  label: string;
}

const PRIORITY_LABELS: Record<BotTicketPriority, string> = {
  high: "高优先级",
  medium: "中优先级",
  low: "低优先级"
};

const PRIORITY_SHORT_LABELS: Record<BotTicketPriority, string> = {
  high: "高",
  medium: "中",
  low: "低"
};

/**
 * 返回任务优先级的规范简体中文展示标签。
 * @author ding.shichen
 */
export function formatTicketPriorityLabel(
  priority: BotTicketPriority,
  compact = false
): string {
  return compact ? PRIORITY_SHORT_LABELS[priority] : PRIORITY_LABELS[priority];
}

/**
 * 返回任务优先级对应的语义色样式类（严格遵循 tokens.css 语义变量）。
 * @author ding.shichen
 */
export function ticketPriorityBadgeClass(priority: BotTicketPriority): string {
  switch (priority) {
    case "high":
      return "bg-status-danger-bg text-status-danger-fg";
    case "medium":
      return "bg-status-warn-bg text-status-warn-fg";
    default:
      return "bg-status-neutral-bg text-fg-secondary";
  }
}

/**
 * 推导任务工单的优先级：优先采用用户覆盖或协议字段，否则按任务状态与显式强度智能推断。
 * @author ding.shichen
 */
export function deriveTicketPriority(
  ticket: Pick<BotTicketCard, "ticketId" | "priority" | "state" | "strength">,
  overrideMap?: Readonly<Record<string, BotTicketPriority>>
): BotTicketPriority {
  const override = overrideMap?.[ticket.ticketId];
  if (override) return override;
  if (ticket.priority) return ticket.priority;
  if (
    ticket.state === "person/blocked" ||
    ticket.state === "person/failed" ||
    ticket.state === "person/delivery"
  ) {
    return "high";
  }
  if (
    ticket.state === "person/answer" ||
    ticket.state === "person/review" ||
    ticket.state === "working" ||
    ticket.strength === "explicit"
  ) {
    return "medium";
  }
  return "low";
}

/**
 * 推导任务负责人名称（优先取重新分配/协议负责人，回退至负责 Bot 名称）。
 * @author ding.shichen
 */
export function deriveTicketAssigneeName(
  ticket: Pick<BotTicketCard, "ticketId" | "botName" | "assigneeName">,
  assigneeOverrideMap?: Readonly<Record<string, string>>
): string {
  const override = assigneeOverrideMap?.[ticket.ticketId]?.trim();
  if (override) return override;
  const explicit = ticket.assigneeName?.trim();
  if (explicit) return explicit;
  return ticket.botName || "助手";
}

/**
 * 解析任务工单的前置依赖关系：优先读取协议 `dependsOn`，并在存在同话题更早活跃前置任务时自动关联。
 * @author ding.shichen
 */
export function deriveTicketDependencies(
  ticket: BotTicketCard,
  allTickets: readonly BotTicketCard[]
): BotTicketDependency[] {
  const byId = new Map(allTickets.map((item) => [item.ticketId, item]));
  const result: BotTicketDependency[] = [];
  const seen = new Set<string>();

  if (Array.isArray(ticket.dependsOn)) {
    for (const dep of ticket.dependsOn) {
      if (!dep.ticketId || dep.ticketId === ticket.ticketId || seen.has(dep.ticketId)) continue;
      seen.add(dep.ticketId);
      const liveDep = byId.get(dep.ticketId);
      result.push({
        ticketId: dep.ticketId,
        title: dep.title || liveDep?.title || dep.ticketId,
        state: liveDep?.state ?? dep.state
      });
    }
  }

  if (result.length === 0 && ticket.threadRootId && ticket.state === "working/queued") {
    const ticketCreatedMs = Date.parse(ticket.createdAt) || 0;
    const sameThreadPrior = allTickets
      .filter(
        (other) =>
          other.ticketId !== ticket.ticketId &&
          other.threadRootId === ticket.threadRootId &&
          isTicketLive(other) &&
          (Date.parse(other.createdAt) || 0) < ticketCreatedMs
      )
      .sort((a, b) => (Date.parse(a.createdAt) || 0) - (Date.parse(b.createdAt) || 0));
    const blocker = sameThreadPrior[sameThreadPrior.length - 1];
    if (blocker && !seen.has(blocker.ticketId)) {
      result.push({
        ticketId: blocker.ticketId,
        title: blocker.title,
        state: blocker.state
      });
    }
  }

  return result;
}

/**
 * 提取面向用户的中文阻塞原因；若无阻塞则返回 `null`。
 * @author ding.shichen
 */
export function deriveTicketBlockedReason(
  ticket: BotTicketCard | BotTicketDetail,
  dependencies: readonly BotTicketDependency[] = []
): string | null {
  if (ticket.blockedReason?.trim()) {
    return ticket.blockedReason.trim();
  }
  if ("deliveryError" in ticket && ticket.deliveryError?.error) {
    return formatDeliveryFailureMessage(ticket.deliveryError.error);
  }
  if (ticket.state === "person/delivery") {
    return formatDeliveryFailureMessage(ticket.preview);
  }
  if (ticket.attention?.question?.trim()) {
    return ticket.attention.kind === "browser_takeover"
      ? `等待浏览器接管：${ticket.attention.question.trim()}`
      : ticket.attention.question.trim();
  }
  if ("assignments" in ticket && Array.isArray(ticket.assignments)) {
    for (let i = ticket.assignments.length - 1; i >= 0; i -= 1) {
      const report = ticket.assignments[i]?.report;
      if (report && (report.state === "blocked" || report.state === "failed") && report.summary.trim()) {
        return `${formatAssignmentReportStateLabel(report.state)}：${report.summary.trim()}`;
      }
    }
  }
  if (ticket.state === "person/blocked" || ticket.state === "person/failed") {
    if (ticket.preview?.trim()) return ticket.preview.trim();
    return ticket.state === "person/blocked" ? "任务执行受阻，需要介入处理" : "任务执行失败，可从最近检查点重试";
  }
  const unfinishedDep = dependencies.find((dep) => {
    if (!dep.state) return false;
    return getTicketStateDisplay(dep.state).group !== "done";
  });
  if (unfinishedDep) {
    return `等待前置任务「${unfinishedDep.title || unfinishedDep.ticketId}」完成`;
  }
  return null;
}

/**
 * 判断任务是否支持从最近检查点重试或续跑，并返回可读检查点描述。
 * @author ding.shichen
 */
export function deriveTicketCheckpointRecovery(
  ticket: BotTicketCard | BotTicketDetail
): TicketCheckpointRecoveryInfo {
  const assignmentCount =
    "assignments" in ticket && Array.isArray(ticket.assignments) ? ticket.assignments.length : 0;
  const checkpointLabel =
    ticket.checkpointLabel?.trim() ||
    (assignmentCount > 0 ? `第 ${assignmentCount} 次执行检查点` : "最近检查点");

  if (ticket.canRetry) {
    return {
      canRecover: true,
      mode: "direct_retry",
      label: checkpointLabel
    };
  }

  const isFailedOrInterrupted =
    ticket.state === "person/failed" ||
    ticket.state === "person/blocked" ||
    ticket.state === "person/delivery" ||
    ticket.state === "stopped" ||
    ticket.state === "dropped";

  if (isFailedOrInterrupted) {
    return {
      canRecover: true,
      mode: "resume_prompt",
      label: checkpointLabel
    };
  }

  return {
    canRecover: false,
    mode: "direct_retry",
    label: checkpointLabel
  };
}

/**
 * 归一化任务目标标题，去除诸如“重试”“第 N 次”“[v2]”等执行前缀/后缀，用于同一目标的重复执行聚合。
 * @author ding.shichen
 */
export function normalizeTicketGoalTitle(title: string): string {
  return title
    .trim()
    .toLowerCase()
    .replace(/^(?:重试|重新执行|继续执行|再次执行|retry)\s*[:：\-]?\s*/i, "")
    .replace(/[\s\-_]*(?:[#(（\[]?\s*(?:第\s*\d+\s*次|v\d+|run\s*\d+|attempt\s*\d+)\s*[)）\]]?)$/i, "")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * 计算工单的目标聚类键。
 * @author ding.shichen
 */
export function resolveTicketGoalKey(ticket: BotTicketCard): string {
  const explicit = ticket.goalKey?.trim();
  if (explicit) return `goal:${ticket.botId}:${explicit}`;
  const normTitle = normalizeTicketGoalTitle(ticket.title);
  return `goal:${ticket.botId}:${ticket.threadRootId ?? ""}:${normTitle || ticket.shortName}`;
}

function compareTicketRecencyDesc(a: BotTicketCard, b: BotTicketCard): number {
  const liveDiff = Number(isTicketLive(b)) - Number(isTicketLive(a));
  if (liveDiff !== 0) return liveDiff;
  const updatedDiff = (Date.parse(b.updatedAt) || 0) - (Date.parse(a.updatedAt) || 0);
  if (updatedDiff !== 0) return updatedDiff;
  return (Date.parse(b.createdAt) || 0) - (Date.parse(a.createdAt) || 0);
}

/**
 * 将同一目标的重复执行工单自动聚合成单组任务卡，
 * 保留组内每次执行的完整记录，按最新活跃/最近更新选定代表主卡。
 * @author ding.shichen
 */
export function aggregateDuplicateGoalTickets(
  tickets: readonly BotTicketCard[]
): AggregatedTicketGroup[] {
  const byGoal = new Map<string, BotTicketCard[]>();
  for (const ticket of tickets) {
    const key = resolveTicketGoalKey(ticket);
    const list = byGoal.get(key) ?? [];
    list.push(ticket);
    byGoal.set(key, list);
  }

  const groups: AggregatedTicketGroup[] = [];
  for (const [groupKey, list] of byGoal.entries()) {
    const sortedRuns = [...list].sort(compareTicketRecencyDesc);
    const primary = sortedRuns[0]!;
    groups.push({
      groupKey,
      primary,
      runs: sortedRuns,
      runCount: sortedRuns.length
    });
  }

  groups.sort((a, b) => compareTicketRecencyDesc(a.primary, b.primary));
  return groups;
}

/**
 * 生成可复制或填入输入框的任务指令文本。
 * @author ding.shichen
 */
export function buildTicketCopyPayload(ticket: BotTicketCard | BotTicketDetail): string {
  const scope = "scope" in ticket && ticket.scope?.trim() ? ticket.scope.trim() : ticket.preview?.trim();
  if (scope && scope !== ticket.title) {
    return `${ticket.title}\n${scope}`;
  }
  return ticket.title;
}

/**
 * 生成将任务重新分配给其他 Bot 或从检查点恢复时的会话指令。
 * @author ding.shichen
 */
export function buildTicketReassignPrompt(
  ticket: BotTicketCard | BotTicketDetail,
  targetBotName: string
): string {
  const scope = "scope" in ticket && ticket.scope?.trim() ? ticket.scope.trim() : ticket.preview?.trim();
  const detail = scope ? `\n任务说明：${scope}` : "";
  return `@${targetBotName} 请接手处理任务「${ticket.title}」（原负责人：${ticket.botName}）。${detail}`;
}

export function buildTicketCheckpointResumePrompt(
  ticket: BotTicketCard | BotTicketDetail,
  checkpointLabel: string
): string {
  const reason = deriveTicketBlockedReason(ticket);
  const reasonLine = reason ? `\n上次中断/失败原因：${reason}` : "";
  return `请从${checkpointLabel}恢复并继续执行任务「${ticket.title}」。${reasonLine}`;
}
