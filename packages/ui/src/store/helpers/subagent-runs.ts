import type {
  HarnessEventEnvelope,
  SessionStatus
} from "@tracking-harness/protocol";
import { formatSubagentTypeLabel } from "../../utils/labels.js";
import type {
  UiSubagentRun,
  UiSubagentStatus,
  UiSubagentTimelineEntry,
  UiToolCallRecord
} from "../types.js";
import { joinReasoningDelta } from "./message-segment-reducers.js";

function extractSubagentMetaFromArgs(args: Record<string, unknown> | undefined): {
  subagentType: string;
  description: string;
  prompt: string;
  title: string;
} {
  const safeArgs = args ?? {};
  const rawType =
    typeof safeArgs.subagent_type === "string"
      ? safeArgs.subagent_type.trim()
      : typeof safeArgs.subagentType === "string"
        ? safeArgs.subagentType.trim()
        : "";
  const description =
    typeof safeArgs.description === "string" ? safeArgs.description.trim() : "";
  const prompt = typeof safeArgs.prompt === "string" ? safeArgs.prompt.trim() : "";
  const firstPromptLine = prompt
    .split(/\r?\n/)
    .map((line) => line.replace(/^#+\s*/, "").trim())
    .find(Boolean);
  const rawTitle = description || firstPromptLine || formatSubagentTypeLabel(rawType);
  const title = rawTitle.length > 72 ? `${rawTitle.slice(0, 71)}…` : rawTitle;
  return {
    subagentType: rawType,
    description,
    prompt,
    title
  };
}

function createPlaceholderSubagentRun(
  toolCallId: string,
  timestamp: string,
  options?: { messageId?: string; runId?: string }
): UiSubagentRun {
  return {
    toolCallId,
    ...(options?.messageId ? { messageId: options.messageId } : {}),
    ...(options?.runId ? { runId: options.runId } : {}),
    subagentType: "",
    title: "子代理",
    prompt: "",
    args: {},
    status: "running",
    startedAt: timestamp,
    entries: []
  };
}

function settleRunningEntries(
  entries: UiSubagentTimelineEntry[],
  completedAt: string,
  markAsError: boolean
): UiSubagentTimelineEntry[] {
  let changed = false;
  const next = entries.map((entry) => {
    if (entry.kind !== "tool" || entry.toolCall.status !== "running") {
      return entry;
    }
    changed = true;
    return {
      ...entry,
      completedAt: entry.completedAt ?? completedAt,
      toolCall: {
        ...entry.toolCall,
        status: "complete" as const,
        ...(markAsError ? { isError: true } : {})
      }
    };
  });
  return changed ? next : entries;
}

function upsertSubagentToolEntry(
  entries: UiSubagentTimelineEntry[],
  toolCall: UiToolCallRecord,
  timestamp: string,
  completedAt?: string
): UiSubagentTimelineEntry[] {
  const existingIdx = entries.findIndex(
    (entry) => entry.kind === "tool" && entry.toolCall.toolCallId === toolCall.toolCallId
  );
  if (existingIdx >= 0) {
    const existing = entries[existingIdx]!;
    if (existing.kind !== "tool") return entries;
    const next = [...entries];
    next[existingIdx] = {
      ...existing,
      ...(completedAt ? { completedAt } : {}),
      toolCall: {
        ...existing.toolCall,
        ...toolCall,
        args: { ...existing.toolCall.args, ...toolCall.args }
      }
    };
    return next;
  }
  return [
    ...entries,
    {
      id: `sa_tool_${toolCall.toolCallId}`,
      kind: "tool",
      toolCall,
      startedAt: timestamp,
      ...(completedAt ? { completedAt } : {})
    }
  ];
}

function appendSubagentTextEntry(
  entries: UiSubagentTimelineEntry[],
  channel: "reasoning" | "text",
  delta: string,
  timestamp: string,
  seq: number,
  stepKey?: string
): UiSubagentTimelineEntry[] {
  if (!delta) return entries;
  const last = entries[entries.length - 1];
  const canMerge =
    last &&
    last.kind === channel &&
    (!stepKey || !last.stepKey || last.stepKey === stepKey);
  if (canMerge && last) {
    const next = [...entries];
    next[next.length - 1] = {
      ...last,
      text: channel === "reasoning" ? joinReasoningDelta(last.text, delta) : last.text + delta,
      ...(stepKey && !last.stepKey ? { stepKey } : {})
    };
    return next;
  }
  return [
    ...entries,
    {
      id: `sa_${channel}_${seq}_${entries.length}`,
      kind: channel,
      text: delta,
      ...(stepKey ? { stepKey } : {}),
      timestamp
    }
  ];
}

/**
 * 将仍处于 `running` 的子代理记录按会话终态收口，避免历史回放或中止/报错后出现永久转圈态。
 * @author ding.shichen
 */
export function settleSubagentRunsOnStatus(
  runs: UiSubagentRun[],
  status: SessionStatus | "error",
  settledAt = new Date().toISOString()
): UiSubagentRun[] {
  if (status !== "idle" && status !== "paused" && status !== "error") {
    return runs;
  }
  const targetStatus: UiSubagentStatus =
    status === "error" ? "error" : status === "paused" ? "aborted" : "completed";
  const markError = status === "error";
  let changed = false;
  const next = runs.map((run) => {
    if (run.status !== "running") return run;
    changed = true;
    const startMs = Date.parse(run.startedAt);
    const endMs = Date.parse(settledAt);
    const fallbackDuration =
      Number.isFinite(startMs) && Number.isFinite(endMs)
        ? Math.max(0, endMs - startMs)
        : run.durationMs;
    return {
      ...run,
      status: targetStatus,
      completedAt: run.completedAt ?? settledAt,
      ...(fallbackDuration !== undefined ? { durationMs: fallbackDuration } : {}),
      ...(markError ? { isError: true } : {}),
      entries: settleRunningEntries(run.entries, settledAt, markError)
    };
  });
  return changed ? next : runs;
}

/**
 * 单条运行时事件的子代理状态纯归约函数（实时 SSE/WS 与历史回放严格共享）。
 * @author ding.shichen
 */
export function reduceSubagentRunsEvent(
  runs: UiSubagentRun[],
  env: HarnessEventEnvelope
): UiSubagentRun[] {
  const ev = env.event;

  switch (ev.type) {
    case "tool.started": {
      if (!ev.parentToolCallId) {
        if (ev.toolName !== "task") return runs;
        const meta = extractSubagentMetaFromArgs(ev.args);
        const existingIdx = runs.findIndex((r) => r.toolCallId === ev.toolCallId);
        if (existingIdx >= 0) {
          const prev = runs[existingIdx]!;
          const mergedArgs = { ...prev.args, ...ev.args };
          const mergedMeta = extractSubagentMetaFromArgs(mergedArgs);
          const next = [...runs];
          next[existingIdx] = {
            ...prev,
            args: mergedArgs,
            subagentType: mergedMeta.subagentType || prev.subagentType,
            title: mergedMeta.title || prev.title,
            prompt: mergedMeta.prompt || prev.prompt,
            ...(ev.messageId && !prev.messageId ? { messageId: ev.messageId } : {}),
            ...(env.runId && !prev.runId ? { runId: env.runId } : {})
          };
          return next;
        }
        return [
          ...runs,
          {
            toolCallId: ev.toolCallId,
            ...(ev.messageId ? { messageId: ev.messageId } : {}),
            ...(env.runId ? { runId: env.runId } : {}),
            subagentType: meta.subagentType,
            title: meta.title,
            prompt: meta.prompt,
            args: { ...ev.args },
            status: "running",
            startedAt: env.timestamp,
            entries: []
          }
        ];
      }

      // 子代理内部工具调用：挂载至对应的父 task 子代理时间线
      const parentId = ev.parentToolCallId;
      const parentIdx = runs.findIndex((r) => r.toolCallId === parentId);
      const baseRuns =
        parentIdx >= 0
          ? runs
          : [
              ...runs,
              createPlaceholderSubagentRun(parentId, env.timestamp, {
                messageId: ev.messageId,
                runId: env.runId
              })
            ];
      const targetIdx = parentIdx >= 0 ? parentIdx : baseRuns.length - 1;
      const target = baseRuns[targetIdx]!;
      const next = [...baseRuns];
      next[targetIdx] = {
        ...target,
        entries: upsertSubagentToolEntry(
          target.entries,
          {
            toolCallId: ev.toolCallId,
            toolName: ev.toolName,
            args: { ...ev.args },
            category: ev.category,
            status: "running",
            parentToolCallId: parentId
          },
          env.timestamp
        )
      };
      return next;
    }

    case "tool.updated": {
      if (!ev.parentToolCallId) {
        const existingIdx = runs.findIndex((r) => r.toolCallId === ev.toolCallId);
        if (existingIdx < 0 && ev.toolName !== "task") return runs;
        if (existingIdx >= 0) {
          const prev = runs[existingIdx]!;
          const mergedArgs = { ...prev.args, ...ev.args };
          const meta = extractSubagentMetaFromArgs(mergedArgs);
          const next = [...runs];
          next[existingIdx] = {
            ...prev,
            args: mergedArgs,
            subagentType: meta.subagentType || prev.subagentType,
            title: meta.title || prev.title,
            prompt: meta.prompt || prev.prompt
          };
          return next;
        }
        const meta = extractSubagentMetaFromArgs(ev.args);
        return [
          ...runs,
          {
            toolCallId: ev.toolCallId,
            ...(ev.messageId ? { messageId: ev.messageId } : {}),
            ...(env.runId ? { runId: env.runId } : {}),
            subagentType: meta.subagentType,
            title: meta.title,
            prompt: meta.prompt,
            args: { ...ev.args },
            status: "running",
            startedAt: env.timestamp,
            entries: []
          }
        ];
      }

      const parentId = ev.parentToolCallId;
      const parentIdx = runs.findIndex((r) => r.toolCallId === parentId);
      const baseRuns =
        parentIdx >= 0
          ? runs
          : [
              ...runs,
              createPlaceholderSubagentRun(parentId, env.timestamp, {
                messageId: ev.messageId,
                runId: env.runId
              })
            ];
      const targetIdx = parentIdx >= 0 ? parentIdx : baseRuns.length - 1;
      const target = baseRuns[targetIdx]!;
      const existingToolEntry = target.entries.find(
        (entry) => entry.kind === "tool" && entry.toolCall.toolCallId === ev.toolCallId
      );
      const next = [...baseRuns];
      next[targetIdx] = {
        ...target,
        entries: upsertSubagentToolEntry(
          target.entries,
          {
            toolCallId: ev.toolCallId,
            toolName:
              ev.toolName ??
              (existingToolEntry?.kind === "tool" ? existingToolEntry.toolCall.toolName : "tool"),
            args: { ...ev.args },
            category:
              existingToolEntry?.kind === "tool" ? existingToolEntry.toolCall.category : "system",
            status:
              existingToolEntry?.kind === "tool" ? existingToolEntry.toolCall.status : "running",
            parentToolCallId: parentId
          },
          env.timestamp
        )
      };
      return next;
    }

    case "tool.completed": {
      if (!ev.parentToolCallId) {
        const existingIdx = runs.findIndex((r) => r.toolCallId === ev.toolCallId);
        if (existingIdx < 0 && ev.toolName !== "task") return runs;
        const finalStatus: UiSubagentStatus = ev.isError ? "error" : "completed";
        if (existingIdx >= 0) {
          const prev = runs[existingIdx]!;
          const mergedArgs = ev.args ? { ...prev.args, ...ev.args } : prev.args;
          const meta = extractSubagentMetaFromArgs(mergedArgs);
          const next = [...runs];
          next[existingIdx] = {
            ...prev,
            args: mergedArgs,
            subagentType: meta.subagentType || prev.subagentType,
            title: meta.title || prev.title,
            prompt: meta.prompt || prev.prompt,
            status: finalStatus,
            completedAt: env.timestamp,
            durationMs: ev.durationMs,
            result: ev.result,
            isError: ev.isError,
            entries: settleRunningEntries(prev.entries, env.timestamp, ev.isError)
          };
          return next;
        }
        const meta = extractSubagentMetaFromArgs(ev.args);
        return [
          ...runs,
          {
            toolCallId: ev.toolCallId,
            ...(ev.messageId ? { messageId: ev.messageId } : {}),
            ...(env.runId ? { runId: env.runId } : {}),
            subagentType: meta.subagentType,
            title: meta.title,
            prompt: meta.prompt,
            args: { ...(ev.args ?? {}) },
            status: finalStatus,
            startedAt: env.timestamp,
            completedAt: env.timestamp,
            durationMs: ev.durationMs,
            result: ev.result,
            isError: ev.isError,
            entries: []
          }
        ];
      }

      const parentId = ev.parentToolCallId;
      const parentIdx = runs.findIndex((r) => r.toolCallId === parentId);
      const baseRuns =
        parentIdx >= 0
          ? runs
          : [
              ...runs,
              createPlaceholderSubagentRun(parentId, env.timestamp, {
                messageId: ev.messageId,
                runId: env.runId
              })
            ];
      const targetIdx = parentIdx >= 0 ? parentIdx : baseRuns.length - 1;
      const target = baseRuns[targetIdx]!;
      const existingToolEntry = target.entries.find(
        (entry) => entry.kind === "tool" && entry.toolCall.toolCallId === ev.toolCallId
      );
      const next = [...baseRuns];
      next[targetIdx] = {
        ...target,
        entries: upsertSubagentToolEntry(
          target.entries,
          {
            toolCallId: ev.toolCallId,
            toolName: ev.toolName,
            args: { ...(ev.args ?? {}) },
            category:
              existingToolEntry?.kind === "tool" ? existingToolEntry.toolCall.category : "system",
            result: ev.result,
            durationMs: ev.durationMs,
            isError: ev.isError,
            status: "complete",
            parentToolCallId: parentId
          },
          env.timestamp,
          env.timestamp
        )
      };
      return next;
    }

    case "subagent.delta": {
      if (!ev.delta) return runs;
      const parentId = ev.parentToolCallId;
      const parentIdx = runs.findIndex((r) => r.toolCallId === parentId);
      const baseRuns =
        parentIdx >= 0
          ? runs
          : [
              ...runs,
              createPlaceholderSubagentRun(parentId, env.timestamp, {
                messageId: ev.messageId,
                runId: env.runId
              })
            ];
      const targetIdx = parentIdx >= 0 ? parentIdx : baseRuns.length - 1;
      const target = baseRuns[targetIdx]!;
      const next = [...baseRuns];
      next[targetIdx] = {
        ...target,
        entries: appendSubagentTextEntry(
          target.entries,
          ev.channel,
          ev.delta,
          env.timestamp,
          env.seq,
          ev.stepKey
        )
      };
      return next;
    }

    case "error":
      return settleSubagentRunsOnStatus(runs, "error", env.timestamp);

    case "session.status":
      if (ev.status === "idle" || ev.status === "paused" || ev.status === "error") {
        return settleSubagentRunsOnStatus(runs, ev.status, env.timestamp);
      }
      return runs;

    default:
      return runs;
  }
}

/**
 * 从完整事件序列重建子代理运行列表（用于缓存降级恢复或历史回放）。
 * @author ding.shichen
 */
export function reconstructSubagentRunsFromEvents(
  events: readonly HarnessEventEnvelope[],
  fallbackStatus?: SessionStatus
): UiSubagentRun[] {
  let effective: HarnessEventEnvelope[] = [];
  for (const env of events) {
    if (env.event.type === "session.rewound") {
      const toSeq = env.event.toSeq;
      effective = effective.filter((item) => item.seq <= toSeq);
      continue;
    }
    effective.push(env);
  }
  let runs: UiSubagentRun[] = [];
  for (const env of effective) {
    runs = reduceSubagentRunsEvent(runs, env);
  }
  if (fallbackStatus === "idle" || fallbackStatus === "paused" || fallbackStatus === "error") {
    runs = settleSubagentRunsOnStatus(runs, fallbackStatus);
  }
  return runs;
}

/**
 * 统计子代理累计执行的内部工具步骤数。
 * @author ding.shichen
 */
export function getSubagentToolStepCount(run: Pick<UiSubagentRun, "entries">): number {
  let count = 0;
  for (const entry of run.entries) {
    if (entry.kind === "tool") count += 1;
  }
  return count;
}

/**
 * 获取子代理当前正在运行的最后一个子工具（若有）。
 * @author ding.shichen
 */
export function getSubagentRunningTool(
  run: Pick<UiSubagentRun, "entries">
): UiToolCallRecord | null {
  for (let i = run.entries.length - 1; i >= 0; i -= 1) {
    const entry = run.entries[i]!;
    if (entry.kind === "tool" && entry.toolCall.status === "running") {
      return entry.toolCall;
    }
  }
  return null;
}
