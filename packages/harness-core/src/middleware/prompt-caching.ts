/**
 * LLM 提示词缓存保护与 Anthropic 显式断点中间件：
 * 1) 提供缓存安全的尾消息瞬态提醒注入，避免把每步变化的进度/预算提示写进 systemMessage 破坏前缀缓存；
 * 2) 替换/补齐 Anthropic `CacheBreakpointMiddleware`，在保持总断点不超过 4 个的前提下，
 *    为 `system` 与最新可缓存 `messages` 块写入显式 `cache_control: { type: "ephemeral" }`，
 *    兼顾官方 API 自动缓存与剥离顶层 `cache_control` 的第三方兼容网关。
 *
 * @author ding.shichen
 */
import {
  AIMessage,
  HumanMessage,
  SystemMessage,
  ToolMessage,
  type BaseMessage
} from "@langchain/core/messages";
import { createMiddleware } from "langchain";

const EPHEMERAL_CACHE_CONTROL = { type: "ephemeral" } as const;

type UnknownBlock = Record<string, unknown>;

function getMessageTypeSafe(msg: BaseMessage): string {
  const rec = msg as unknown as { getType?: () => string; _getType?: () => string; type?: string };
  if (typeof rec.getType === "function") return rec.getType();
  if (typeof rec._getType === "function") return rec._getType();
  return typeof rec.type === "string" ? rec.type : "";
}

/**
 * 判断运行期模型实例是否属于 Anthropic（ChatAnthropic 或指向 anthropic 的 ConfigurableModel）。
 * @author ding.shichen
 */
export function isAnthropicChatModel(model: unknown): boolean {
  if (typeof model === "string") {
    if (model.includes(":")) return model.split(":")[0] === "anthropic";
    return model.startsWith("claude");
  }
  if (!model || typeof model !== "object") return false;
  const rec = model as {
    getName?: () => string;
    _llmType?: () => string;
    _defaultConfig?: { modelProvider?: string };
  };
  const name = typeof rec.getName === "function" ? rec.getName() : "";
  if (name === "ChatAnthropic") return true;
  if (name === "ConfigurableModel") {
    return rec._defaultConfig?.modelProvider === "anthropic";
  }
  if (typeof rec._llmType === "function") {
    return rec._llmType() === "anthropic";
  }
  return false;
}

function appendTextToMessageContent(content: BaseMessage["content"], note: string): BaseMessage["content"] {
  if (typeof content === "string") {
    return content ? `${content}\n\n${note}` : note;
  }
  if (Array.isArray(content)) {
    return [
      ...content,
      {
        type: "text",
        text: content.length > 0 ? `\n\n${note}` : note
      }
    ];
  }
  return note;
}

function cloneMessageWithAppendedNote(msg: BaseMessage, note: string): BaseMessage | null {
  const msgType = getMessageTypeSafe(msg);
  if (ToolMessage.isInstance(msg) || msgType === "tool") {
    const toolMsg = msg as ToolMessage;
    return new ToolMessage({
      content: appendTextToMessageContent(toolMsg.content, note),
      tool_call_id: toolMsg.tool_call_id,
      ...(toolMsg.name !== undefined ? { name: toolMsg.name } : {}),
      ...(toolMsg.status !== undefined ? { status: toolMsg.status } : {}),
      ...(toolMsg.id !== undefined ? { id: toolMsg.id } : {}),
      ...(toolMsg.artifact !== undefined ? { artifact: toolMsg.artifact } : {}),
      additional_kwargs: toolMsg.additional_kwargs,
      response_metadata: toolMsg.response_metadata
    });
  }
  if (HumanMessage.isInstance(msg) || msgType === "human") {
    const humanMsg = msg as HumanMessage;
    return new HumanMessage({
      content: appendTextToMessageContent(humanMsg.content, note),
      ...(humanMsg.id !== undefined ? { id: humanMsg.id } : {}),
      ...(humanMsg.name !== undefined ? { name: humanMsg.name } : {}),
      additional_kwargs: humanMsg.additional_kwargs,
      response_metadata: humanMsg.response_metadata
    });
  }
  return null;
}

/**
 * 将瞬态提示追加到消息列表末尾的最后一条 ToolMessage 或 HumanMessage 的浅拷贝中，
 * 严禁修改 `systemMessage` 或历史前缀消息，且不污染持久化检查点状态。
 * 适用于执行计划防漂移提醒、工具预算告警等动态运行态提示。
 *
 * @author ding.shichen
 */
export function appendTransientNoteToTailMessage(
  messages: readonly BaseMessage[] | undefined,
  note: string
): BaseMessage[] {
  const list = Array.isArray(messages) ? [...messages] : [];
  const trimmed = note.trim();
  if (!trimmed) return list;
  if (list.length === 0) {
    return [new HumanMessage({ content: trimmed })];
  }
  const lastIndex = list.length - 1;
  const cloned = cloneMessageWithAppendedNote(list[lastIndex]!, trimmed);
  if (cloned) {
    list[lastIndex] = cloned;
    return list;
  }
  list.push(new HumanMessage({ content: trimmed }));
  return list;
}

/**
 * 将本轮显式选用的技能说明等回合级上下文瞬态附加到最近一条 HumanMessage，
 * 确保 `systemMessage`、工具定义与此前历史对话的前缀缓存完全保持稳定，
 * 且同一回合内多次工具循环共享完全一致的 HumanMessage 字节前缀。
 *
 * @author ding.shichen
 */
export function appendTransientNoteToLastHumanMessage(
  messages: readonly BaseMessage[] | undefined,
  note: string
): BaseMessage[] {
  const list = Array.isArray(messages) ? [...messages] : [];
  const trimmed = note.trim();
  if (!trimmed) return list;
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const msg = list[i];
    if (msg && (HumanMessage.isInstance(msg) || getMessageTypeSafe(msg) === "human")) {
      const cloned = cloneMessageWithAppendedNote(msg, trimmed);
      if (cloned) {
        list[i] = cloned;
        return list;
      }
    }
  }
  return appendTransientNoteToTailMessage(list, trimmed);
}

function stripCacheControlFromBlock(block: unknown): unknown {
  if (!block || typeof block !== "object" || !("cache_control" in block)) {
    return block;
  }
  const rest = { ...(block as UnknownBlock) };
  delete rest.cache_control;
  return rest;
}

function messageHasCacheControl(msg: BaseMessage): boolean {
  if (!Array.isArray(msg.content)) return false;
  return msg.content.some(
    (part) => Boolean(part && typeof part === "object" && "cache_control" in part && part.cache_control)
  );
}

function stripCacheControlFromMessage(msg: BaseMessage): BaseMessage {
  if (!messageHasCacheControl(msg) || !Array.isArray(msg.content)) {
    return msg;
  }
  const cleanedContent = msg.content.map(stripCacheControlFromBlock) as BaseMessage["content"];
  const msgType = getMessageTypeSafe(msg);
  if (HumanMessage.isInstance(msg) || msgType === "human") {
    return new HumanMessage({
      content: cleanedContent,
      ...(msg.id !== undefined ? { id: msg.id } : {}),
      ...(msg.name !== undefined ? { name: msg.name } : {}),
      additional_kwargs: msg.additional_kwargs,
      response_metadata: msg.response_metadata
    });
  }
  if (AIMessage.isInstance(msg) || msgType === "ai") {
    const ai = msg as AIMessage;
    return new AIMessage({
      content: cleanedContent,
      ...(ai.id !== undefined ? { id: ai.id } : {}),
      ...(ai.name !== undefined ? { name: ai.name } : {}),
      ...(ai.tool_calls ? { tool_calls: ai.tool_calls } : {}),
      additional_kwargs: ai.additional_kwargs,
      response_metadata: ai.response_metadata
    });
  }
  if (ToolMessage.isInstance(msg) || msgType === "tool") {
    const toolMsg = msg as ToolMessage;
    return new ToolMessage({
      content: cleanedContent,
      tool_call_id: toolMsg.tool_call_id,
      ...(toolMsg.name !== undefined ? { name: toolMsg.name } : {}),
      ...(toolMsg.status !== undefined ? { status: toolMsg.status } : {}),
      ...(toolMsg.id !== undefined ? { id: toolMsg.id } : {}),
      ...(toolMsg.artifact !== undefined ? { artifact: toolMsg.artifact } : {}),
      additional_kwargs: toolMsg.additional_kwargs,
      response_metadata: toolMsg.response_metadata
    });
  }
  return msg;
}

function isCacheableHumanBlock(block: unknown): block is UnknownBlock {
  if (!block || typeof block !== "object") return false;
  const rec = block as UnknownBlock;
  if (rec.type === "text" || rec.type === "text_delta") {
    return typeof rec.text === "string" && rec.text.trim().length > 0;
  }
  if (
    rec.type === "tool_result" ||
    rec.type === "image" ||
    rec.type === "image_url" ||
    rec.type === "file" ||
    rec.type === "document"
  ) {
    return true;
  }
  return false;
}

function isCacheableAiBlock(block: unknown): block is UnknownBlock {
  if (!block || typeof block !== "object") return false;
  const rec = block as UnknownBlock;
  // Anthropic 禁止直接把 cache_control 贴在 thinking / redacted_thinking 块上
  if (rec.type === "thinking" || rec.type === "redacted_thinking") {
    return false;
  }
  if (rec.type === "text" || rec.type === "text_delta") {
    return typeof rec.text === "string" && rec.text.trim().length > 0;
  }
  if (rec.type === "tool_use" || rec.type === "server_tool_use") {
    return true;
  }
  return false;
}

function isPlainTextBlockArray(content: unknown[]): content is Array<{ type: "text"; text: string }> {
  if (content.length === 0) return false;
  let hasNonEmpty = false;
  for (const item of content) {
    if (!item || typeof item !== "object") return false;
    const rec = item as UnknownBlock;
    if (rec.type !== "text" || typeof rec.text !== "string") return false;
    if (rec.text.trim().length > 0) hasNonEmpty = true;
  }
  return hasNonEmpty;
}

function attachCacheBreakpointToMessage(msg: BaseMessage): BaseMessage | null {
  const msgType = getMessageTypeSafe(msg);

  // ToolMessage：@langchain/anthropic 转换字符串/纯文本 ToolMessage 时不会透传 cache_control，
  // 将末尾单个 ToolMessage 转为等价的 HumanMessage([tool_result + cache_control])，
  // 与前序 ToolMessage 会由 @langchain/anthropic 的 mergeMessages 自动合并为同一条 user 消息。
  if (ToolMessage.isInstance(msg) || msgType === "tool") {
    const toolMsg = msg as ToolMessage;
    if (typeof toolMsg.tool_call_id !== "string" || !toolMsg.tool_call_id) {
      return null;
    }
    const isError = toolMsg.status === "error";
    if (typeof toolMsg.content === "string") {
      if (toolMsg.content.trim().length === 0) return null;
      return new HumanMessage({
        content: [
          {
            type: "tool_result",
            content: toolMsg.content,
            tool_use_id: toolMsg.tool_call_id,
            ...(isError ? { is_error: true } : {}),
            cache_control: EPHEMERAL_CACHE_CONTROL
          }
        ]
      });
    }
    if (Array.isArray(toolMsg.content) && isPlainTextBlockArray(toolMsg.content)) {
      return new HumanMessage({
        content: [
          {
            type: "tool_result",
            content: toolMsg.content.map((b) => ({ type: "text", text: b.text })),
            tool_use_id: toolMsg.tool_call_id,
            ...(isError ? { is_error: true } : {}),
            cache_control: EPHEMERAL_CACHE_CONTROL
          }
        ]
      });
    }
    return null;
  }

  if (HumanMessage.isInstance(msg) || msgType === "human") {
    if (typeof msg.content === "string") {
      if (msg.content.trim().length === 0) return null;
      return new HumanMessage({
        content: [
          {
            type: "text",
            text: msg.content,
            cache_control: EPHEMERAL_CACHE_CONTROL
          }
        ],
        ...(msg.id !== undefined ? { id: msg.id } : {}),
        ...(msg.name !== undefined ? { name: msg.name } : {}),
        additional_kwargs: msg.additional_kwargs,
        response_metadata: msg.response_metadata
      });
    }
    if (Array.isArray(msg.content)) {
      for (let idx = msg.content.length - 1; idx >= 0; idx -= 1) {
        if (isCacheableHumanBlock(msg.content[idx])) {
          const nextBlocks = msg.content.map((block, i) =>
            i === idx
              ? { ...(block as UnknownBlock), cache_control: EPHEMERAL_CACHE_CONTROL }
              : block
          );
          return new HumanMessage({
            content: nextBlocks as BaseMessage["content"],
            ...(msg.id !== undefined ? { id: msg.id } : {}),
            ...(msg.name !== undefined ? { name: msg.name } : {}),
            additional_kwargs: msg.additional_kwargs,
            response_metadata: msg.response_metadata
          });
        }
      }
    }
    return null;
  }

  if (AIMessage.isInstance(msg) || msgType === "ai") {
    const ai = msg as AIMessage;
    if (typeof ai.content === "string") {
      if (ai.content.trim().length === 0 || (ai.tool_calls && ai.tool_calls.length > 0)) {
        return null;
      }
      return new AIMessage({
        content: [
          {
            type: "text",
            text: ai.content,
            cache_control: EPHEMERAL_CACHE_CONTROL
          }
        ],
        ...(ai.id !== undefined ? { id: ai.id } : {}),
        ...(ai.name !== undefined ? { name: ai.name } : {}),
        additional_kwargs: ai.additional_kwargs,
        response_metadata: ai.response_metadata
      });
    }
    if (Array.isArray(ai.content)) {
      for (let idx = ai.content.length - 1; idx >= 0; idx -= 1) {
        if (isCacheableAiBlock(ai.content[idx])) {
          const nextBlocks = ai.content.map((block, i) =>
            i === idx
              ? { ...(block as UnknownBlock), cache_control: EPHEMERAL_CACHE_CONTROL }
              : block
          );
          return new AIMessage({
            content: nextBlocks as BaseMessage["content"],
            ...(ai.id !== undefined ? { id: ai.id } : {}),
            ...(ai.name !== undefined ? { name: ai.name } : {}),
            ...(ai.tool_calls ? { tool_calls: ai.tool_calls } : {}),
            additional_kwargs: ai.additional_kwargs,
            response_metadata: ai.response_metadata
          });
        }
      }
    }
    return null;
  }

  return null;
}

function applySystemCacheBreakpoint(systemMessage: SystemMessage | undefined): SystemMessage | undefined {
  if (!systemMessage) return systemMessage;
  const existing = systemMessage.content;
  const rawBlocks: UnknownBlock[] =
    typeof existing === "string"
      ? existing.trim().length > 0
        ? [{ type: "text", text: existing }]
        : []
      : Array.isArray(existing)
        ? existing.map((b) =>
            typeof b === "string"
              ? { type: "text", text: b }
              : ({ ...(stripCacheControlFromBlock(b) as UnknownBlock) })
          )
        : [];

  if (rawBlocks.length === 0) return systemMessage;

  let targetIdx = -1;
  for (let i = rawBlocks.length - 1; i >= 0; i -= 1) {
    const blk = rawBlocks[i];
    if (blk && blk.type === "text" && typeof blk.text === "string" && blk.text.trim().length > 0) {
      targetIdx = i;
      break;
    }
  }
  if (targetIdx < 0) return systemMessage;

  rawBlocks[targetIdx] = {
    ...rawBlocks[targetIdx],
    cache_control: EPHEMERAL_CACHE_CONTROL
  };
  return new SystemMessage({ content: rawBlocks as SystemMessage["content"] });
}

/**
 * Anthropic 显式提示词缓存断点中间件（复用 `CacheBreakpointMiddleware` 名称以无缝替换 deepagents 默认版本）：
 * - 在 `systemMessage` 最后一个非空文本块写入 1 个 `ephemeral` 断点（连带缓存全部 `tools` + `system` + `skills`）；
 * - 在 `messages` 末尾最近一条可缓存消息块写入 1 个滚动 `ephemeral` 断点，使剥离顶层 `cache_control` 的兼容代理也能命中多轮历史缓存；
 * - 结合顶层自动缓存（1 个）与可选 `MemoryMiddleware` 断点（至多 1 个），严格控制在 Anthropic 4 断点上限内。
 *
 * @author ding.shichen
 */
export function createAnthropicCacheBreakpointMiddleware() {
  return createMiddleware({
    name: "CacheBreakpointMiddleware",
    wrapModelCall: (request, handler) => {
      if (!isAnthropicChatModel(request.model)) {
        return handler(request);
      }

      const nextSystemMessage = applySystemCacheBreakpoint(request.systemMessage);
      const rawMessages = Array.isArray(request.messages) ? request.messages : [];
      if (rawMessages.length === 0) {
        return handler({
          ...request,
          systemMessage: nextSystemMessage ?? request.systemMessage
        });
      }

      const nextMessages = rawMessages.map(stripCacheControlFromMessage);
      for (let i = nextMessages.length - 1; i >= 0; i -= 1) {
        const marked = attachCacheBreakpointToMessage(nextMessages[i]!);
        if (marked) {
          nextMessages[i] = marked;
          break;
        }
      }

      return handler({
        ...request,
        systemMessage: nextSystemMessage ?? request.systemMessage,
        messages: nextMessages
      });
    }
  });
}

/**
 * 在单个显式 `/skill` 回合内，将所选技能正文瞬态注入到当前回合的 HumanMessage，
 * 避免拼接进 `systemPrompt` 导致本轮及下一轮整段前缀缓存失效。
 *
 * @author ding.shichen
 */
export function createSelectedSkillTurnMiddleware(selectedSkillPromptBlock: string) {
  const trimmed = selectedSkillPromptBlock.trim();
  return createMiddleware({
    name: "SelectedSkillTurnMiddleware",
    wrapModelCall: (request, handler) => {
      if (!trimmed) {
        return handler(request);
      }
      return handler({
        ...request,
        messages: appendTransientNoteToLastHumanMessage(request.messages, trimmed)
      });
    }
  });
}
