import type { BaseChatModel } from "@langchain/core/language_models/chat_models";
import {
  HumanMessage,
  RemoveMessage,
  SystemMessage,
  getBufferString,
  type BaseMessage
} from "@langchain/core/messages";
import { summarizationMiddleware } from "langchain";
import type { HarnessEvent } from "@tracking-harness/protocol";
import { createId } from "../utils/id.js";
import { estimateMessagesTokens, extractTextContent } from "../utils/tokens.js";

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

  const baseMiddleware = summarizationMiddleware({
    model: options.model,
    trigger: { tokens: thresholds.messageTriggerTokens },
    keep: { tokens: thresholds.keepTokens },
    tokenCounter: estimateMessagesTokens,
    trimTokensToSummarize: Math.max(4000, Math.floor(thresholds.totalWindowTokens * 0.5))
  });

  const innerHook = baseMiddleware.beforeModel;
  if (typeof innerHook === "function") {
    baseMiddleware.beforeModel = (async (state, runtime) => {
      const prevMessages = Array.isArray(state?.messages) ? state.messages : [];
      const result = await innerHook(state, runtime);
      if (
        result &&
        typeof result === "object" &&
        "messages" in result &&
        Array.isArray(result.messages)
      ) {
        const nextMessages = result.messages.filter(
          (m): m is BaseMessage =>
            !(m instanceof RemoveMessage) &&
            (typeof m?.getType === "function" ? m.getType() !== "remove" : true)
        );
        if (nextMessages.length > 0 && prevMessages.length > 0) {
          const beforeTokens =
            estimateMessagesTokens(prevMessages) + options.staticOverheadTokens;
          const afterTokens =
            estimateMessagesTokens(nextMessages) + options.staticOverheadTokens;
          const summaryMsg = nextMessages.find(
            (m) => m.additional_kwargs?.lc_source === "summarization"
          );
          const preservedCount = Math.max(0, nextMessages.length - (summaryMsg ? 1 : 0));
          const summarizedCount = Math.max(1, prevMessages.length - preservedCount);
          const summaryText = summaryMsg ? extractTextContent(summaryMsg.content) : "";
          options.emit({
            type: "context.compacted",
            trigger: "auto",
            beforeTokens,
            afterTokens,
            summarizedCount,
            preservedCount,
            summaryPreview: summaryText.slice(0, 200) || undefined
          });
        }
      }
      return result;
    }) as typeof innerHook;
  }

  return baseMiddleware;
}

/**
 * 手动将现有对话历史摘要化为单一上下文摘要消息（支持保留可选焦点指令）。
 * @author ding.shichen
 */
export async function compactConversationMessages(options: {
  messages: BaseMessage[];
  model: BaseChatModel;
  focus?: string;
  trimTokensToSummarize?: number;
}): Promise<{
  compacted: boolean;
  messages: BaseMessage[];
  summarizedMessages: number;
  preservedMessages: number;
  summaryPreview?: string;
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

  const focusTrimmed = options.focus?.trim();
  const isAlreadySingleSummary =
    conversationMessages.length === 1 &&
    conversationMessages[0]?.additional_kwargs?.lc_source === "summarization";
  if (isAlreadySingleSummary && !focusTrimmed) {
    return {
      compacted: false,
      messages: options.messages,
      summarizedMessages: 0,
      preservedMessages: 1
    };
  }

  const maxSummaryInputTokens = options.trimTokensToSummarize ?? 16_000;
  let messagesToSummarize = conversationMessages;
  if (estimateMessagesTokens(conversationMessages) > maxSummaryInputTokens) {
    const trimmed: BaseMessage[] = [];
    let runningTokens = 0;
    for (let i = conversationMessages.length - 1; i >= 0; i--) {
      const msg = conversationMessages[i]!;
      const msgTokens = estimateMessagesTokens([msg]);
      if (trimmed.length > 0 && runningTokens + msgTokens > maxSummaryInputTokens) {
        break;
      }
      trimmed.unshift(msg);
      runningTokens += msgTokens;
    }
    messagesToSummarize = trimmed;
  }

  const formattedHistory = getBufferString(messagesToSummarize);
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
  if (!summaryBody) {
    throw new Error("Failed to generate conversation summary during compaction.");
  }

  const summaryMessage = new HumanMessage({
    content: `Here is a summary of the conversation to date:\n\n${summaryBody}`,
    id: conversationMessages[0]?.id ?? createId("msg_sum"),
    additional_kwargs: {
      lc_source: "summarization",
      ...(focusTrimmed ? { compaction_focus: focusTrimmed } : {})
    }
  });

  const nextMessages = systemPrompt ? [systemPrompt, summaryMessage] : [summaryMessage];
  return {
    compacted: true,
    messages: nextMessages,
    summarizedMessages: conversationMessages.length,
    preservedMessages: 0,
    summaryPreview: summaryBody.slice(0, 200)
  };
}
