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

/**
 * 包装 OpenAI Chat Completions 流式响应：
 * 1) 为省略 `tool_calls[].id` 的自定义兼容端点在槽位首帧补齐稳定 `id`，避免上下游 ID 失配；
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
  let lastChunkId = "chatcmpl_reconciled";
  let lastModel = "";
  let lastCreated = 0;

  for await (const chunk of stream) {
    if (typeof chunk?.id === "string" && chunk.id) lastChunkId = chunk.id;
    if (typeof chunk?.model === "string" && chunk.model) lastModel = chunk.model;
    if (typeof chunk?.created === "number" && chunk.created) lastCreated = chunk.created;

    if (Array.isArray(chunk?.choices)) {
      for (const choice of chunk.choices) {
        const choiceIndex = typeof choice.index === "number" ? choice.index : 0;
        const delta = choice.delta;
        const finishReason = choice.finish_reason;
        const names = hasAliases
          ? (pendingNames.get(choiceIndex) ?? new Map<number, string>())
          : undefined;
        if (hasAliases && names) {
          pendingNames.set(choiceIndex, names);
        }

        const toolCalls = delta?.tool_calls;
        if (Array.isArray(toolCalls)) {
          for (const call of toolCalls) {
            if (!call || typeof call !== "object") continue;
            const callIndex = typeof call.index === "number" ? call.index : 0;
            const slotKey = `${choiceIndex}:${callIndex}`;

            // 1) 为省略 tool_calls[].id 的兼容端点在槽位首帧补齐稳定 id
            const explicitId =
              typeof call.id === "string" && call.id.trim().length > 0 ? call.id.trim() : undefined;
            if (explicitId) {
              seenCallIdsByChoiceSlot.set(slotKey, explicitId);
            } else if (!seenCallIdsByChoiceSlot.has(slotKey)) {
              const fn = call.function;
              const hasStartPayload =
                Boolean(fn && typeof fn.name === "string" && fn.name.length > 0) ||
                Boolean(fn && typeof fn.arguments === "string" && fn.arguments.length > 0) ||
                call.type === "function";
              if (hasStartPayload) {
                const syntheticId = createId("tc");
                seenCallIdsByChoiceSlot.set(slotKey, syntheticId);
                call.id = syntheticId;
              }
            }

            // 2) 工具别名流式解码（仅当本次请求存在改名工具时生效）
            if (!hasAliases || !names) continue;
            const fn = call.function;
            if (!fn) continue;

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
          }
        }

        if (hasAliases && names && finishReason) {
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

    yield chunk;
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
