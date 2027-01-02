/**
 * OpenAI Chat Completions / OpenAI Responses / DeepSeek / GLM 通用工具名双向编解码与流式还原。
 *
 * OpenAI 家族及兼容端点严格要求函数工具名匹配 `^[a-zA-Z0-9_-]{1,64}$`。
 * 本模块在请求出站前将含非法字符（如 `.` / `:` / `/`）或超过 64 字符的 MCP 工具名
 * 映射为确定性、无碰撞的合法别名，在响应/流式入站时无损还原为原始工具名，
 * 保持权限规则、审批弹窗与工作流继续使用原始工具名。
 *
 * @author ding.shichen
 */
import { createHash } from "node:crypto";
import type { OpenAIClient } from "@langchain/openai";
import { createId } from "../utils/id.js";

export const VALID_OPENAI_TOOL_NAME = /^[a-zA-Z0-9_-]{1,64}$/;

export interface OpenAIToolNameCodec {
  encode: (rawName: string) => string;
  decode: (encodedName: string) => string;
  hasAliases: () => boolean;
  isAlias: (name: string) => boolean;
  isStrictPrefixOfAnyAlias: (name: string) => boolean;
  isRegisteredValidName: (name: string) => boolean;
}

/**
 * 创建确定性 OpenAI 工具名双向编解码器（`^[a-zA-Z0-9_-]{1,64}$`）。
 *
 * @author ding.shichen
 */
export function createOpenAIToolNameCodec(
  rawNames: Iterable<string> = []
): OpenAIToolNameCodec {
  const aliases = new Map<string, string>();
  const originals = new Map<string, string>();
  const reserved = new Set<string>();

  for (const name of rawNames) {
    if (typeof name === "string" && VALID_OPENAI_TOOL_NAME.test(name)) {
      reserved.add(name);
    }
  }

  const encode = (rawName: string): string => {
    const text = typeof rawName === "string" ? rawName : "";
    if (!text) return "tool";
    if (VALID_OPENAI_TOOL_NAME.test(text)) {
      reserved.add(text);
      return text;
    }
    const existing = aliases.get(text);
    if (existing !== undefined) {
      return existing;
    }
    const prefix = text.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 39);
    let salt = 0;
    let alias: string;
    do {
      const hash = createHash("sha256")
        .update(JSON.stringify([text, salt++]))
        .digest("hex")
        .slice(0, 24);
      alias = `${prefix}_${hash}`.slice(0, 64);
    } while (reserved.has(alias) || originals.has(alias));
    aliases.set(text, alias);
    originals.set(alias, text);
    return alias;
  };

  for (const name of rawNames) {
    if (typeof name === "string" && name.length > 0) {
      encode(name);
    }
  }

  return {
    encode,
    decode: (encodedName: string) => originals.get(encodedName) ?? encodedName,
    hasAliases: () => originals.size > 0,
    isAlias: (name: string) => originals.has(name),
    isStrictPrefixOfAnyAlias: (name: string) => {
      if (!name || originals.size === 0) return false;
      for (const alias of originals.keys()) {
        if (alias.length > name.length && alias.startsWith(name)) {
          return true;
        }
      }
      return false;
    },
    isRegisteredValidName: (name: string) => reserved.has(name)
  };
}

type CompletionsRequest =
  | OpenAIClient.Chat.ChatCompletionCreateParamsStreaming
  | OpenAIClient.Chat.ChatCompletionCreateParamsNonStreaming;
type CompletionsChunk = OpenAIClient.Chat.Completions.ChatCompletionChunk;
type CompletionsResponse = OpenAIClient.Chat.Completions.ChatCompletion;

/**
 * 编码 OpenAI Chat Completions 出站请求中的 `tools`、`messages` 历史调用名与 `tool_choice`。
 *
 * @author ding.shichen
 */
export function encodeOpenAICompletionsToolNames<T extends CompletionsRequest>(
  request: T
): { request: T; codec: OpenAIToolNameCodec } {
  const initialNames: string[] = [];
  if (Array.isArray(request.tools)) {
    for (const tool of request.tools) {
      if (tool && tool.type === "function" && typeof tool.function?.name === "string") {
        initialNames.push(tool.function.name);
      }
    }
  }
  const codec = createOpenAIToolNameCodec(initialNames);

  let changed = false;
  const tools = Array.isArray(request.tools)
    ? request.tools.map((tool) => {
        if (tool && tool.type === "function" && typeof tool.function?.name === "string") {
          const encoded = codec.encode(tool.function.name);
          if (encoded !== tool.function.name) {
            changed = true;
            return {
              ...tool,
              function: {
                ...tool.function,
                name: encoded
              }
            };
          }
        }
        return tool;
      })
    : request.tools;

  const messages = Array.isArray(request.messages)
    ? request.messages.map((message) => {
        if (!message || typeof message !== "object") return message;
        let msgChanged = false;
        const cloned = { ...message } as Record<string, unknown>;
        if (typeof cloned.name === "string" && cloned.name.length > 0) {
          const encodedName = codec.encode(cloned.name);
          if (encodedName !== cloned.name) {
            cloned.name = encodedName;
            msgChanged = true;
          }
        }
        if (cloned.role === "assistant" && Array.isArray(cloned.tool_calls)) {
          let callsChanged = false;
          const nextCalls = cloned.tool_calls.map((call) => {
            if (
              call &&
              typeof call === "object" &&
              (call as Record<string, unknown>).type === "function"
            ) {
              const fn = (call as { function?: { name?: unknown } }).function;
              if (fn && typeof fn.name === "string" && fn.name.length > 0) {
                const encodedName = codec.encode(fn.name);
                if (encodedName !== fn.name) {
                  callsChanged = true;
                  return {
                    ...(call as Record<string, unknown>),
                    function: {
                      ...(fn as Record<string, unknown>),
                      name: encodedName
                    }
                  };
                }
              }
            }
            return call;
          });
          if (callsChanged) {
            cloned.tool_calls = nextCalls;
            msgChanged = true;
          }
        }
        if (msgChanged) {
          changed = true;
          return cloned as unknown as typeof message;
        }
        return message;
      })
    : request.messages;

  let tool_choice = request.tool_choice;
  if (
    tool_choice &&
    typeof tool_choice === "object" &&
    tool_choice.type === "function" &&
    typeof tool_choice.function?.name === "string"
  ) {
    const encodedChoice = codec.encode(tool_choice.function.name);
    if (encodedChoice !== tool_choice.function.name) {
      changed = true;
      tool_choice = {
        ...tool_choice,
        function: {
          ...tool_choice.function,
          name: encodedChoice
        }
      };
    }
  }

  if (!changed) {
    return { request, codec };
  }

  return {
    request: {
      ...request,
      ...(tools !== undefined ? { tools } : {}),
      ...(messages !== undefined ? { messages } : {}),
      ...(tool_choice !== undefined ? { tool_choice } : {})
    } as T,
    codec
  };
}

type CompletionsToolCallDelta = NonNullable<
  NonNullable<CompletionsChunk["choices"][number]["delta"]>["tool_calls"]
>[number];

function hasNonEmptyChoiceDeltaPayload(
  delta: CompletionsChunk["choices"][number]["delta"] | undefined
): boolean {
  if (!delta || typeof delta !== "object") return false;
  const rec = delta as Record<string, unknown>;
  for (const [key, value] of Object.entries(rec)) {
    if (value === undefined || value === null) continue;
    if (key === "tool_calls") {
      if (Array.isArray(value) && value.length > 0) return true;
      continue;
    }
    if (typeof value === "string") {
      if (value.length > 0) return true;
      continue;
    }
    return true;
  }
  return false;
}

/**
 * 包装 OpenAI Chat Completions 流式响应：
 * 1) 对省略 `tool_calls[].id` 的兼容端点暂存同槽位未定 ID 分片：若后续帧补发真实 `id` 则回填首帧并按序放行，
 *    始终未下发 `id` 时在 `finish_reason` 或流尾补齐唯一稳定 `id`，同时锁死已确认槽位 ID 防止中途变更拆分调用；
 * 2) 按需将工具别名无损还原为原始名称，且当 `arguments` 已开始输出或后续分片无名称增量时及时放行已注册原名，
 *    避免与带哈希后缀别名共享前缀的非别名工具名被扣留到 `finish_reason`。
 *
 * @author ding.shichen
 */
export async function* decodeOpenAICompletionsStream(
  stream: AsyncIterable<CompletionsChunk>,
  codec: OpenAIToolNameCodec
): AsyncGenerator<CompletionsChunk> {
  const hasAliases = codec.hasAliases();
  const pendingNames = new Map<number, Map<number, string>>();
  const seenCallIdsByChoiceSlot = new Map<string, string>();
  const pendingCallsByChoice = new Map<number, Map<number, CompletionsToolCallDelta[]>>();
  let lastChunkId = "chatcmpl_reconciled";
  let lastModel = "";
  let lastCreated = 0;

  const decodeAliasForCall = (choiceIndex: number, call: CompletionsToolCallDelta): void => {
    if (!hasAliases) return;
    const fn = call.function;
    if (!fn) return;
    let names = pendingNames.get(choiceIndex);
    if (!names) {
      names = new Map<number, string>();
      pendingNames.set(choiceIndex, names);
    }
    const callIndex = typeof call.index === "number" ? call.index : 0;
    const hasNameDelta = typeof fn.name === "string" && fn.name.length > 0;
    const hasNonEmptyArgs = typeof fn.arguments === "string" && fn.arguments.length > 0;
    const hasArgsField = typeof fn.arguments === "string";

    if (hasNameDelta) {
      const combined = (names.get(callIndex) ?? "") + fn.name!;
      if (codec.isAlias(combined)) {
        names.delete(callIndex);
        fn.name = codec.decode(combined);
      } else if (codec.isStrictPrefixOfAnyAlias(combined)) {
        if (codec.isRegisteredValidName(combined) && hasNonEmptyArgs) {
          // 已是完整注册的非别名名称且参数流已开始，直接放行不扣留
          names.delete(callIndex);
          fn.name = combined;
        } else {
          names.set(callIndex, combined);
          delete fn.name;
        }
      } else {
        names.delete(callIndex);
        fn.name = codec.decode(combined);
      }
    } else if (names.has(callIndex)) {
      const buffered = names.get(callIndex)!;
      if (hasNonEmptyArgs || (hasArgsField && codec.isRegisteredValidName(buffered))) {
        // 收到同槽位无名称增量的参数帧，立即放行此前暂缓的名称
        names.delete(callIndex);
        fn.name = codec.decode(buffered);
      }
    }
  };

  const drainBufferedSlotCalls = (
    choiceIndex: number,
    callIndex: number,
    resolvedId: string,
    outChunks: CompletionsChunk[]
  ): void => {
    const slots = pendingCallsByChoice.get(choiceIndex);
    const buffered = slots?.get(callIndex);
    if (!buffered || buffered.length === 0) return;
    slots!.delete(callIndex);
    if (slots!.size === 0) {
      pendingCallsByChoice.delete(choiceIndex);
    }
    for (let i = 0; i < buffered.length; i += 1) {
      const item = buffered[i]!;
      if (i === 0) {
        item.id = resolvedId;
      } else if (typeof item.id === "string" && item.id.trim().length === 0) {
        delete item.id;
      }
      decodeAliasForCall(choiceIndex, item);
      outChunks.push({
        id: lastChunkId,
        object: "chat.completion.chunk",
        created: lastCreated,
        model: lastModel,
        choices: [
          {
            index: choiceIndex,
            delta: { tool_calls: [item] },
            finish_reason: null
          }
        ]
      } as CompletionsChunk);
    }
  };

  const flushChoicePendingCalls = (
    choiceIndex: number,
    outChunks: CompletionsChunk[]
  ): void => {
    const slots = pendingCallsByChoice.get(choiceIndex);
    if (!slots || slots.size === 0) return;
    for (const callIndex of Array.from(slots.keys())) {
      const slotKey = `${choiceIndex}:${callIndex}`;
      const existing = seenCallIdsByChoiceSlot.get(slotKey);
      const resolvedId = existing ?? createId("tc");
      seenCallIdsByChoiceSlot.set(slotKey, resolvedId);
      drainBufferedSlotCalls(choiceIndex, callIndex, resolvedId, outChunks);
    }
  };

  for await (const chunk of stream) {
    if (typeof chunk?.id === "string" && chunk.id) lastChunkId = chunk.id;
    if (typeof chunk?.model === "string" && chunk.model) lastModel = chunk.model;
    if (typeof chunk?.created === "number" && chunk.created) lastCreated = chunk.created;

    const prefixChunks: CompletionsChunk[] = [];
    let bufferedAnyCall = false;
    let sawLengthTruncation = false;
    let hasReadableTextOnTruncatedChunk = false;

    if (Array.isArray(chunk?.choices)) {
      for (const choice of chunk.choices) {
        const choiceIndex = typeof choice.index === "number" ? choice.index : 0;
        const delta = choice.delta;
        const finishReason = choice.finish_reason;

        if (isLengthFinishReason(finishReason)) {
          sawLengthTruncation = true;
          pendingCallsByChoice.delete(choiceIndex);
          pendingNames.delete(choiceIndex);
          if (delta) {
            delete delta.tool_calls;
          }
          choice.finish_reason = null;
          if (hasReadableChoiceTextDelta(delta)) {
            hasReadableTextOnTruncatedChunk = true;
          }
          continue;
        }

        const toolCalls = delta?.tool_calls;
        if (Array.isArray(toolCalls)) {
          const keptCalls: CompletionsToolCallDelta[] = [];
          for (const call of toolCalls) {
            if (!call || typeof call !== "object") continue;
            const callIndex = typeof call.index === "number" ? call.index : 0;
            const slotKey = `${choiceIndex}:${callIndex}`;

            const explicitId =
              typeof call.id === "string" && call.id.trim().length > 0 ? call.id.trim() : undefined;
            const existingId = seenCallIdsByChoiceSlot.get(slotKey);

            if (existingId) {
              // 槽位已确认 ID：保持原 ID 或锁死为首个确认 ID，防止中途变换 ID 拆出重复调用
              if (explicitId) {
                call.id = existingId;
              } else if (typeof call.id === "string") {
                delete call.id;
              }
              decodeAliasForCall(choiceIndex, call);
              keptCalls.push(call);
            } else if (explicitId) {
              // 首次收到该槽位真实 ID（首帧或晚到）：先回填并按序放行此前暂存分片，再放行当前帧
              seenCallIdsByChoiceSlot.set(slotKey, explicitId);
              call.id = explicitId;
              drainBufferedSlotCalls(choiceIndex, callIndex, explicitId, prefixChunks);
              decodeAliasForCall(choiceIndex, call);
              keptCalls.push(call);
            } else {
              if (typeof call.id === "string") {
                delete call.id;
              }
              const fn = call.function;
              const existingPending = pendingCallsByChoice.get(choiceIndex)?.get(callIndex);
              const hasStartPayload =
                Boolean(existingPending) ||
                Boolean(fn && typeof fn.name === "string" && fn.name.length > 0) ||
                Boolean(fn && typeof fn.arguments === "string" && fn.arguments.length > 0) ||
                call.type === "function";
              if (hasStartPayload) {
                let choiceSlots = pendingCallsByChoice.get(choiceIndex);
                if (!choiceSlots) {
                  choiceSlots = new Map<number, CompletionsToolCallDelta[]>();
                  pendingCallsByChoice.set(choiceIndex, choiceSlots);
                }
                let queue = choiceSlots.get(callIndex);
                if (!queue) {
                  queue = [];
                  choiceSlots.set(callIndex, queue);
                }
                queue.push(call);
                bufferedAnyCall = true;
              } else {
                decodeAliasForCall(choiceIndex, call);
                keptCalls.push(call);
              }
            }
          }

          if (keptCalls.length > 0) {
            delta.tool_calls = keptCalls;
          } else {
            delete delta.tool_calls;
          }
        }

        if (finishReason) {
          flushChoicePendingCalls(choiceIndex, prefixChunks);
          const names = pendingNames.get(choiceIndex);
          if (hasAliases && names) {
            if (names.size > 0 && delta) {
              const extraCalls = (delta.tool_calls ??= []);
              for (const [callIndex, buffered] of names) {
                extraCalls.push({
                  index: callIndex,
                  function: { name: codec.decode(buffered) }
                });
              }
            }
            pendingNames.delete(choiceIndex);
          }
        }
      }
    }

    if (sawLengthTruncation) {
      // 若截断帧同时携带最后一段可读文本，先放行纯文本帧供用户查看，随后立即抛出不可重试截断异常，绝不执行任何工具。
      if (hasReadableTextOnTruncatedChunk) {
        yield chunk;
      }
      throw createOpenAICompletionsLengthTruncatedError(lastChunkId);
    }

    for (const prefixChunk of prefixChunks) {
      yield prefixChunk;
    }

    if (bufferedAnyCall) {
      const hasUsage = Boolean((chunk as { usage?: unknown }).usage);
      const hasMeaningfulChoice =
        Array.isArray(chunk?.choices) &&
        chunk.choices.some(
          (choice) => Boolean(choice.finish_reason) || hasNonEmptyChoiceDeltaPayload(choice.delta)
        );
      if (!hasUsage && !hasMeaningfulChoice) {
        continue;
      }
    }

    yield chunk;
  }

  // 流结束兜底：若代理未下发 finish_reason，先为仍无真实 ID 的暂存槽位分配稳定 ID 并放行
  if (pendingCallsByChoice.size > 0) {
    const trailingIdChunks: CompletionsChunk[] = [];
    for (const choiceIndex of Array.from(pendingCallsByChoice.keys())) {
      flushChoicePendingCalls(choiceIndex, trailingIdChunks);
    }
    for (const trailingChunk of trailingIdChunks) {
      yield trailingChunk;
    }
  }

  // 防御部分代理流式结束未下发 finish_reason 时丢失暂缓名称
  if (hasAliases && pendingNames.size > 0) {
    const trailingChoices: CompletionsChunk["choices"] = [];
    for (const [choiceIndex, names] of pendingNames) {
      if (names.size === 0) continue;
      trailingChoices.push({
        index: choiceIndex,
        delta: {
          tool_calls: Array.from(names.entries()).map(([callIndex, buffered]) => ({
            index: callIndex,
            function: { name: codec.decode(buffered) }
          }))
        },
        finish_reason: null
      });
    }
    if (trailingChoices.length > 0) {
      yield {
        id: lastChunkId,
        object: "chat.completion.chunk",
        created: lastCreated,
        model: lastModel,
        choices: trailingChoices
      } as CompletionsChunk;
    }
  }
}

export interface OpenAICompletionsIncompleteError extends Error {
  code: string;
  type: string;
  finishReason: string;
  incompleteReason: string;
  responseId?: string;
}

/**
 * 构造 OpenAI Chat Completions 输出达到长度上限（`finish_reason: "length"`）时的不可重试结构化异常，
 * 阻止上层把截断回合当作正常完成或继续执行被截断的工具调用。
 *
 * @author ding.shichen
 */
export function createOpenAICompletionsLengthTruncatedError(
  responseId?: string
): OpenAICompletionsIncompleteError {
  const err = new Error(
    "OpenAI Chat Completions 输出未完成（finish_reason=length / max_output_tokens）：已达到最大输出长度上限，回答或工具调用被截断。"
  ) as OpenAICompletionsIncompleteError;
  err.name = "OpenAICompletionsIncompleteError";
  err.code = "length";
  err.type = "response.incomplete";
  err.finishReason = "length";
  err.incompleteReason = "max_output_tokens";
  if (responseId) err.responseId = responseId;
  return err;
}

function isLengthFinishReason(reason: unknown): boolean {
  return typeof reason === "string" && reason.trim().toLowerCase() === "length";
}

function hasReadableChoiceTextDelta(
  delta: { content?: unknown; reasoning_content?: unknown; reasoning?: unknown } | undefined
): boolean {
  if (!delta || typeof delta !== "object") return false;
  if (typeof delta.content === "string" && delta.content.length > 0) return true;
  const rec = delta as unknown as Record<string, unknown>;
  if (typeof rec.reasoning_content === "string" && rec.reasoning_content.length > 0) return true;
  if (typeof rec.reasoning === "string" && rec.reasoning.length > 0) return true;
  return false;
}

/**
 * 解码非流式 OpenAI Chat Completions 响应中的工具别名，并为缺失 `id` 的工具调用补齐稳定 `id`。
 *
 * @author ding.shichen
 */
export function decodeOpenAICompletionsResponse(
  response: CompletionsResponse,
  codec: OpenAIToolNameCodec
): CompletionsResponse {
  const hasAliases = codec.hasAliases();
  if (!response || !Array.isArray(response.choices)) return response;
  for (const choice of response.choices) {
    if (isLengthFinishReason(choice?.finish_reason)) {
      throw createOpenAICompletionsLengthTruncatedError(response.id);
    }
    const toolCalls = choice?.message?.tool_calls;
    if (!Array.isArray(toolCalls)) continue;
    for (const call of toolCalls) {
      if (!call || typeof call !== "object") continue;
      if (typeof call.id !== "string" || call.id.trim().length === 0) {
        call.id = createId("tc");
      }
      if (hasAliases && call.type === "function" && typeof call.function?.name === "string") {
        call.function.name = codec.decode(call.function.name);
      }
    }
  }
  return response;
}

/**
 * 编码 OpenAI Responses API 出站请求中的 `tools`、`input` 历史 `function_call` 与 `tool_choice`。
 *
 * @author ding.shichen
 */
export function encodeOpenAIResponsesToolNames(
  request: Record<string, unknown>
): { request: Record<string, unknown>; codec: OpenAIToolNameCodec } {
  const initialNames: string[] = [];
  if (Array.isArray(request.tools)) {
    for (const tool of request.tools) {
      if (
        tool &&
        typeof tool === "object" &&
        (tool as Record<string, unknown>).type === "function" &&
        typeof (tool as Record<string, unknown>).name === "string"
      ) {
        initialNames.push((tool as { name: string }).name);
      }
    }
  }

  const codec = createOpenAIToolNameCodec(initialNames);
  let changed = false;

  const tools = Array.isArray(request.tools)
    ? request.tools.map((tool) => {
        if (
          tool &&
          typeof tool === "object" &&
          (tool as Record<string, unknown>).type === "function" &&
          typeof (tool as Record<string, unknown>).name === "string"
        ) {
          const rawName = (tool as { name: string }).name;
          const encoded = codec.encode(rawName);
          if (encoded !== rawName) {
            changed = true;
            return {
              ...(tool as Record<string, unknown>),
              name: encoded
            };
          }
        }
        return tool;
      })
    : request.tools;

  const input = Array.isArray(request.input)
    ? request.input.map((item) => {
        if (
          item &&
          typeof item === "object" &&
          (item as Record<string, unknown>).type === "function_call" &&
          typeof (item as Record<string, unknown>).name === "string"
        ) {
          const rawName = (item as { name: string }).name;
          const encoded = codec.encode(rawName);
          if (encoded !== rawName) {
            changed = true;
            return {
              ...(item as Record<string, unknown>),
              name: encoded
            };
          }
        }
        return item;
      })
    : request.input;

  let toolChoice = request.tool_choice;
  if (toolChoice && typeof toolChoice === "object" && !Array.isArray(toolChoice)) {
    const choiceRec = toolChoice as Record<string, unknown>;
    if (choiceRec.type === "function" && typeof choiceRec.name === "string") {
      const encoded = codec.encode(choiceRec.name);
      if (encoded !== choiceRec.name) {
        changed = true;
        toolChoice = { ...choiceRec, name: encoded };
      }
    } else if (choiceRec.type === "allowed_tools" && Array.isArray(choiceRec.tools)) {
      let allowedChanged = false;
      const nextAllowedTools = choiceRec.tools.map((t) => {
        if (
          t &&
          typeof t === "object" &&
          (t as Record<string, unknown>).type === "function" &&
          typeof (t as Record<string, unknown>).name === "string"
        ) {
          const rawName = (t as { name: string }).name;
          const encoded = codec.encode(rawName);
          if (encoded !== rawName) {
            allowedChanged = true;
            return { ...(t as Record<string, unknown>), name: encoded };
          }
        }
        return t;
      });
      if (allowedChanged) {
        changed = true;
        toolChoice = { ...choiceRec, tools: nextAllowedTools };
      }
    }
  }

  if (!changed) {
    return { request, codec };
  }

  return {
    request: {
      ...request,
      ...(tools !== undefined ? { tools } : {}),
      ...(input !== undefined ? { input } : {}),
      ...(toolChoice !== undefined ? { tool_choice: toolChoice } : {})
    },
    codec
  };
}

function decodeResponsesFunctionCallItem(item: unknown, codec: OpenAIToolNameCodec): void {
  if (!item || typeof item !== "object") return;
  const rec = item as Record<string, unknown>;
  if (rec.type === "function_call") {
    if (typeof rec.name === "string") {
      rec.name = codec.decode(rec.name);
    }
    if (typeof rec.call_id !== "string" || rec.call_id.trim().length === 0) {
      rec.call_id = createId("tc");
    }
  }
}

/**
 * 解码非流式 OpenAI Responses 响应中的 `output[].function_call.name`。
 *
 * @author ding.shichen
 */
export function decodeOpenAIResponsesObject(
  response: unknown,
  codec: OpenAIToolNameCodec
): unknown {
  if (!response || typeof response !== "object") return response;
  const rec = response as Record<string, unknown>;
  if (Array.isArray(rec.output)) {
    for (const item of rec.output) {
      decodeResponsesFunctionCallItem(item, codec);
    }
  }
  return response;
}

/**
 * 解码流式 OpenAI Responses SSE 事件中的 `function_call.name`。
 *
 * @author ding.shichen
 */
export async function* decodeOpenAIResponsesStream(
  stream: AsyncIterable<unknown>,
  codec: OpenAIToolNameCodec
): AsyncGenerator<unknown> {
  const hasAliases = codec.hasAliases();
  for await (const event of stream) {
    if (event && typeof event === "object") {
      const rec = event as Record<string, unknown>;
      if (rec.item && typeof rec.item === "object") {
        if (hasAliases || (rec.item as Record<string, unknown>).type === "function_call") {
          decodeResponsesFunctionCallItem(rec.item, codec);
        }
      }
      if (rec.response && typeof rec.response === "object") {
        decodeOpenAIResponsesObject(rec.response, codec);
      }
    }
    yield event;
  }
}
