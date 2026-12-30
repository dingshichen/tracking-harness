import { AsyncLocalStorage } from "node:async_hooks";
import { ContextOverflowError } from "@langchain/core/errors";
import type { BaseChatModel } from "@langchain/core/language_models/chat_models";
import {
  AIMessage,
  HumanMessage,
  RemoveMessage,
  SystemMessage,
  ToolMessage,
  type BaseMessage
} from "@langchain/core/messages";
import { Command, REMOVE_ALL_MESSAGES } from "@langchain/langgraph";
import { summarizationMiddleware, createMiddleware } from "langchain";
import type { HarnessEvent } from "@tracking-harness/protocol";
import { createId } from "../utils/id.js";
import { estimateMessagesTokens, extractTextContent } from "../utils/tokens.js";

const DEFAULT_SUMMARY_PREFIX = "Here is a summary of the conversation to date:";
const MAX_SUMMARY_TOOL_ARG_VALUE_CHARS = 240;
const MAX_SUMMARY_TOOL_ARGS_CHARS = 600;
const CONTEXT_OVERFLOW_MESSAGE_RE =
  /context[_\s-]?length[_\s-]?exceeded|maximum context length|prompt is too long|input (?:is too long|tokens? exceed)|exceeds? (?:the )?(?:maximum )?(?:context|token) (?:window|limit|length)|too many tokens|context window exceeded/i;
const CONTEXT_OVERFLOW_NON_MATCH_RE =
  /quota[_\s-]?exceeded|insufficient[_\s-]?quota|unauthorized|invalid[_\s-]?api[_\s-]?key|rate[_\s-]?limit|too many requests/i;

interface SummaryInvokeTrackState {
  failed: boolean;
}

const summaryInvokeStorage = new AsyncLocalStorage<SummaryInvokeTrackState>();

function isSummaryMessage(msg: BaseMessage): boolean {
  return msg.additional_kwargs?.lc_source === "summarization";
}

function hasMessageToolCalls(msg: BaseMessage): msg is AIMessage {
  return (
    AIMessage.isInstance(msg) &&
    Array.isArray(msg.tool_calls) &&
    msg.tool_calls.length > 0
  );
}

function extractMessageToolCallIds(msg: AIMessage): Set<string> {
  const ids = new Set<string>();
  for (const tc of msg.tool_calls ?? []) {
    if (tc && typeof tc === "object" && typeof tc.id === "string" && tc.id) {
      ids.add(tc.id);
    }
  }
  return ids;
}

function isSafeCutoffPoint(messages: readonly BaseMessage[], cutoffIndex: number): boolean {
  if (cutoffIndex <= 0 || cutoffIndex >= messages.length) return true;
  // 绝不把切点落在 ToolMessage 上（否则保留段以孤立 ToolMessage 开头触发上游 HTTP 400）
  if (ToolMessage.isInstance(messages[cutoffIndex]!)) return false;

  // 基于完整消息序列检查所有早于 cutoffIndex 的 AIMessage.tool_calls 是否存在位于 cutoffIndex 及之后的配对 ToolMessage
  const priorToolCallIds = new Set<string>();
  for (let i = 0; i < cutoffIndex; i += 1) {
    const msg = messages[i]!;
    if (!hasMessageToolCalls(msg)) continue;
    for (const id of extractMessageToolCallIds(msg)) {
      priorToolCallIds.add(id);
    }
  }
  if (priorToolCallIds.size === 0) return true;

  for (let j = cutoffIndex; j < messages.length; j += 1) {
    const msg = messages[j]!;
    if (ToolMessage.isInstance(msg) && priorToolCallIds.has(msg.tool_call_id)) {
      return false;
    }
  }
  return true;
}

function findSafeCutoffPoint(messages: readonly BaseMessage[], cutoffIndex: number): number {
  if (cutoffIndex >= messages.length) return messages.length;
  if (cutoffIndex <= 0) return 0;
  if (isSafeCutoffPoint(messages, cutoffIndex)) return cutoffIndex;

  // 收集切点及之后出现的所有 ToolMessage 的 tool_call_id，向前定位最早跨切点的 AIMessage
  const trailingToolCallIds = new Set<string>();
  for (let j = cutoffIndex; j < messages.length; j += 1) {
    const msg = messages[j]!;
    if (ToolMessage.isInstance(msg) && msg.tool_call_id) {
      trailingToolCallIds.add(msg.tool_call_id);
    }
  }

  let earliestSplittingAi = -1;
  if (trailingToolCallIds.size > 0) {
    for (let i = 0; i < cutoffIndex; i += 1) {
      const msg = messages[i]!;
      if (!hasMessageToolCalls(msg)) continue;
      for (const id of extractMessageToolCallIds(msg)) {
        if (trailingToolCallIds.has(id)) {
          earliestSplittingAi = i;
          break;
        }
      }
      if (earliestSplittingAi >= 0) break;
    }
  }

  if (earliestSplittingAi >= 0) {
    for (let candidate = earliestSplittingAi; candidate >= 0; candidate -= 1) {
      if (isSafeCutoffPoint(messages, candidate)) {
        return candidate;
      }
    }
    return 0;
  }

  // 若切点落在历史中本身无对应 AIMessage 的孤立 ToolMessage 上，跳过连续 ToolMessage 到首个安全边界
  let idx = cutoffIndex;
  while (idx < messages.length && !isSafeCutoffPoint(messages, idx)) {
    idx += 1;
  }
  return idx;
}

/**
 * 校验消息序列是否严格满足 OpenAI / Anthropic / Gemini 的 `AIMessage(tool_calls)` / `ToolMessage` 配对约束：
 * 1) 对话首条消息不得为 `ToolMessage`；
 * 2) 每条 `ToolMessage` 必须紧随其对应 `AIMessage(tool_calls)` 的连续工具响应区块；
 * 3) 每条 `AIMessage.tool_calls` 中的每个 `id` 都必须有对应的 `ToolMessage` 应答，不存在悬空调用。
 *
 * @author ding.shichen
 */
export function hasValidToolMessagePairing(messages: readonly BaseMessage[]): boolean {
  const startIdx = messages.length > 0 && SystemMessage.isInstance(messages[0]) ? 1 : 0;
  let pendingCallIds: Set<string> | null = null;

  for (let i = startIdx; i < messages.length; i += 1) {
    const msg = messages[i]!;
    if (ToolMessage.isInstance(msg)) {
      if (!pendingCallIds || !msg.tool_call_id || !pendingCallIds.has(msg.tool_call_id)) {
        return false;
      }
      pendingCallIds.delete(msg.tool_call_id);
      if (pendingCallIds.size === 0) {
        pendingCallIds = null;
      }
      continue;
    }

    if (pendingCallIds && pendingCallIds.size > 0) {
      return false;
    }
    pendingCallIds = null;

    if (hasMessageToolCalls(msg)) {
      const ids = extractMessageToolCallIds(msg);
      if (ids.size > 0) {
        pendingCallIds = ids;
      }
    }
  }

  return !(pendingCallIds && pendingCallIds.size > 0);
}

function cloneAiMessageWithFilteredToolCalls(
  aiMsg: AIMessage,
  allowedToolCallIds: ReadonlySet<string>
): AIMessage {
  const originalCalls = Array.isArray(aiMsg.tool_calls) ? aiMsg.tool_calls : [];
  const keptCalls = originalCalls.filter(
    (tc) => typeof tc?.id === "string" && tc.id.length > 0 && allowedToolCallIds.has(tc.id)
  );
  if (keptCalls.length === originalCalls.length) {
    return aiMsg;
  }

  const droppedNames = originalCalls
    .filter((tc) => !(typeof tc?.id === "string" && tc.id.length > 0 && allowedToolCallIds.has(tc.id)))
    .map((tc) => (typeof tc?.name === "string" && tc.name.trim() ? tc.name.trim() : "tool"));

  const additional = aiMsg.additional_kwargs
    ? ({ ...aiMsg.additional_kwargs } as Record<string, unknown>)
    : {};
  delete additional.tool_calls;
  delete additional.__gemini_parts;
  delete additional.__openai_tool_call_extra_content;

  let nextContent = aiMsg.content;
  if (keptCalls.length === 0 && extractTextContent(aiMsg.content).trim().length === 0) {
    nextContent = `[已省略工具调用：${droppedNames.join("、")}]`;
  }

  return new AIMessage({
    content: nextContent,
    tool_calls: keptCalls,
    invalid_tool_calls: [],
    additional_kwargs: additional,
    response_metadata: aiMsg.response_metadata,
    ...(aiMsg.usage_metadata ? { usage_metadata: aiMsg.usage_metadata } : {}),
    ...(aiMsg.name !== undefined ? { name: aiMsg.name } : {}),
    ...(aiMsg.id !== undefined ? { id: aiMsg.id } : {})
  });
}

function sanitizeCompactedToolPairing(messages: readonly BaseMessage[]): BaseMessage[] {
  if (hasValidToolMessagePairing(messages)) {
    return [...messages];
  }

  const out: BaseMessage[] = [];
  const startIdx = messages.length > 0 && SystemMessage.isInstance(messages[0]) ? 1 : 0;
  if (startIdx === 1) {
    out.push(messages[0]!);
  }

  let i = startIdx;
  while (i < messages.length) {
    const msg = messages[i]!;
    if (ToolMessage.isInstance(msg)) {
      // 丢弃无前置 AIMessage 匹配的孤立 ToolMessage
      i += 1;
      continue;
    }

    if (hasMessageToolCalls(msg)) {
      const callIds = extractMessageToolCallIds(msg);
      const matchedTools: ToolMessage[] = [];
      const matchedIds = new Set<string>();
      let j = i + 1;
      while (j < messages.length && ToolMessage.isInstance(messages[j]!)) {
        const toolMsg = messages[j] as ToolMessage;
        if (toolMsg.tool_call_id && callIds.has(toolMsg.tool_call_id) && !matchedIds.has(toolMsg.tool_call_id)) {
          matchedTools.push(toolMsg);
          matchedIds.add(toolMsg.tool_call_id);
        }
        j += 1;
      }
      out.push(cloneAiMessageWithFilteredToolCalls(msg, matchedIds));
      out.push(...matchedTools);
      i = j;
      continue;
    }

    out.push(msg);
    i += 1;
  }

  return out;
}

/**
 * 复现 LangChain summarizationMiddleware 的 token 切点与工具调用对安全边界计算，
 * 用于在调用摘要模型之前识别“仅剩旧摘要”或“无实质可压缩前缀”的场景，防止每步死循环。
 * @author ding.shichen
 */
function findAutoCompactionCutoffIndex(
  messages: readonly BaseMessage[],
  keepTokens: number
): number {
  if (messages.length === 0) return 0;
  const targetTokenCount = Math.max(1, Math.floor(keepTokens));
  if (estimateMessagesTokens(messages) <= targetTokenCount) return 0;

  let left = 0;
  let right = messages.length;
  let cutoffCandidate = messages.length;
  const maxIterations = Math.floor(Math.log2(messages.length)) + 1;
  for (let i = 0; i < maxIterations; i += 1) {
    if (left >= right) break;
    const mid = Math.floor((left + right) / 2);
    if (estimateMessagesTokens(messages.slice(mid)) <= targetTokenCount) {
      cutoffCandidate = mid;
      right = mid;
    } else {
      left = mid + 1;
    }
  }
  if (cutoffCandidate === messages.length) cutoffCandidate = left;
  if (cutoffCandidate >= messages.length) {
    if (messages.length === 1) return 0;
    cutoffCandidate = messages.length - 1;
  }

  const safeCutoff = findSafeCutoffPoint(messages, cutoffCandidate);
  if (safeCutoff <= cutoffCandidate && isSafeCutoffPoint(messages, safeCutoff)) return safeCutoff;
  for (let i = cutoffCandidate - 1; i >= 0; i -= 1) {
    if (isSafeCutoffPoint(messages, i)) return i;
  }
  return 0;
}

function buildCompactionCandidateSignature(messages: readonly BaseMessage[]): string {
  return messages
    .map((msg) => {
      const type = typeof msg.getType === "function" ? msg.getType() : "unknown";
      const text = extractTextContent(msg.content);
      const tcCount = hasMessageToolCalls(msg) ? msg.tool_calls!.length : 0;
      return `${msg.id ?? ""}|${type}|${text.length}|${tcCount}|${text.slice(0, 64)}`;
    })
    .join("\n");
}

function extractSummaryBody(msg: BaseMessage): string {
  const full = extractTextContent(msg.content).trim();
  if (full.startsWith(DEFAULT_SUMMARY_PREFIX)) {
    return full.slice(DEFAULT_SUMMARY_PREFIX.length).trim();
  }
  return full;
}

/**
 * 判断模型异常（含多层 `MiddlewareError` / `cause` 包装链）是否属于可触发紧急上下文压缩恢复的上下文溢出错误。
 *
 * @author ding.shichen
 */
export function isContextOverflowError(err: unknown): boolean {
  const visited = new Set<unknown>();
  let current: unknown = err;
  for (let depth = 0; depth < 8 && current; depth += 1) {
    if (visited.has(current)) break;
    visited.add(current);
    if (ContextOverflowError.isInstance(current)) {
      return true;
    }
    if (typeof current === "object") {
      const rec = current as {
        name?: unknown;
        code?: unknown;
        type?: unknown;
        lc_error_code?: unknown;
        message?: unknown;
        error?: { code?: unknown; type?: unknown; message?: unknown };
        cause?: unknown;
      };
      if (
        rec.name === "ContextOverflowError" ||
        rec.lc_error_code === "CONTEXT_OVERFLOW" ||
        rec.code === "context_length_exceeded" ||
        rec.type === "context_length_exceeded" ||
        rec.error?.code === "context_length_exceeded" ||
        rec.error?.type === "context_length_exceeded"
      ) {
        return true;
      }
      const msg = [rec.message, rec.error?.message]
        .filter((v): v is string => typeof v === "string" && v.length > 0)
        .join(" ");
      if (msg && !CONTEXT_OVERFLOW_NON_MATCH_RE.test(msg) && CONTEXT_OVERFLOW_MESSAGE_RE.test(msg)) {
        return true;
      }
      current = rec.cause;
      continue;
    }
    if (typeof current === "string") {
      if (!CONTEXT_OVERFLOW_NON_MATCH_RE.test(current) && CONTEXT_OVERFLOW_MESSAGE_RE.test(current)) {
        return true;
      }
    }
    break;
  }
  return false;
}

function findOverflowCompactionCutoffIndex(
  messages: readonly BaseMessage[],
  keepTokens: number
): number {
  const byTokens = findAutoCompactionCutoffIndex(messages, keepTokens);
  if (byTokens > 0 && messages.slice(0, byTokens).some((msg) => !isSummaryMessage(msg))) {
    return byTokens;
  }
  for (let i = messages.length - 1; i >= 1; i -= 1) {
    if (isSafeCutoffPoint(messages, i) && messages.slice(0, i).some((msg) => !isSummaryMessage(msg))) {
      return i;
    }
  }
  return 0;
}

async function generateOverflowSummaryMessage(options: {
  model: BaseChatModel;
  messages: readonly BaseMessage[];
  trimTokensToSummarize: number;
}): Promise<{ summaryMessage: HumanMessage; summaryBody: string } | null> {
  const maxInputTokens = Math.max(512, options.trimTokensToSummarize);
  let messagesToSummarize = [...options.messages];
  if (estimateMessagesTokens(messagesToSummarize) > maxInputTokens) {
    const trimmed: BaseMessage[] = [];
    let runningTokens = 0;
    for (let i = messagesToSummarize.length - 1; i >= 0; i -= 1) {
      const msg = messagesToSummarize[i]!;
      const msgTokens = estimateMessagesTokens([msg]);
      if (trimmed.length > 0 && runningTokens + msgTokens > maxInputTokens) {
        break;
      }
      trimmed.unshift(msg);
      runningTokens += msgTokens;
    }
    messagesToSummarize = trimmed;
  }

  const formattedHistory = formatMessagesForCompactionSummary(messagesToSummarize);
  if (!formattedHistory.trim()) {
    return null;
  }

  const prompt = [
    "[Tracking Harness Context Overflow Recovery Compaction]",
    "The conversation exceeded the model's context window. Summarize the conversation history below into a concise continuation brief preserving core goals, established facts, modified files/symbols, key tool findings, and pending next steps. Respond ONLY with the summary.",
    `<messages>\n${formattedHistory}\n</messages>`
  ].join("\n\n");

  const invokeTrack: SummaryInvokeTrackState = { failed: false };
  let response: BaseMessage;
  try {
    response = await summaryInvokeStorage.run(invokeTrack, () =>
      options.model.invoke([new HumanMessage(prompt)], {
        metadata: { lc_source: "summarization" },
        tags: ["nostream"]
      })
    );
  } catch {
    return null;
  }

  if (invokeTrack.failed) {
    return null;
  }

  const summaryBody = extractTextContent(response.content).trim();
  if (isCompactionSummaryFailureText(summaryBody)) {
    return null;
  }

  const summaryMessage = new HumanMessage({
    content: `${DEFAULT_SUMMARY_PREFIX}\n\n${summaryBody}`,
    id: options.messages[0]?.id ?? createId("msg_sum"),
    additional_kwargs: {
      lc_source: "summarization"
    }
  });

  return { summaryMessage, summaryBody };
}

/**
 * 判断摘要正文是否为空或属于上游摘要模型失败占位文案（如 `"Error generating summary: ..."`）。
 * @author ding.shichen
 */
export function isCompactionSummaryFailureText(summaryBody: string): boolean {
  const trimmed = summaryBody.trim();
  if (!trimmed) return true;
  if (/^Error generating summary:/i.test(trimmed)) return true;
  if (
    trimmed === "Previous conversation was too long to summarize." ||
    trimmed === "No previous conversation history."
  ) {
    return true;
  }
  return false;
}

function wrapModelForSummaryFailureDetection(model: BaseChatModel): BaseChatModel {
  return new Proxy(model, {
    get(target, prop, receiver) {
      if (prop === "invoke") {
        return async (...args: Parameters<BaseChatModel["invoke"]>) => {
          try {
            return await target.invoke(...args);
          } catch (err) {
            const store = summaryInvokeStorage.getStore();
            if (store) {
              store.failed = true;
            }
            throw err;
          }
        };
      }
      const value = Reflect.get(target, prop, target);
      if (typeof value === "function") {
        return value.bind(target);
      }
      void receiver;
      return value;
    }
  });
}

function truncateToolArgValue(value: unknown, depth = 0): unknown {
  if (typeof value === "string") {
    return value.length > MAX_SUMMARY_TOOL_ARG_VALUE_CHARS
      ? `${value.slice(0, MAX_SUMMARY_TOOL_ARG_VALUE_CHARS)}…`
      : value;
  }
  if (value === null || typeof value !== "object") {
    return value;
  }
  if (depth >= 2) {
    return Array.isArray(value) ? `[Array(${value.length})]` : "[Object]";
  }
  if (Array.isArray(value)) {
    const sliced = value.slice(0, 8).map((item) => truncateToolArgValue(item, depth + 1));
    if (value.length > 8) {
      sliced.push(`…(+${value.length - 8})`);
    }
    return sliced;
  }
  const out: Record<string, unknown> = {};
  const entries = Object.entries(value as Record<string, unknown>);
  for (const [k, v] of entries.slice(0, 12)) {
    out[k] = truncateToolArgValue(v, depth + 1);
  }
  if (entries.length > 12) {
    out["…"] = `+${entries.length - 12} keys`;
  }
  return out;
}

function formatToolCallsForSummary(
  toolCalls: ReadonlyArray<{ name?: unknown; args?: unknown }>
): string {
  const parts: string[] = [];
  for (const tc of toolCalls) {
    const name = typeof tc.name === "string" && tc.name.trim() ? tc.name.trim() : "unknown_tool";
    let serializedArgs = "";
    if (tc.args !== undefined && tc.args !== null) {
      try {
        const compact = JSON.stringify(truncateToolArgValue(tc.args));
        if (compact && compact !== "{}") {
          serializedArgs =
            compact.length > MAX_SUMMARY_TOOL_ARGS_CHARS
              ? `${compact.slice(0, MAX_SUMMARY_TOOL_ARGS_CHARS)}…`
              : compact;
        }
      } catch {
        serializedArgs = String(tc.args).slice(0, MAX_SUMMARY_TOOL_ARGS_CHARS);
      }
    }
    parts.push(serializedArgs ? `${name}(${serializedArgs})` : `${name}()`);
  }
  return parts.join("; ");
}

/**
 * 序列化对话历史供手动压缩摘要模型消费，完整保留 `AIMessage.tool_calls` 的工具名与关键参数
 * 及 `ToolMessage` 的工具来源，避免 `getBufferString` 静默丢弃工具调用轨迹。
 * @author ding.shichen
 */
export function formatMessagesForCompactionSummary(messages: readonly BaseMessage[]): string {
  const lines: string[] = [];
  for (const msg of messages) {
    const type = typeof msg.getType === "function" ? msg.getType() : "generic";
    const text = extractTextContent(msg.content).trim();
    if (type === "human") {
      lines.push(`Human: ${text}`);
      continue;
    }
    if (type === "system") {
      lines.push(`System: ${text}`);
      continue;
    }
    if (type === "ai") {
      const toolCalls = hasMessageToolCalls(msg) ? msg.tool_calls! : [];
      if (toolCalls.length > 0) {
        const tcBlock = `[tool_calls: ${formatToolCallsForSummary(toolCalls)}]`;
        lines.push(text ? `AI: ${text}\n${tcBlock}` : `AI: ${tcBlock}`);
      } else {
        lines.push(`AI: ${text}`);
      }
      continue;
    }
    if (type === "tool") {
      const toolName =
        ToolMessage.isInstance(msg) && typeof msg.name === "string" && msg.name.trim()
          ? msg.name.trim()
          : undefined;
      lines.push(toolName ? `Tool(${toolName}): ${text}` : `Tool: ${text}`);
      continue;
    }
    lines.push(`${type}: ${text}`);
  }
  return lines.join("\n");
}

/** 自动压缩用的窗口、触发线和压缩后保留的消息预算。 */
export interface CompactionThresholds {
  totalWindowTokens: number;
  thresholdTokens: number;
  messageTriggerTokens: number;
  keepTokens: number;
}

/**
 * 根据模型上下文窗口、自动压缩阈值比例与静态系统开销，计算消息触发阈值与保留窗口大小。
 * @author ding.shichen
 */
export function computeCompactionThresholds(input: {
  totalTokens: number;
  autocompactThresholdRatio: number;
  staticOverheadTokens: number;
}): CompactionThresholds {
  const totalWindowTokens = Math.max(1024, input.totalTokens);
  const ratio = Math.min(0.95, Math.max(0.4, input.autocompactThresholdRatio));
  const thresholdTokens = Math.floor(totalWindowTokens * ratio);
  const messageTriggerTokens = Math.max(64, thresholdTokens - input.staticOverheadTokens);
  const keepTokens = Math.max(
    64,
    Math.min(Math.floor(messageTriggerTokens * 0.35), Math.floor(totalWindowTokens * 0.2))
  );
  return {
    totalWindowTokens,
    thresholdTokens,
    messageTriggerTokens,
    keepTokens
  };
}

/** 自动压缩中间件需要的模型、窗口大小、静态开销和事件出口。 */
export interface AutoCompactionMiddlewareOptions {
  model: BaseChatModel;
  totalTokens: number;
  autocompactThresholdRatio: number;
  staticOverheadTokens: number;
  emit: (event: HarnessEvent) => void;
  /**
   * 是否在同名的 `SummarizationMiddleware` 上挂载 `wrapModelCall` 紧急溢出恢复，默认 `true`。
   * 与 `createDeepAgent` + `modelFallbackMiddleware` 配合使用时，应设为 `false` 并将独立的
   * `createContextOverflowRecoveryMiddleware` 放在 `modelFallbackMiddleware` 之后，避免 DeepAgents
   * 槽位原地合并反转外内执行序。
   */
  enableOverflowRecovery?: boolean;
}

export interface PreCompactionPreviewItem {
  role: "user" | "assistant";
  preview: string;
  tokens: number;
}

/**
 * 为即将被压缩归约的历史消息生成轻量压缩前摘要清单，供前端「查看压缩前摘要」使用。
 * @author ding.shichen
 */
export function buildPreCompactionPreviewItems(
  messages: readonly BaseMessage[],
  maxItems = 12
): PreCompactionPreviewItem[] {
  const items: PreCompactionPreviewItem[] = [];
  for (const msg of messages) {
    const type = typeof msg.getType === "function" ? msg.getType() : "generic";
    if (type !== "human" && type !== "ai") continue;
    const text = extractTextContent(msg.content).replace(/\s+/g, " ").trim();
    if (!text) continue;
    items.push({
      role: type === "human" ? "user" : "assistant",
      preview: text.length > 120 ? `${text.slice(0, 120)}…` : text,
      tokens: estimateMessagesTokens([msg])
    });
    if (items.length >= maxItems) break;
  }
  return items;
}

function createOverflowRecoveryWrapModelCall(
  options: AutoCompactionMiddlewareOptions,
  thresholds: CompactionThresholds,
  fallbackModel: BaseChatModel,
  onCompacted?: () => void
) {
  return async (
    request: { model?: unknown; messages?: BaseMessage[]; [key: string]: unknown },
    handler: (req: never) => Promise<unknown>
  ) => {
    try {
      return await handler(request as never);
    } catch (overflowErr) {
      if (!isContextOverflowError(overflowErr)) {
        throw overflowErr;
      }

      const rawMessages = Array.isArray(request?.messages) ? request.messages : [];
      if (rawMessages.length === 0) {
        throw overflowErr;
      }

      const systemPrefix = SystemMessage.isInstance(rawMessages[0]) ? rawMessages[0] : undefined;
      const conversationMessages = systemPrefix ? rawMessages.slice(1) : rawMessages;

      // 不可压缩历史（仅剩单条消息或全部已是旧摘要）：保持旧检查点不动，直接透传溢出错误
      if (
        conversationMessages.length <= 1 ||
        conversationMessages.every((msg) => isSummaryMessage(msg))
      ) {
        throw overflowErr;
      }

      const prevMessageTokens = estimateMessagesTokens(rawMessages);
      const emergencyKeepTokens = Math.min(
        thresholds.keepTokens,
        Math.max(1, Math.floor(prevMessageTokens * 0.25))
      );
      const firstCutoff = findOverflowCompactionCutoffIndex(
        conversationMessages,
        emergencyKeepTokens
      );

      const plans: Array<{ candidate: BaseMessage[]; preserved: BaseMessage[] }> = [];
      if (firstCutoff > 0) {
        const firstCandidate = conversationMessages.slice(0, firstCutoff);
        if (firstCandidate.some((msg) => !isSummaryMessage(msg))) {
          plans.push({
            candidate: firstCandidate,
            preserved: conversationMessages.slice(firstCutoff)
          });
        }
      }
      const hasPriorSummary = conversationMessages.some((msg) => isSummaryMessage(msg));
      const hasNonSummary = conversationMessages.some((msg) => !isSummaryMessage(msg));
      if (
        hasNonSummary &&
        ((plans.length > 0 && plans[plans.length - 1]!.preserved.length > 0) ||
          (plans.length === 0 && hasPriorSummary))
      ) {
        plans.push({
          candidate: conversationMessages,
          preserved: []
        });
      }

      if (plans.length === 0) {
        throw overflowErr;
      }

      // 优先使用当前请求实际生效的模型（request.model）生成摘要，
      // 避免主模型 503/429 后切到备用模型再溢出时误调已故障的主模型。
      const activeSummaryModel =
        request?.model && typeof (request.model as BaseChatModel).invoke === "function"
          ? wrapModelForSummaryFailureDetection(request.model as BaseChatModel)
          : fallbackModel;

      let lastOverflowError: unknown = overflowErr;
      for (const plan of plans) {
        const summaryResult = await generateOverflowSummaryMessage({
          model: activeSummaryModel,
          messages: plan.candidate,
          trimTokensToSummarize: Math.max(
            2000,
            Math.min(
              Math.floor(thresholds.totalWindowTokens * 0.5),
              Math.max(2000, Math.floor(prevMessageTokens * 0.8))
            )
          )
        });
        if (!summaryResult) {
          // 摘要生成失败或返回失败占位文本：保护旧检查点且不发 context.compacted
          throw lastOverflowError;
        }

        const rawNextMessages = systemPrefix
          ? [systemPrefix, summaryResult.summaryMessage, ...plan.preserved]
          : [summaryResult.summaryMessage, ...plan.preserved];
        const nextMessages = sanitizeCompactedToolPairing(rawNextMessages);

        try {
          const retryResponse = await handler({
            ...request,
            messages: nextMessages
          } as never);

          const beforeTokens = prevMessageTokens + options.staticOverheadTokens;
          const afterTokens = estimateMessagesTokens(nextMessages) + options.staticOverheadTokens;
          const preservedCount = Math.max(0, nextMessages.length - (systemPrefix ? 2 : 1));
          const summarizedCount = Math.max(1, plan.candidate.length);
          const preCompactionItems = buildPreCompactionPreviewItems(plan.candidate);

          onCompacted?.();
          options.emit({
            type: "context.compacted",
            trigger: "auto",
            beforeTokens,
            afterTokens,
            summarizedCount,
            preservedCount,
            summaryPreview: summaryResult.summaryBody.slice(0, 200) || undefined,
            ...(preCompactionItems.length > 0 ? { preCompactionItems } : {})
          });

          const updateMessages = AIMessage.isInstance(retryResponse)
            ? [new RemoveMessage({ id: REMOVE_ALL_MESSAGES }), ...nextMessages, retryResponse]
            : [new RemoveMessage({ id: REMOVE_ALL_MESSAGES }), ...nextMessages];

          return new Command({
            update: {
              messages: updateMessages
            }
          });
        } catch (retryErr) {
          if (!isContextOverflowError(retryErr)) {
            throw retryErr;
          }
          lastOverflowError = retryErr;
        }
      }

      throw lastOverflowError;
    }
  };
}

/**
 * 独立的紧急上下文溢出恢复中间件（非 `SummarizationMiddleware` 同名槽位）。
 * 在 `createDeepAgent` 装配中放置于 `modelFallbackMiddleware` 之后、`CacheBreakpointMiddleware` 之前，
 * 确保主模型及每个备用模型发生 `ContextOverflowError` 时优先在当前 `request.model` 上执行压缩恢复，
 * 仅在压缩恢复无法挽回时才冒泡给外层 `modelFallbackMiddleware` 切换备用模型。
 *
 * @author ding.shichen
 */
export function createContextOverflowRecoveryMiddleware(
  options: AutoCompactionMiddlewareOptions
) {
  const thresholds = computeCompactionThresholds({
    totalTokens: options.totalTokens,
    autocompactThresholdRatio: options.autocompactThresholdRatio,
    staticOverheadTokens: options.staticOverheadTokens
  });
  const guardedModel = wrapModelForSummaryFailureDetection(options.model);
  const wrapModelCall = createOverflowRecoveryWrapModelCall(options, thresholds, guardedModel);

  return createMiddleware({
    name: "ContextOverflowRecoveryMiddleware",
    wrapModelCall: wrapModelCall as never
  });
}

/**
 * 基于 LangChain summarizationMiddleware 封装自动上下文摘要压缩中间件，
 * 并利用同名的 `SummarizationMiddleware` 槽位替换 Deep Agents 内置默认配置，
 * 使 `autocompactThresholdRatio` 真实生效并实时发射 `context.compacted` 事件。
 * @author ding.shichen
 */
export function createAutoCompactionMiddleware(options: AutoCompactionMiddlewareOptions) {
  const thresholds = computeCompactionThresholds({
    totalTokens: options.totalTokens,
    autocompactThresholdRatio: options.autocompactThresholdRatio,
    staticOverheadTokens: options.staticOverheadTokens
  });

  const guardedModel = wrapModelForSummaryFailureDetection(options.model);
  const baseMiddleware = summarizationMiddleware({
    model: guardedModel,
    trigger: { tokens: thresholds.messageTriggerTokens },
    keep: { tokens: thresholds.keepTokens },
    tokenCounter: estimateMessagesTokens,
    trimTokensToSummarize: Math.max(4000, Math.floor(thresholds.totalWindowTokens * 0.5))
  });

  const skippedNoGainSignatures = new Set<string>();
  const innerHook = baseMiddleware.beforeModel;
  if (typeof innerHook === "function") {
    baseMiddleware.beforeModel = (async (state, runtime) => {
      const prevMessages = Array.isArray(state?.messages) ? state.messages : [];
      if (prevMessages.length === 0) {
        return undefined;
      }

      const prevMessageTokens = estimateMessagesTokens(prevMessages);
      if (prevMessageTokens < thresholds.messageTriggerTokens) {
        return undefined;
      }

      const conversationMessages =
        SystemMessage.isInstance(prevMessages[0]) ? prevMessages.slice(1) : prevMessages;
      const cutoffIndex = findAutoCompactionCutoffIndex(
        conversationMessages,
        thresholds.keepTokens
      );
      if (cutoffIndex <= 0) {
        return undefined;
      }

      const candidateToSummarize = conversationMessages.slice(0, cutoffIndex);
      // 切点前若仅剩旧摘要消息（无任何新增可压缩历史），直接跳过避免每步重复调用摘要模型死循环
      if (
        candidateToSummarize.length === 0 ||
        candidateToSummarize.every((msg) => isSummaryMessage(msg))
      ) {
        return undefined;
      }

      const candidateSignature = buildCompactionCandidateSignature(candidateToSummarize);
      if (skippedNoGainSignatures.has(candidateSignature)) {
        return undefined;
      }

      const invokeTrack: SummaryInvokeTrackState = { failed: false };
      let result: Awaited<ReturnType<typeof innerHook>>;
      try {
        result = await summaryInvokeStorage.run(invokeTrack, () => innerHook(state, runtime));
      } catch {
        return undefined;
      }

      if (invokeTrack.failed) {
        return undefined;
      }

      if (
        !result ||
        typeof result !== "object" ||
        !("messages" in result) ||
        !Array.isArray(result.messages)
      ) {
        return undefined;
      }

      const nextMessages = result.messages.filter(
        (m): m is BaseMessage =>
          !(m instanceof RemoveMessage) &&
          (typeof m?.getType === "function" ? m.getType() !== "remove" : true)
      );
      if (nextMessages.length === 0) {
        return undefined;
      }

      // 防御上游 summarizationMiddleware 固定搜索半径切出孤立 ToolMessage 或悬空 tool_calls
      if (!hasValidToolMessagePairing(nextMessages)) {
        return undefined;
      }

      const summaryMsg = nextMessages.find((m) => isSummaryMessage(m));
      if (!summaryMsg) {
        return undefined;
      }

      const summaryBody = extractSummaryBody(summaryMsg);
      if (isCompactionSummaryFailureText(summaryBody)) {
        // 拦截上游摘要失败结果（如 "Error generating summary: ..."），绝不覆盖检查点、绝不广播成功事件
        return undefined;
      }

      const beforeTokens = prevMessageTokens + options.staticOverheadTokens;
      const afterTokens = estimateMessagesTokens(nextMessages) + options.staticOverheadTokens;
      if (afterTokens >= beforeTokens) {
        // 无净压缩收益时跳过覆盖并记住当前前缀签名退避，防止大工具输出每步死循环空耗 Token
        skippedNoGainSignatures.add(candidateSignature);
        return undefined;
      }

      skippedNoGainSignatures.clear();
      const preservedCount = Math.max(0, nextMessages.length - 1);
      const summarizedCount = Math.max(1, prevMessages.length - preservedCount);
      const preCompactionItems = buildPreCompactionPreviewItems(candidateToSummarize);
      options.emit({
        type: "context.compacted",
        trigger: "auto",
        beforeTokens,
        afterTokens,
        summarizedCount,
        preservedCount,
        summaryPreview: summaryBody.slice(0, 200) || undefined,
        ...(preCompactionItems.length > 0 ? { preCompactionItems } : {})
      });
      return result;
    }) as typeof innerHook;
  }

  if (options.enableOverflowRecovery !== false) {
    baseMiddleware.wrapModelCall = createOverflowRecoveryWrapModelCall(
      options,
      thresholds,
      guardedModel,
      () => {
        skippedNoGainSignatures.clear();
      }
    ) as unknown as typeof baseMiddleware.wrapModelCall;
  }

  return baseMiddleware;
}

/**
 * 手动将现有对话历史摘要化为上下文摘要消息（支持保留可选焦点指令、固定消息、固定资产及排除低价值工具输出）。
 * @author ding.shichen
 */
export async function compactConversationMessages(options: {
  messages: BaseMessage[];
  model: BaseChatModel;
  focus?: string;
  pinnedMessageIds?: readonly string[];
  excludedToolCallIds?: readonly string[];
  pinnedAssets?: readonly string[];
  trimTokensToSummarize?: number;
}): Promise<{
  compacted: boolean;
  messages: BaseMessage[];
  summarizedMessages: number;
  preservedMessages: number;
  summaryPreview?: string;
  preCompactionItems?: PreCompactionPreviewItem[];
}> {
  const systemPrompt =
    options.messages.length > 0 && SystemMessage.isInstance(options.messages[0])
      ? options.messages[0]
      : undefined;
  const conversationMessages = systemPrompt
    ? options.messages.slice(1)
    : [...options.messages];

  if (conversationMessages.length === 0) {
    return {
      compacted: false,
      messages: options.messages,
      summarizedMessages: 0,
      preservedMessages: 0
    };
  }

  const pinnedIdSet = new Set(
    (options.pinnedMessageIds ?? []).map((id) => id.trim()).filter(Boolean)
  );
  const excludedToolIdSet = new Set(
    (options.excludedToolCallIds ?? []).map((id) => id.trim()).filter(Boolean)
  );
  const pinnedAssetNames = (options.pinnedAssets ?? []).map((a) => a.trim()).filter(Boolean);

  const focusParts: string[] = [];
  if (options.focus?.trim()) focusParts.push(options.focus.trim());
  if (pinnedAssetNames.length > 0) {
    focusParts.push(`必须保留以下已固定文件/规则/工具上下文：${pinnedAssetNames.join("、")}`);
  }
  const focusTrimmed = focusParts.join("；");

  const isAlreadySingleSummary =
    conversationMessages.length === 1 &&
    conversationMessages[0]?.additional_kwargs?.lc_source === "summarization";
  if (isAlreadySingleSummary && !focusTrimmed && excludedToolIdSet.size === 0) {
    return {
      compacted: false,
      messages: options.messages,
      summarizedMessages: 0,
      preservedMessages: 1
    };
  }

  // 建立工具调用配对索引，确保手动压缩后的固定消息序列严格维持 AIMessage(tool_calls) ↔ ToolMessage 完整闭环
  const aiIndexByToolCallId = new Map<string, number>();
  for (let i = 0; i < conversationMessages.length; i += 1) {
    const msg = conversationMessages[i]!;
    if (hasMessageToolCalls(msg)) {
      for (const id of extractMessageToolCallIds(msg)) {
        aiIndexByToolCallId.set(id, i);
      }
    }
  }

  const getMessageLookupId = (msg: BaseMessage): string =>
    (typeof msg.id === "string" && msg.id) ||
    (typeof msg.additional_kwargs?.messageId === "string"
      ? (msg.additional_kwargs.messageId as string)
      : "");

  const excludedIndices = new Set<number>();
  const pinnedIndices = new Set<number>();

  for (let i = 0; i < conversationMessages.length; i += 1) {
    const msg = conversationMessages[i]!;
    if (
      excludedToolIdSet.size > 0 &&
      ToolMessage.isInstance(msg) &&
      typeof msg.tool_call_id === "string" &&
      excludedToolIdSet.has(msg.tool_call_id)
    ) {
      excludedIndices.add(i);
      continue;
    }
    const msgId = getMessageLookupId(msg);
    if (msgId && pinnedIdSet.has(msgId)) {
      pinnedIndices.add(i);
    }
  }

  // 闭环规则 A：若固定了某条 ToolMessage，自动连带保留其对应的 AIMessage；
  // 若该 ToolMessage 在历史中本身就无对应 AIMessage（孤立），则不以裸 ToolMessage 固定，转入摘要候选。
  for (const idx of Array.from(pinnedIndices)) {
    const msg = conversationMessages[idx]!;
    if (!ToolMessage.isInstance(msg)) continue;
    const parentAiIdx =
      typeof msg.tool_call_id === "string" ? aiIndexByToolCallId.get(msg.tool_call_id) : undefined;
    if (parentAiIdx !== undefined && !excludedIndices.has(parentAiIdx)) {
      pinnedIndices.add(parentAiIdx);
    } else {
      pinnedIndices.delete(idx);
    }
  }

  // 按所属 AIMessage 归组已固定的 ToolMessage，既保证紧邻配对顺序，也便于从 AIMessage 中剔除未固定/已排除的悬空 tool_calls
  const pinnedToolIndicesByAi = new Map<number, number[]>();
  const pinnedToolCallIdsByAi = new Map<number, Set<string>>();
  for (let i = 0; i < conversationMessages.length; i += 1) {
    if (!pinnedIndices.has(i)) continue;
    const msg = conversationMessages[i]!;
    if (!ToolMessage.isInstance(msg)) continue;
    const parentAiIdx = aiIndexByToolCallId.get(msg.tool_call_id);
    if (parentAiIdx === undefined || !pinnedIndices.has(parentAiIdx)) continue;
    let list = pinnedToolIndicesByAi.get(parentAiIdx);
    if (!list) {
      list = [];
      pinnedToolIndicesByAi.set(parentAiIdx, list);
    }
    list.push(i);
    let idSet = pinnedToolCallIdsByAi.get(parentAiIdx);
    if (!idSet) {
      idSet = new Set<string>();
      pinnedToolCallIdsByAi.set(parentAiIdx, idSet);
    }
    idSet.add(msg.tool_call_id);
  }

  const pinnedMessages: BaseMessage[] = [];
  const candidateMessages: BaseMessage[] = [];
  const emittedPinnedIndices = new Set<number>();

  for (let i = 0; i < conversationMessages.length; i += 1) {
    if (excludedIndices.has(i)) continue;
    const msg = conversationMessages[i]!;
    if (pinnedIndices.has(i)) {
      if (emittedPinnedIndices.has(i)) continue;
      if (ToolMessage.isInstance(msg)) {
        // 已归入其父 AIMessage 紧邻输出
        continue;
      }
      emittedPinnedIndices.add(i);
      if (hasMessageToolCalls(msg)) {
        const allowedIds = pinnedToolCallIdsByAi.get(i) ?? new Set<string>();
        pinnedMessages.push(cloneAiMessageWithFilteredToolCalls(msg, allowedIds));
        const childToolIndices = pinnedToolIndicesByAi.get(i) ?? [];
        for (const toolIdx of childToolIndices) {
          emittedPinnedIndices.add(toolIdx);
          pinnedMessages.push(conversationMessages[toolIdx]!);
        }
      } else {
        pinnedMessages.push(msg);
      }
    } else {
      candidateMessages.push(msg);
    }
  }

  if (candidateMessages.length === 0) {
    return {
      compacted: false,
      messages: options.messages,
      summarizedMessages: 0,
      preservedMessages: pinnedMessages.length
    };
  }

  const maxSummaryInputTokens = options.trimTokensToSummarize ?? 16_000;
  let messagesToSummarize = candidateMessages;
  if (estimateMessagesTokens(candidateMessages) > maxSummaryInputTokens) {
    const trimmed: BaseMessage[] = [];
    let runningTokens = 0;
    for (let i = candidateMessages.length - 1; i >= 0; i--) {
      const msg = candidateMessages[i]!;
      const msgTokens = estimateMessagesTokens([msg]);
      if (trimmed.length > 0 && runningTokens + msgTokens > maxSummaryInputTokens) {
        break;
      }
      trimmed.unshift(msg);
      runningTokens += msgTokens;
    }
    messagesToSummarize = trimmed;
  }

  const preCompactionItems = buildPreCompactionPreviewItems(candidateMessages);
  const formattedHistory = formatMessagesForCompactionSummary(messagesToSummarize);
  const focusBlock = focusTrimmed
    ? `\n<compaction_focus>\nPrioritize and retain key facts, decisions, code identifiers, and constraints related to: ${focusTrimmed}\n</compaction_focus>`
    : "";

  const prompt = [
    "[Tracking Harness Manual Compaction]",
    "Summarize the conversation history below into a concise, structured continuation brief so the assistant can continue seamlessly without losing critical context.",
    "Include core goals, established facts, modified files/symbols, key tool findings, and pending next steps. Respond ONLY with the summary.",
    focusBlock,
    `<messages>\n${formattedHistory}\n</messages>`
  ]
    .filter(Boolean)
    .join("\n\n");

  const response = await options.model.invoke([new HumanMessage(prompt)], {
    metadata: { lc_source: "summarization" },
    tags: ["nostream"]
  });

  const summaryBody = extractTextContent(response.content).trim();
  if (isCompactionSummaryFailureText(summaryBody)) {
    throw new Error("Failed to generate conversation summary during compaction.");
  }

  const summaryMessage = new HumanMessage({
    content: `Here is a summary of the conversation to date:\n\n${summaryBody}`,
    id: candidateMessages[0]?.id ?? createId("msg_sum"),
    additional_kwargs: {
      lc_source: "summarization",
      ...(focusTrimmed ? { compaction_focus: focusTrimmed } : {})
    }
  });

  const rawNextMessages = systemPrompt
    ? [systemPrompt, summaryMessage, ...pinnedMessages]
    : [summaryMessage, ...pinnedMessages];
  const nextMessages = sanitizeCompactedToolPairing(rawNextMessages);
  const finalPreservedCount = Math.max(0, nextMessages.length - (systemPrompt ? 2 : 1));
  return {
    compacted: true,
    messages: nextMessages,
    summarizedMessages: candidateMessages.length,
    preservedMessages: finalPreservedCount,
    summaryPreview: summaryBody.slice(0, 200),
    ...(preCompactionItems.length > 0 ? { preCompactionItems } : {})
  };
}
