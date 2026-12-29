import type { ContextSnapshot } from "@tracking-harness/protocol";
import type { UiChatMessage } from "../store/types.js";
import { deriveContextMetrics } from "./context-metrics.js";

export interface CompactionCandidateMessage {
  messageId: string;
  role: "user" | "assistant";
  preview: string;
  estimatedTokens: number;
  pinned: boolean;
  willCompact: boolean;
  createdAt: string;
}

export interface ContextToolOutputItem {
  toolCallId: string;
  messageId: string;
  toolName: string;
  preview: string;
  estimatedTokens: number;
  isLowValue: boolean;
  pinned: boolean;
  excluded: boolean;
}

export interface CompactionManagementPlan {
  messages: CompactionCandidateMessage[];
  candidateMessages: CompactionCandidateMessage[];
  toolOutputs: ContextToolOutputItem[];
  lowValueToolOutputs: ContextToolOutputItem[];
  pinnedMessageCount: number;
  pinnedToolCount: number;
  excludedToolCount: number;
  excludedSavedTokens: number;
  estimatedSummaryTokens: number;
  estimatedFreedTokens: number;
  projectedUsedTokens: number;
  projectedUsedPercent: number;
}

const LOW_VALUE_TOOL_NAME_RE =
  /(?:ls|list|glob|grep|find|search|read_file|cat|bash|execute|shell|terminal)/i;

/**
 * 轻量中英文 Token 估算，用于在压缩前预估单条消息和工具输出的预算占用。
 * @author ding.shichen
 */
export function estimateCompactPreviewTokens(text?: string): number {
  const cleaned = (text ?? "").trim();
  if (!cleaned) return 0;
  let cjkCount = 0;
  for (let i = 0; i < cleaned.length; i += 1) {
    const code = cleaned.charCodeAt(i);
    if (code >= 0x3400 && code <= 0x9fff) cjkCount += 1;
  }
  const otherCount = cleaned.length - cjkCount;
  return Math.max(1, Math.ceil(cjkCount * 0.75 + otherCount / 3.8));
}

function makeShortPreview(raw: string, maxLen = 72): string {
  const normalized = raw.replace(/\s+/g, " ").trim();
  if (!normalized) return "（无文本内容）";
  return normalized.length > maxLen ? `${normalized.slice(0, maxLen)}…` : normalized;
}

/**
 * 基于当前会话消息、上下文快照与用户的固定/排除选择，计算下一次压缩候选清单、
 * 预计释放 Token、低价值工具输出列表及排除后的预算变化。
 * @author ding.shichen
 */
export function buildCompactionManagementPlan(input: {
  messages: readonly UiChatMessage[];
  contextSnapshot?: ContextSnapshot | null;
  pinnedMessageIds: readonly string[];
  excludedToolCallIds: readonly string[];
  pinnedToolCallIds?: readonly string[];
  preserveRecentCount?: number;
}): CompactionManagementPlan {
  const pinnedMsgSet = new Set(input.pinnedMessageIds);
  const excludedToolSet = new Set(input.excludedToolCallIds);
  const pinnedToolSet = new Set(input.pinnedToolCallIds ?? []);
  const preserveRecentCount = input.preserveRecentCount ?? 2;
  const visibleMessages = input.messages.filter((m) => !m.isNotice);
  const compactCutoff = Math.max(0, visibleMessages.length - preserveRecentCount);

  const toolOutputs: ContextToolOutputItem[] = [];
  const candidateRows: CompactionCandidateMessage[] = [];

  visibleMessages.forEach((msg, index) => {
    let toolTokensInMsg = 0;
    for (const tc of msg.toolCalls) {
      const outputText = tc.result ?? "";
      const argsText = tc.args ? JSON.stringify(tc.args) : "";
      const tcTokens = estimateCompactPreviewTokens(outputText || argsText);
      const excluded = excludedToolSet.has(tc.toolCallId);
      const pinned = pinnedToolSet.has(tc.toolCallId) && !excluded;
      if (!excluded) {
        toolTokensInMsg += tcTokens;
      }
      const isLowValue =
        tcTokens >= 180 ||
        (LOW_VALUE_TOOL_NAME_RE.test(tc.toolName) && tcTokens >= 80);
      toolOutputs.push({
        toolCallId: tc.toolCallId,
        messageId: msg.id,
        toolName: tc.toolName,
        preview: makeShortPreview(outputText || argsText || tc.toolName, 64),
        estimatedTokens: tcTokens,
        isLowValue,
        pinned,
        excluded
      });
    }

    const baseText = [msg.text, msg.reasoning].filter(Boolean).join("\n");
    const attachmentTokens = (msg.attachments?.length ?? 0) * 32;
    const msgTokens = Math.max(
      1,
      estimateCompactPreviewTokens(baseText) + toolTokensInMsg + attachmentTokens
    );
    const pinned = pinnedMsgSet.has(msg.id);
    const inCompactWindow =
      visibleMessages.length <= preserveRecentCount ? true : index < compactCutoff;
    const willCompact = !pinned && inCompactWindow;

    candidateRows.push({
      messageId: msg.id,
      role: msg.role,
      preview: makeShortPreview(msg.text || msg.toolCalls[0]?.toolName || "工具调用回合", 68),
      estimatedTokens: msgTokens,
      pinned,
      willCompact,
      createdAt: msg.createdAt
    });
  });

  toolOutputs.sort((a, b) => b.estimatedTokens - a.estimatedTokens);
  const lowValueToolOutputs = toolOutputs.filter((t) => t.isLowValue);
  const candidateMessages = candidateRows.filter((m) => m.willCompact);
  const candidateRawTokens = candidateMessages.reduce((sum, m) => sum + m.estimatedTokens, 0);
  const excludedSavedTokens = toolOutputs
    .filter((t) => t.excluded)
    .reduce((sum, t) => sum + t.estimatedTokens, 0);

  const estimatedSummaryTokens =
    candidateMessages.length > 0
      ? Math.min(Math.max(80, Math.round(candidateRawTokens * 0.22)), Math.max(80, candidateRawTokens))
      : 0;
  const compactionNetGain = Math.max(0, candidateRawTokens - estimatedSummaryTokens);
  const estimatedFreedTokens = compactionNetGain + excludedSavedTokens;

  const metrics = deriveContextMetrics(input.contextSnapshot);
  const baselineUsed = metrics.usedTokens > 0 ? metrics.usedTokens : candidateRawTokens + excludedSavedTokens;
  const projectedUsedTokens = Math.max(0, baselineUsed - estimatedFreedTokens);
  const projectedUsedPercent =
    metrics.totalTokens > 0
      ? Number(((projectedUsedTokens / metrics.totalTokens) * 100).toFixed(1))
      : 0;

  return {
    messages: candidateRows,
    candidateMessages,
    toolOutputs,
    lowValueToolOutputs,
    pinnedMessageCount: candidateRows.filter((m) => m.pinned).length,
    pinnedToolCount: toolOutputs.filter((t) => t.pinned).length,
    excludedToolCount: toolOutputs.filter((t) => t.excluded).length,
    excludedSavedTokens,
    estimatedSummaryTokens,
    estimatedFreedTokens,
    projectedUsedTokens,
    projectedUsedPercent
  };
}
