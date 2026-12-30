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
import { summarizationMiddleware } from "langchain";
import type { HarnessEvent } from "@tracking-harness/protocol";
import { createId } from "../utils/id.js";
import { estimateMessagesTokens, extractTextContent } from "../utils/tokens.js";

const DEFAULT_SUMMARY_PREFIX = "Here is a summary of the conversation to date:";
const SEARCH_RANGE_FOR_TOOL_PAIRS = 5;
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

function cutoffSeparatesToolPair(
  messages: readonly BaseMessage[],
  aiMessageIndex: number,
  cutoffIndex: number,
  toolCallIds: Set<string>
): boolean {
  for (let j = aiMessageIndex + 1; j < messages.length; j += 1) {
    const message = messages[j]!;
    if (ToolMessage.isInstance(message) && toolCallIds.has(message.tool_call_id)) {
      if (aiMessageIndex < cutoffIndex !== j < cutoffIndex) {
        return true;
      }
    }
  }
  return false;
}

function isSafeCutoffPoint(messages: readonly BaseMessage[], cutoffIndex: number): boolean {
  if (cutoffIndex >= messages.length) return true;
  if (hasMessageToolCalls(messages[cutoffIndex]!)) return false;
  const searchStart = Math.max(0, cutoffIndex - SEARCH_RANGE_FOR_TOOL_PAIRS);
  const searchEnd = Math.min(messages.length, cutoffIndex + SEARCH_RANGE_FOR_TOOL_PAIRS);
  for (let i = searchStart; i < searchEnd; i += 1) {
    const msg = messages[i]!;
    if (!hasMessageToolCalls(msg)) continue;
    const toolCallIds = extractMessageToolCallIds(msg);
    if (cutoffSeparatesToolPair(messages, i, cutoffIndex, toolCallIds)) {
      return false;
    }
  }
  return true;
}

function findSafeCutoffPoint(messages: readonly BaseMessage[], cutoffIndex: number): number {
  if (cutoffIndex >= messages.length || !ToolMessage.isInstance(messages[cutoffIndex]!)) {
    return cutoffIndex;
  }
  const toolCallIds = new Set<string>();
  let idx = cutoffIndex;
  while (idx < messages.length && ToolMessage.isInstance(messages[idx]!)) {
    const toolMsg = messages[idx] as ToolMessage;
    if (toolMsg.tool_call_id) {
      toolCallIds.add(toolMsg.tool_call_id);
    }
    idx += 1;
  }
  for (let i = cutoffIndex - 1; i >= 0; i -= 1) {
    const msg = messages[i]!;
    if (hasMessageToolCalls(msg)) {
      const aiToolCallIds = extractMessageToolCallIds(msg);
      for (const id of toolCallIds) {
        if (aiToolCallIds.has(id)) {
          return i;
        }
      }
    }
  }
  return idx;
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
  if (safeCutoff <= cutoffCandidate) return safeCutoff;
  for (let i = cutoffCandidate; i >= 0; i -= 1) {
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

  // 补充 wrapModelCall 紧急上下文溢出恢复：当自定义供应商实际窗口或分词低于本地估算阈值、
  // 导致模型直接抛出 ContextOverflowError 时，自动走带失败保护的摘要压缩并有界重试（最多 2 轮）。
  baseMiddleware.wrapModelCall = async (request, handler) => {
    try {
      return await handler(request);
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
      if (plans.length > 0 && plans[0]!.preserved.length > 0) {
        plans.push({
          candidate: conversationMessages,
          preserved: []
        });
      }

      if (plans.length === 0) {
        throw overflowErr;
      }

      let lastOverflowError: unknown = overflowErr;
      for (const plan of plans) {
        const summaryResult = await generateOverflowSummaryMessage({
          model: guardedModel,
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

        const nextMessages = systemPrefix
          ? [systemPrefix, summaryResult.summaryMessage, ...plan.preserved]
          : [summaryResult.summaryMessage, ...plan.preserved];

        try {
          const retryResponse = await handler({
            ...request,
            messages: nextMessages
          });

          const beforeTokens = prevMessageTokens + options.staticOverheadTokens;
          const afterTokens = estimateMessagesTokens(nextMessages) + options.staticOverheadTokens;
          const preservedCount = plan.preserved.length;
          const summarizedCount = Math.max(1, plan.candidate.length);
          const preCompactionItems = buildPreCompactionPreviewItems(plan.candidate);

          skippedNoGainSignatures.clear();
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

  const filteredConversation = conversationMessages.filter((msg) => {
    if (excludedToolIdSet.size === 0) return true;
    if (ToolMessage.isInstance(msg) && typeof msg.tool_call_id === "string") {
      return !excludedToolIdSet.has(msg.tool_call_id);
    }
    return true;
  });

  const pinnedMessages: BaseMessage[] = [];
  const candidateMessages: BaseMessage[] = [];
  for (const msg of filteredConversation) {
    const msgId =
      (typeof msg.id === "string" && msg.id) ||
      (typeof msg.additional_kwargs?.messageId === "string"
        ? (msg.additional_kwargs.messageId as string)
        : "");
    if (msgId && pinnedIdSet.has(msgId)) {
      pinnedMessages.push(msg);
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

  const nextMessages = systemPrompt
    ? [systemPrompt, summaryMessage, ...pinnedMessages]
    : [summaryMessage, ...pinnedMessages];
  return {
    compacted: true,
    messages: nextMessages,
    summarizedMessages: candidateMessages.length,
    preservedMessages: pinnedMessages.length,
    summaryPreview: summaryBody.slice(0, 200),
    ...(preCompactionItems.length > 0 ? { preCompactionItems } : {})
  };
}
