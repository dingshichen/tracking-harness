import type {
  HarnessEventEnvelope,
  PermissionMode
} from "@tracking-harness/protocol";
import type {
  PendingInterruptState,
  UiChatMessage,
  UiPlanRecord,
  UiPlanStatus
} from "../types.js";

export type PlanApprovalInterrupt = Extract<
  PendingInterruptState,
  { kind: "approval" }
> & {
  approvalKind: "plan";
};

const DEFAULT_PLAN_TARGET_MODES: readonly PermissionMode[] = [
  "auto",
  "accept_edits",
  "manual"
];

const APPROVED_MODE_RE = /（(auto|accept_edits|manual|bypass_permissions)）/;

/**
 * 判断待处理中断是否为实施计划审批中断。
 * @author ding.shichen
 */
export function isPlanApprovalInterrupt(
  interrupt: PendingInterruptState | null | undefined
): interrupt is PlanApprovalInterrupt {
  return Boolean(
    interrupt && interrupt.kind === "approval" && interrupt.approvalKind === "plan"
  );
}

/**
 * 解析计划批准后可切换的目标执行模式列表。
 * @author ding.shichen
 */
export function resolvePlanTargetModes(
  interrupt: Extract<PendingInterruptState, { kind: "approval" }>
): PermissionMode[] {
  return interrupt.availableTargetModes && interrupt.availableTargetModes.length > 0
    ? [...interrupt.availableTargetModes]
    : [...DEFAULT_PLAN_TARGET_MODES];
}

/**
 * 解析计划批准后的默认执行模式。
 * @author ding.shichen
 */
export function resolveDefaultPlanTargetMode(
  interrupt: Extract<PendingInterruptState, { kind: "approval" }>
): PermissionMode {
  const targetModes = resolvePlanTargetModes(interrupt);
  return interrupt.suggestSwitchMode && targetModes.includes(interrupt.suggestSwitchMode)
    ? interrupt.suggestSwitchMode
    : targetModes[0]!;
}

/**
 * 从计划审批中断构造前端展示用的计划快照记录。
 * @author ding.shichen
 */
export function createPlanRecordFromApprovalInterrupt(
  interrupt: Extract<PendingInterruptState, { kind: "approval" }>,
  options?: {
    messageId?: string;
    toolCallId?: string;
    status?: UiPlanStatus;
    approvedMode?: PermissionMode;
    createdAt?: string;
    updatedAt?: string;
  }
): UiPlanRecord {
  const titleFromArgs =
    typeof interrupt.args?.title === "string" && interrupt.args.title.trim()
      ? interrupt.args.title.trim()
      : undefined;
  const pathFromArgs =
    typeof interrupt.args?.plan_file_path === "string" &&
    interrupt.args.plan_file_path.trim()
      ? interrupt.args.plan_file_path.trim()
      : undefined;
  const summaryFromArgs =
    typeof interrupt.args?.summary === "string" && interrupt.args.summary.trim()
      ? interrupt.args.summary
      : undefined;

  return {
    planId: interrupt.interruptId,
    interruptId: interrupt.interruptId,
    ...(options?.messageId ? { messageId: options.messageId } : {}),
    ...(options?.toolCallId ? { toolCallId: options.toolCallId } : {}),
    title: interrupt.planTitle?.trim() || titleFromArgs || "实施计划",
    ...(interrupt.planFilePath?.trim() || pathFromArgs
      ? { filePath: interrupt.planFilePath?.trim() || pathFromArgs }
      : {}),
    content: interrupt.planContent || summaryFromArgs || interrupt.description,
    status: options?.status ?? "pending",
    ...(options?.approvedMode ? { approvedMode: options.approvedMode } : {}),
    createdAt: options?.createdAt ?? new Date().toISOString(),
    ...(options?.updatedAt ? { updatedAt: options.updatedAt } : {})
  };
}

/**
 * 按 planId 幂等写入或更新计划快照，保留已关联的消息与工具调用标识。
 * @author ding.shichen
 */
export function upsertPlanRecord(
  records: readonly UiPlanRecord[],
  next: UiPlanRecord
): UiPlanRecord[] {
  const idx = records.findIndex((r) => r.planId === next.planId);
  if (idx === -1) {
    return [...records, next];
  }
  const existing = records[idx]!;
  const merged: UiPlanRecord = {
    ...existing,
    ...next,
    messageId: next.messageId ?? existing.messageId,
    toolCallId: next.toolCallId ?? existing.toolCallId,
    createdAt: existing.createdAt || next.createdAt
  };
  const copy = [...records];
  copy[idx] = merged;
  return copy;
}

/**
 * 提交计划批准或退回决策后，立即在本地计划列表中落地状态（兼容未先经事件流写入的快照）。
 * @author ding.shichen
 */
export function markPlanRecordDecision(
  records: readonly UiPlanRecord[],
  interruptId: string,
  decision: "approve" | "edit" | "reject",
  options?: {
    switchPermissionMode?: PermissionMode;
    fallbackInterrupt?: Extract<PendingInterruptState, { kind: "approval" }>;
    messages?: readonly UiChatMessage[];
    timestamp?: string;
  }
): UiPlanRecord[] {
  const nowIso = options?.timestamp ?? new Date().toISOString();
  const nextStatus: UiPlanStatus = decision === "reject" ? "revising" : "approved";
  const approvedMode =
    decision !== "reject" ? options?.switchPermissionMode : undefined;

  const existingIdx = records.findIndex(
    (r) => r.planId === interruptId || r.interruptId === interruptId
  );
  if (existingIdx >= 0) {
    const existing = records[existingIdx]!;
    const linked = !existing.messageId || !existing.toolCallId
      ? findLatestExitPlanContext(options?.messages)
      : null;
    const copy = [...records];
    copy[existingIdx] = {
      ...existing,
      status: nextStatus,
      ...(approvedMode ? { approvedMode } : {}),
      ...(linked?.messageId && !existing.messageId ? { messageId: linked.messageId } : {}),
      ...(linked?.toolCallId && !existing.toolCallId ? { toolCallId: linked.toolCallId } : {}),
      updatedAt: nowIso
    };
    return copy;
  }

  if (options?.fallbackInterrupt) {
    const linked = findLatestExitPlanContext(options.messages);
    return [
      ...records,
      createPlanRecordFromApprovalInterrupt(options.fallbackInterrupt, {
        messageId: linked?.messageId,
        toolCallId: linked?.toolCallId,
        status: nextStatus,
        approvedMode,
        createdAt: nowIso,
        updatedAt: nowIso
      })
    ];
  }

  return [...records];
}

function findLatestExitPlanContext(
  messages?: readonly UiChatMessage[]
): { messageId?: string; toolCallId?: string } | null {
  if (!messages || messages.length === 0) return null;
  let latestAssistantId: string | undefined;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i];
    if (!msg || msg.role !== "assistant") continue;
    if (!latestAssistantId) {
      latestAssistantId = msg.id;
    }
    for (let j = msg.toolCalls.length - 1; j >= 0; j -= 1) {
      const tc = msg.toolCalls[j];
      if (tc?.toolName === "exit_plan_mode") {
        return { messageId: msg.id, toolCallId: tc.toolCallId };
      }
    }
  }
  return latestAssistantId ? { messageId: latestAssistantId } : null;
}

function findToolCallInMessages(
  messages: readonly UiChatMessage[] | undefined,
  toolCallId: string
): { messageId: string; args: Record<string, unknown> } | null {
  if (!messages) return null;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i];
    if (!msg || msg.role !== "assistant") continue;
    const tc = msg.toolCalls.find((item) => item.toolCallId === toolCallId);
    if (tc) {
      return { messageId: msg.id, args: tc.args ?? {} };
    }
  }
  return null;
}

function extractApprovedModeFromResult(result: string): PermissionMode | undefined {
  const match = APPROVED_MODE_RE.exec(result);
  if (!match) return undefined;
  return match[1] as PermissionMode;
}

export interface PlanRecordEventContext {
  messages?: readonly UiChatMessage[];
  latestAssistantMessageId?: string;
  latestExitPlanToolCallId?: string;
  exitPlanArgsByToolCallId?: ReadonlyMap<
    string,
    { messageId?: string; args: Record<string, unknown> }
  >;
}

/**
 * 归约单条事件信封对会话实施计划列表的影响（实时流与历史回放共用）。
 * @author ding.shichen
 */
export function reducePlanRecordsEvent(
  records: readonly UiPlanRecord[],
  env: HarnessEventEnvelope,
  context?: PlanRecordEventContext
): UiPlanRecord[] {
  const ev = env.event;

  if (ev.type === "approval.requested") {
    const isPlan = ev.kind === "plan" || ev.toolName === "exit_plan_mode";
    if (!isPlan) return records as UiPlanRecord[];

    const msgCtx = findLatestExitPlanContext(context?.messages);
    const messageId = msgCtx?.messageId ?? context?.latestAssistantMessageId;
    const toolCallId = msgCtx?.toolCallId ?? context?.latestExitPlanToolCallId;

    const titleFromArgs =
      typeof ev.args?.title === "string" && ev.args.title.trim()
        ? ev.args.title.trim()
        : undefined;
    const pathFromArgs =
      typeof ev.args?.plan_file_path === "string" && ev.args.plan_file_path.trim()
        ? ev.args.plan_file_path.trim()
        : undefined;
    const summaryFromArgs =
      typeof ev.args?.summary === "string" && ev.args.summary.trim()
        ? ev.args.summary
        : undefined;

    // 新一版计划提交时，将之前仍停留在待确认态的旧计划标记为修订中
    const demoted = records.map((item) =>
      item.status === "pending" && item.planId !== ev.interruptId
        ? { ...item, status: "revising" as const, updatedAt: env.timestamp }
        : item
    );

    return upsertPlanRecord(demoted, {
      planId: ev.interruptId,
      interruptId: ev.interruptId,
      ...(messageId ? { messageId } : {}),
      ...(toolCallId ? { toolCallId } : {}),
      title: ev.planTitle?.trim() || titleFromArgs || "实施计划",
      ...(ev.planFilePath?.trim() || pathFromArgs
        ? { filePath: ev.planFilePath?.trim() || pathFromArgs }
        : {}),
      content: ev.planContent || summaryFromArgs || ev.description,
      status: "pending",
      createdAt: env.timestamp
    });
  }

  if (ev.type === "tool.completed" && ev.toolName === "exit_plan_mode") {
    const resultText = typeof ev.result === "string" ? ev.result : "";
    const isRejected =
      Boolean(ev.isError) ||
      resultText.includes("用户未批准") ||
      resultText.includes("未处于规划模式");
    const nextStatus: UiPlanStatus = isRejected ? "revising" : "approved";
    const approvedMode = !isRejected
      ? extractApprovedModeFromResult(resultText)
      : undefined;

    const toolInfo =
      context?.exitPlanArgsByToolCallId?.get(ev.toolCallId) ??
      findToolCallInMessages(context?.messages, ev.toolCallId);

    let targetIdx = records.findIndex((r) => r.toolCallId === ev.toolCallId);
    if (targetIdx === -1) {
      for (let i = records.length - 1; i >= 0; i -= 1) {
        if (records[i]?.status === "pending") {
          targetIdx = i;
          break;
        }
      }
    }
    if (targetIdx === -1 && !isRejected) {
      for (let i = records.length - 1; i >= 0; i -= 1) {
        if (records[i]?.status === "revising") {
          targetIdx = i;
          break;
        }
      }
    }

    if (targetIdx >= 0) {
      const existing = records[targetIdx]!;
      const copy = [...records];
      copy[targetIdx] = {
        ...existing,
        status: nextStatus,
        toolCallId: existing.toolCallId ?? ev.toolCallId,
        messageId: existing.messageId ?? ev.messageId ?? toolInfo?.messageId,
        ...(approvedMode ? { approvedMode } : {}),
        updatedAt: env.timestamp
      };
      return copy;
    }

    // 兜底：若事件流中缺失 approval.requested 但存在 exit_plan_mode 调用参数，仍补建只读快照
    const args = toolInfo?.args ?? ev.args;
    const fallbackTitle =
      typeof args?.title === "string" && args.title.trim() ? args.title.trim() : "";
    const fallbackSummary =
      typeof args?.summary === "string" && args.summary.trim() ? args.summary : "";
    const fallbackPath =
      typeof args?.plan_file_path === "string" && args.plan_file_path.trim()
        ? args.plan_file_path.trim()
        : undefined;
    if (fallbackTitle || fallbackSummary) {
      const resolvedMessageId = ev.messageId ?? toolInfo?.messageId;
      return upsertPlanRecord(records, {
        planId: `plan_tc_${ev.toolCallId}`,
        interruptId: `plan_tc_${ev.toolCallId}`,
        ...(resolvedMessageId ? { messageId: resolvedMessageId } : {}),
        toolCallId: ev.toolCallId,
        title: fallbackTitle || "实施计划",
        ...(fallbackPath ? { filePath: fallbackPath } : {}),
        content: fallbackSummary || resultText,
        status: nextStatus,
        ...(approvedMode ? { approvedMode } : {}),
        createdAt: env.timestamp,
        updatedAt: env.timestamp
      });
    }

    return records as UiPlanRecord[];
  }

  if (ev.type === "session.permission_mode_changed" && ev.permissionMode !== "plan") {
    let pendingIdx = -1;
    for (let i = records.length - 1; i >= 0; i -= 1) {
      if (records[i]?.status === "pending") {
        pendingIdx = i;
        break;
      }
    }
    if (pendingIdx >= 0) {
      const copy = [...records];
      copy[pendingIdx] = {
        ...copy[pendingIdx]!,
        status: "approved",
        approvedMode: ev.permissionMode,
        updatedAt: env.timestamp
      };
      return copy;
    }
  }

  return records as UiPlanRecord[];
}

/**
 * 从会话事件流重放重建实施计划快照列表（供内存缓存水合与独立单测使用）。
 * @author ding.shichen
 */
export function reconstructPlanRecordsFromEvents(
  events: readonly HarnessEventEnvelope[],
  messages?: readonly UiChatMessage[]
): UiPlanRecord[] {
  let records: UiPlanRecord[] = [];
  let latestAssistantMessageId: string | undefined;
  let latestExitPlanToolCallId: string | undefined;
  const exitPlanArgsByToolCallId = new Map<
    string,
    { messageId?: string; args: Record<string, unknown> }
  >();

  for (const env of events) {
    const ev = env.event;
    if (
      ev.type === "token.delta" ||
      ev.type === "reasoning.delta" ||
      ev.type === "message.completed"
    ) {
      latestAssistantMessageId = ev.messageId;
    } else if (ev.type === "tool.started" && ev.toolName === "exit_plan_mode") {
      latestExitPlanToolCallId = ev.toolCallId;
      exitPlanArgsByToolCallId.set(ev.toolCallId, {
        messageId: ev.messageId ?? latestAssistantMessageId,
        args: ev.args ?? {}
      });
    }
    records = reducePlanRecordsEvent(records, env, {
      messages,
      latestAssistantMessageId,
      latestExitPlanToolCallId,
      exitPlanArgsByToolCallId
    });
  }

  return records;
}

/**
 * 解析当前右侧计划阅读分屏应当展示的计划快照（优先匹配 activePlanId，兼容仅注入 pendingInterrupt 的单测场景）。
 * @author ding.shichen
 */
export function resolveDisplayPlanRecord(state: {
  planRecords: readonly UiPlanRecord[];
  activePlanId: string | null;
  pendingInterrupt: PendingInterruptState | null;
}): UiPlanRecord | null {
  const { planRecords, activePlanId, pendingInterrupt } = state;
  const pendingPlan = isPlanApprovalInterrupt(pendingInterrupt)
    ? createPlanRecordFromApprovalInterrupt(pendingInterrupt)
    : null;

  const mergedRecords =
    pendingPlan && !planRecords.some((r) => r.planId === pendingPlan.planId)
      ? [...planRecords, pendingPlan]
      : planRecords;

  if (activePlanId) {
    const matched = mergedRecords.find(
      (r) => r.planId === activePlanId || r.toolCallId === activePlanId
    );
    if (matched) return matched;
  }

  if (pendingPlan) {
    return (
      mergedRecords.find((r) => r.planId === pendingPlan.planId) ?? pendingPlan
    );
  }

  return mergedRecords.length > 0 ? mergedRecords[mergedRecords.length - 1]! : null;
}

/**
 * 筛选应归属在某条助手消息底部展示的已批准实施计划回看条目（排除当前正在待确认的计划卡）。
 * @author ding.shichen
 */
export function resolveApprovedPlansForMessage(
  planRecords: readonly UiPlanRecord[],
  message: Pick<UiChatMessage, "id" | "toolCalls">,
  pendingInterrupt: PendingInterruptState | null
): UiPlanRecord[] {
  if (planRecords.length === 0) return [];
  const activePendingId = isPlanApprovalInterrupt(pendingInterrupt)
    ? pendingInterrupt.interruptId
    : null;
  const msgToolCallIds = new Set(message.toolCalls.map((tc) => tc.toolCallId));

  const matched: UiPlanRecord[] = [];
  const seenIds = new Set<string>();
  for (const plan of planRecords) {
    if (plan.status !== "approved") continue;
    if (activePendingId && plan.interruptId === activePendingId) continue;
    const belongsToMessage =
      plan.messageId === message.id ||
      (plan.toolCallId ? msgToolCallIds.has(plan.toolCallId) : false);
    if (!belongsToMessage) continue;
    if (seenIds.has(plan.planId)) continue;
    seenIds.add(plan.planId);
    matched.push(plan);
  }
  return matched;
}
