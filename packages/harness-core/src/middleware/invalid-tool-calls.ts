/**
 * 畸形工具调用（`invalid_tool_calls`）与悬空 `additional_kwargs.tool_calls` 闭环自愈中间件。
 *
 * 当 OpenAI 兼容端点因截断或语法错误返回无法解析为合法 JSON 的工具参数时，
 * `@langchain/openai` 会产出 `AIMessage { tool_calls: [], invalid_tool_calls: [...], additional_kwargs: { tool_calls: [...] } }`：
 * 1) 在 `afterModel` 阶段将畸形调用原地规范化为合法占位 `tool_calls`（清空 `invalid_tool_calls` 与原始坏 `additional_kwargs.tool_calls`），
 *    同时为每个畸形调用注入明确的 `ToolMessage(status: "error")` 触发前端 `tool.completed(isError: true)`，
 *    并在无剩余合法待执行工具时 `jumpTo: "model"` 引导模型用合法 JSON 自愈重试（带连续熔断上限防死循环）；
 * 2) 在 `beforeAgent` 与 `wrapModelCall` 阶段自动修补历史检查点中已残留的 `invalid_tool_calls` 与悬空 `additional_kwargs.tool_calls`，
 *    确保发往上游与经由 `PatchToolCallsMiddleware` 的消息序列始终严格合法配对，杜绝后续整段会话永久 HTTP 400。
 *
 * @author ding.shichen
 */
import { AIMessage, RemoveMessage, ToolMessage, type BaseMessage } from "@langchain/core/messages";
import type { InvalidToolCall, ToolCall } from "@langchain/core/messages/tool";
import { REMOVE_ALL_MESSAGES } from "@langchain/langgraph";
import { createMiddleware } from "langchain";
import { createId } from "../utils/id.js";
import { deriveDeterministicToolCallId } from "../utils/stream-extractors.js";

const DEFAULT_MAX_CONSECUTIVE_INVALID_RETRIES = 3;

function getMessageType(msg: BaseMessage): string {
  const rec = msg as unknown as { getType?: () => string; _getType?: () => string; type?: string };
  if (typeof rec.getType === "function") return rec.getType();
  if (typeof rec._getType === "function") return rec._getType();
  return typeof rec.type === "string" ? rec.type : "";
}

function isAiMessageLike(msg: BaseMessage | undefined): msg is AIMessage {
  if (!msg) return false;
  return AIMessage.isInstance(msg) || getMessageType(msg) === "ai";
}

function isToolMessageLike(msg: BaseMessage | undefined): msg is ToolMessage {
  if (!msg) return false;
  return ToolMessage.isInstance(msg) || getMessageType(msg) === "tool";
}

interface RawAdditionalToolCall {
  id?: string;
  function?: {
    name?: string;
    arguments?: string;
  };
}

function readRawAdditionalToolCalls(aiMsg: AIMessage): RawAdditionalToolCall[] {
  const additional = aiMsg.additional_kwargs as Record<string, unknown> | undefined;
  if (!additional || !Array.isArray(additional.tool_calls)) return [];
  return additional.tool_calls.filter(
    (item): item is RawAdditionalToolCall => Boolean(item) && typeof item === "object"
  );
}

function stripRawAdditionalToolCalls(
  additionalKwargs: Record<string, unknown> | undefined
): Record<string, unknown> {
  if (!additionalKwargs || !Object.prototype.hasOwnProperty.call(additionalKwargs, "tool_calls")) {
    return additionalKwargs ? { ...additionalKwargs } : {};
  }
  const { tool_calls: _ignored, ...rest } = additionalKwargs;
  return rest;
}

function buildInvalidToolErrorContent(
  toolName: string,
  rawArgs: string | undefined,
  errorText: string | undefined,
  historical = false
): string {
  const snippet =
    typeof rawArgs === "string" && rawArgs.trim().length > 0
      ? rawArgs.trim().slice(0, 240)
      : "";
  const reason =
    typeof errorText === "string" && errorText.trim().length > 0
      ? errorText.trim()
      : "Malformed JSON arguments";
  if (historical) {
    return `Tool call "${toolName}" failed due to invalid JSON arguments (${reason}) and was cancelled before completion.`;
  }
  const rawSuffix = snippet ? ` Raw arguments preview: ${snippet}` : "";
  return `Error: Invalid JSON arguments for tool "${toolName}" (${reason}).${rawSuffix} Please retry the tool call with valid JSON arguments.`;
}

function collectInvalidEntriesFromAiMessage(aiMsg: AIMessage): Array<{
  id: string;
  name: string;
  rawArgs?: string;
  error?: string;
}> {
  const invalidCalls: InvalidToolCall[] = Array.isArray(aiMsg.invalid_tool_calls)
    ? aiMsg.invalid_tool_calls
    : [];
  const validIds = new Set(
    (Array.isArray(aiMsg.tool_calls) ? aiMsg.tool_calls : [])
      .map((tc) => (typeof tc?.id === "string" ? tc.id.trim() : ""))
      .filter(Boolean)
  );
  const rawCalls = readRawAdditionalToolCalls(aiMsg);
  const entries: Array<{ id: string; name: string; rawArgs?: string; error?: string }> = [];
  const seenIds = new Set<string>(validIds);

  for (let i = 0; i < invalidCalls.length; i += 1) {
    const inv = invalidCalls[i];
    if (!inv || typeof inv !== "object") continue;
    const fallbackRaw = rawCalls[i];
    const id =
      (typeof inv.id === "string" && inv.id.trim()) ||
      (typeof fallbackRaw?.id === "string" && fallbackRaw.id.trim()) ||
      createId("tc_invalid");
    if (seenIds.has(id)) continue;
    seenIds.add(id);
    const name =
      (typeof inv.name === "string" && inv.name.trim()) ||
      (typeof fallbackRaw?.function?.name === "string" && fallbackRaw.function.name.trim()) ||
      "tool";
    entries.push({
      id,
      name,
      rawArgs:
        typeof inv.args === "string"
          ? inv.args
          : typeof fallbackRaw?.function?.arguments === "string"
            ? fallbackRaw.function.arguments
            : undefined,
      error: typeof inv.error === "string" ? inv.error : undefined
    });
  }

  return entries;
}

function cloneRepairedAiMessage(
  aiMsg: AIMessage,
  nextToolCalls: ToolCall[],
  nextAdditionalKwargs: Record<string, unknown>
): AIMessage {
  return new AIMessage({
    content: aiMsg.content,
    tool_calls: nextToolCalls,
    invalid_tool_calls: [],
    additional_kwargs: nextAdditionalKwargs,
    response_metadata: aiMsg.response_metadata,
    ...(aiMsg.usage_metadata ? { usage_metadata: aiMsg.usage_metadata } : {}),
    ...(aiMsg.name !== undefined ? { name: aiMsg.name } : {}),
    ...(aiMsg.id !== undefined ? { id: aiMsg.id } : {})
  });
}

/**
 * 修补消息历史中残留的 `invalid_tool_calls` 或无配对的悬空 `additional_kwargs.tool_calls`：
 * - 若历史 `AIMessage` 含 `invalid_tool_calls`：将其转为合法占位 `tool_calls`、清理 `additional_kwargs.tool_calls`，
 *   并为缺失应答的调用紧邻补齐 `ToolMessage(status: "error")`；
 * - 若历史 `AIMessage` 仅残留悬空 `additional_kwargs.tool_calls`（`tool_calls` 为空且后面无对应 `ToolMessage`）：
 *   直接剥离悬空 `additional_kwargs.tool_calls`，防止 `@langchain/openai` 序列化回放未配对 `assistant.tool_calls` 触发 HTTP 400。
 *
 * @author ding.shichen
 */
export function repairInvalidAndDanglingToolCallsInHistory(
  messages: readonly BaseMessage[]
): { messages: BaseMessage[]; changed: boolean } {
  if (!Array.isArray(messages) || messages.length === 0) {
    return { messages: [], changed: false };
  }

  const out: BaseMessage[] = [];
  let changed = false;

  for (let i = 0; i < messages.length; i += 1) {
    const msg = messages[i]!;
    if (!isAiMessageLike(msg)) {
      out.push(msg);
      continue;
    }

    const validCalls = Array.isArray(msg.tool_calls) ? msg.tool_calls : [];
    const invalidEntries = collectInvalidEntriesFromAiMessage(msg);
    const rawAdditionalCalls = readRawAdditionalToolCalls(msg);

    // 检查紧随其后的连续 ToolMessage 已应答集合
    const answeredFollowingIds = new Set<string>();
    for (let j = i + 1; j < messages.length; j += 1) {
      const follower = messages[j];
      if (!isToolMessageLike(follower)) break;
      if (typeof follower.tool_call_id === "string" && follower.tool_call_id.trim()) {
        answeredFollowingIds.add(follower.tool_call_id.trim());
      }
    }

    if (invalidEntries.length > 0) {
      changed = true;
      const promotedCalls: ToolCall[] = invalidEntries.map((entry) => ({
        id: entry.id,
        name: entry.name,
        args: {},
        type: "tool_call"
      }));
      const repairedAi = cloneRepairedAiMessage(
        msg,
        [...validCalls, ...promotedCalls],
        stripRawAdditionalToolCalls(msg.additional_kwargs as Record<string, unknown> | undefined)
      );
      out.push(repairedAi);

      for (const entry of invalidEntries) {
        if (!answeredFollowingIds.has(entry.id)) {
          out.push(
            new ToolMessage({
              content: buildInvalidToolErrorContent(entry.name, entry.rawArgs, entry.error, true),
              tool_call_id: entry.id,
              name: entry.name,
              status: "error"
            })
          );
        }
      }
      continue;
    }

    // 处理无 invalid_tool_calls 但 tool_calls 为空且 additional_kwargs.tool_calls 残留的悬空场景
    if (validCalls.length === 0 && rawAdditionalCalls.length > 0) {
      const hasAnyUnansweredRaw = rawAdditionalCalls.some((raw) => {
        const id = typeof raw.id === "string" ? raw.id.trim() : "";
        return !id || !answeredFollowingIds.has(id);
      });
      if (hasAnyUnansweredRaw) {
        changed = true;
        const cleanedAi = cloneRepairedAiMessage(
          msg,
          [],
          stripRawAdditionalToolCalls(msg.additional_kwargs as Record<string, unknown> | undefined)
        );
        out.push(cleanedAi);
        continue;
      }
    }

    out.push(msg);
  }

  return { messages: changed ? out : (messages as BaseMessage[]), changed };
}

export interface InvalidToolCallsRecoveryOptions {
  /** 同一回合内连续触发全畸形工具调用的最大自动自愈重试次数，默认 3 次。 */
  maxConsecutiveRetries?: number;
}

/**
 * 创建畸形工具调用（`invalid_tool_calls`）当轮自愈与历史检查点防污染中间件。
 *
 * @author ding.shichen
 */
export function createInvalidToolCallsRecoveryMiddleware(
  options: InvalidToolCallsRecoveryOptions = {}
) {
  const maxRetries = Math.max(1, options.maxConsecutiveRetries ?? DEFAULT_MAX_CONSECUTIVE_INVALID_RETRIES);
  let consecutiveInvalidStreak = 0;

  return createMiddleware({
    name: "InvalidToolCallsRecoveryMiddleware",
    beforeAgent: (state) => {
      consecutiveInvalidStreak = 0;
      const messages = Array.isArray(state.messages) ? state.messages : [];
      if (messages.length === 0) return;
      const { messages: repaired, changed } = repairInvalidAndDanglingToolCallsInHistory(messages);
      if (!changed) return;
      return {
        messages: [new RemoveMessage({ id: REMOVE_ALL_MESSAGES }), ...repaired]
      };
    },
    wrapModelCall: (request, handler) => {
      const messages = Array.isArray(request.messages) ? request.messages : [];
      if (messages.length === 0) return handler(request);
      const { messages: repaired, changed } = repairInvalidAndDanglingToolCallsInHistory(messages);
      if (!changed) return handler(request);
      return handler({
        ...request,
        messages: repaired
      });
    },
    afterModel: {
      canJumpTo: ["model", "end"],
      hook: (state) => {
        const messages = Array.isArray(state.messages) ? state.messages : [];
        if (messages.length === 0) return;

        let lastAiIdx = -1;
        for (let i = messages.length - 1; i >= 0; i -= 1) {
          if (isAiMessageLike(messages[i])) {
            lastAiIdx = i;
            break;
          }
        }
        if (lastAiIdx < 0) return;

        const lastAiMsg = messages[lastAiIdx] as AIMessage;
        const rawValidCalls = Array.isArray(lastAiMsg.tool_calls) ? lastAiMsg.tool_calls : [];
        let missingIdFixed = false;
        const msgIdForSlot =
          typeof lastAiMsg.id === "string" && lastAiMsg.id.trim() ? lastAiMsg.id.trim() : undefined;
        const validCalls: ToolCall[] = rawValidCalls.map((tc, idx) => {
          if (typeof tc?.id === "string" && tc.id.trim().length > 0) {
            return tc;
          }
          missingIdFixed = true;
          return {
            ...tc,
            id: msgIdForSlot ? deriveDeterministicToolCallId(msgIdForSlot, idx) : createId("tc")
          };
        });

        const invalidEntries = collectInvalidEntriesFromAiMessage(lastAiMsg);
        if (invalidEntries.length === 0) {
          consecutiveInvalidStreak = 0;
          if (!missingIdFixed) {
            return;
          }
          const repairedAi = cloneRepairedAiMessage(
            lastAiMsg,
            validCalls,
            lastAiMsg.additional_kwargs ? { ...lastAiMsg.additional_kwargs } : {}
          );
          if (typeof lastAiMsg.id === "string" && lastAiMsg.id.length > 0) {
            return { messages: [repairedAi] };
          }
          const replaced = [
            ...messages.slice(0, lastAiIdx),
            repairedAi,
            ...messages.slice(lastAiIdx + 1)
          ];
          return {
            messages: [new RemoveMessage({ id: REMOVE_ALL_MESSAGES }), ...replaced]
          };
        }

        const answeredIdsAfterLastAi = new Set<string>();
        for (let i = lastAiIdx + 1; i < messages.length; i += 1) {
          const msg = messages[i];
          if (isToolMessageLike(msg) && typeof msg.tool_call_id === "string" && msg.tool_call_id.trim()) {
            answeredIdsAfterLastAi.add(msg.tool_call_id.trim());
          }
        }

        const hasPendingValidCalls = validCalls.some(
          (tc) => !(typeof tc.id === "string" && tc.id.trim() && answeredIdsAfterLastAi.has(tc.id.trim()))
        );

        const promotedCalls: ToolCall[] = invalidEntries.map((entry) => ({
          id: entry.id,
          name: entry.name,
          args: {},
          type: "tool_call"
        }));
        const repairedAi = cloneRepairedAiMessage(
          lastAiMsg,
          [...validCalls, ...promotedCalls],
          stripRawAdditionalToolCalls(lastAiMsg.additional_kwargs as Record<string, unknown> | undefined)
        );

        const errorToolMessages: ToolMessage[] = invalidEntries
          .filter((entry) => !answeredIdsAfterLastAi.has(entry.id))
          .map(
            (entry) =>
              new ToolMessage({
                content: buildInvalidToolErrorContent(entry.name, entry.rawArgs, entry.error, false),
                tool_call_id: entry.id,
                name: entry.name,
                status: "error"
              })
          );

        const buildStateUpdateMessages = (extraTail: BaseMessage[] = []): BaseMessage[] => {
          if (typeof lastAiMsg.id === "string" && lastAiMsg.id.length > 0) {
            return [repairedAi, ...errorToolMessages, ...extraTail];
          }
          const replaced = [
            ...messages.slice(0, lastAiIdx),
            repairedAi,
            ...messages.slice(lastAiIdx + 1),
            ...errorToolMessages,
            ...extraTail
          ];
          return [new RemoveMessage({ id: REMOVE_ALL_MESSAGES }), ...replaced];
        };

        // 若同一步还有待执行的合法工具，不设 jumpTo，让默认路由继续执行合法工具，同时已把畸形调用闭环为 error ToolMessage
        if (hasPendingValidCalls) {
          consecutiveInvalidStreak = 0;
          return {
            messages: buildStateUpdateMessages()
          };
        }

        consecutiveInvalidStreak += 1;
        if (consecutiveInvalidStreak <= maxRetries) {
          return {
            messages: buildStateUpdateMessages(),
            jumpTo: "model"
          };
        }

        const failedNames = invalidEntries.map((entry) => entry.name).join("、");
        const fallbackAi = new AIMessage({
          content: `模型连续 ${maxRetries} 次生成的工具调用参数均不是合法 JSON（涉及工具：${failedNames}），已停止自动重试。请尝试重试本条消息或切换模型。`
        });
        return {
          messages: buildStateUpdateMessages([fallbackAi]),
          jumpTo: "end"
        };
      }
    },
    afterAgent: () => {
      consecutiveInvalidStreak = 0;
    }
  });
}
