import { HumanMessage, SystemMessage } from "@langchain/core/messages";
import type { BaseChatModel } from "@langchain/core/language_models/chat_models";
import { extractTextContent } from "../utils/tokens.js";

/**
 * 云端 Bot 长期记忆静默提取与合并器。
 * 与单会话压缩纪要（Compaction）彻底分家，仅保留跨轮要用的偏好、约定与任务进度，
 * 不向会话发射任何事件或动态通知。
 *
 * @author ding.shichen
 */

export const MEMORY_NO_CHANGE_SENTINEL = "NO_CHANGE";

export interface BotMemoryExtractInput {
  model?: BaseChatModel;
  botName: string;
  instructions: string;
  existingMemory: string;
  userText: string;
  assistantReply?: string;
  signal?: AbortSignal;
}

const DURABLE_MEMORY_CUE_RE =
  /(记住|记一下|偏好|以后|默认|一律|统一|约定|规则|不要|别再|习惯|格式|截止|每周|每天|每月|进度|待办|负责人|目标|喜欢|讨厌|倾向)/i;

const TRIVIAL_UTTERANCE_RE =
  /^(你好|嗨|在吗|早上好|下午好|晚上好|谢谢|多谢|好的?|收到|明白|哈哈+|ok|hello|hi|thanks)[!！?？~～.\s]*$/i;

/**
 * 确定性启发式提取规则（供 DeterministicMockChatModel 或模型调用降级时使用）。
 * @author ding.shichen
 */
export function extractDurableMemoryHeuristically(
  existingMemory: string,
  userText: string
): string | null {
  const cleanedUser = userText
    .replace(/\[[^\]]+\]/g, "")
    .trim();
  if (!cleanedUser || TRIVIAL_UTTERANCE_RE.test(cleanedUser)) {
    return null;
  }
  if (!DURABLE_MEMORY_CUE_RE.test(cleanedUser)) {
    return null;
  }

  const normalizedLines = existingMemory
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);

  const candidateBullet = `- ${cleanedUser.replace(/^[-*•]\s*/, "")}`;
  if (normalizedLines.some((line) => line === candidateBullet || line.includes(cleanedUser))) {
    return null;
  }

  return [...normalizedLines, candidateBullet].slice(-40).join("\n");
}

/**
 * 在单轮对话结束后后台静默提取并合并长期记忆。
 * 返回 `null` 表示本轮无需要新增长期保存的信息。
 * @author ding.shichen
 */
export async function extractAndMergeBotMemory(
  input: BotMemoryExtractInput
): Promise<string | null> {
  if (input.signal?.aborted) {
    return null;
  }
  const userText = input.userText.trim();
  if (!userText || TRIVIAL_UTTERANCE_RE.test(userText)) {
    return null;
  }

  if (!input.model || input.model._llmType() === "deterministic-mock") {
    return extractDurableMemoryHeuristically(input.existingMemory, userText);
  }

  try {
    const response = await input.model.invoke(
      [
        new SystemMessage(
          [
            "[Bot Long-Term Memory Extractor]",
            `正在为 Bot「${input.botName}」维护跨轮长期记忆。`,
            "只保留后续办事真正需要复用的长期信息：用户明确偏好、已达成的固定约定、关键背景事实与未完结事项进度。",
            "剔除寒暄、一次性问答细节与可随时重查的临时输出。",
            `若本轮对话没有新增或修正任何长期信息，严格只输出 ${MEMORY_NO_CHANGE_SENTINEL}。`,
            "若有新增或更新，在已有记忆基础上去重合并，直接输出完整的最新 Markdown 要点列表（不要输出解释前言或代码块围栏）。"
          ].join("\n")
        ),
        new HumanMessage(
          [
            `【Bot 职责说明】\n${input.instructions.trim() || "（未额外指定）"}`,
            `【已有长期记忆】\n${input.existingMemory.trim() || "（空）"}`,
            `【本轮用户输入】\n${userText}`,
            input.assistantReply?.trim()
              ? `【本轮 Bot 回复】\n${input.assistantReply.trim()}`
              : ""
          ]
            .filter(Boolean)
            .join("\n\n")
        )
      ],
      input.signal ? { signal: input.signal } : undefined
    );

    if (input.signal?.aborted) {
      return null;
    }
    const raw = extractTextContent(response.content).trim();
    if (!raw || raw === MEMORY_NO_CHANGE_SENTINEL || raw.startsWith(MEMORY_NO_CHANGE_SENTINEL)) {
      return null;
    }
    const stripped = raw
      .replace(/^```(?:markdown|md)?\s*/i, "")
      .replace(/\s*```$/, "")
      .trim();
    if (!stripped || stripped === input.existingMemory.trim()) {
      return null;
    }
    return stripped;
  } catch {
    if (input.signal?.aborted) {
      return null;
    }
    return extractDurableMemoryHeuristically(input.existingMemory, userText);
  }
}
