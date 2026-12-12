import { createHash } from "node:crypto";
import { ChatOpenAICompletions, type OpenAIClient } from "@langchain/openai";

type StreamingRequest = OpenAIClient.Chat.ChatCompletionCreateParamsStreaming;
type NonStreamingRequest = OpenAIClient.Chat.ChatCompletionCreateParamsNonStreaming;
type Chunk = OpenAIClient.Chat.Completions.ChatCompletionChunk;
type Completion = OpenAIClient.Chat.Completions.ChatCompletion;

const VALID_NAME = /^[a-zA-Z0-9_-]{1,64}$/;

/**
 * 智谱接口只接受有限字符的工具名。
 * 这里只在发请求和收回结果时做双向改名，权限、审批和工作流继续使用原名。
 */
export class GlmChatCompletions extends ChatOpenAICompletions {
  /** 流式请求发出前改写工具名，收回工具调用时再还原。 */
  override completionWithRetry(request: StreamingRequest, options?: OpenAIClient.RequestOptions): Promise<AsyncIterable<Chunk>>;
  /** 非流式请求使用同一套工具名改写和还原。 */
  override completionWithRetry(request: NonStreamingRequest, options?: OpenAIClient.RequestOptions): Promise<Completion>;
  /** 统一实现两种重载：请求里的名字换成供应商可接受的别名，响应再换回原名。 */
  override async completionWithRetry(
    request: StreamingRequest | NonStreamingRequest,
    options?: OpenAIClient.RequestOptions
  ): Promise<AsyncIterable<Chunk> | Completion> {
    const aliases = new Map<string, string>();
    const originals = new Map<string, string>();
    const reserved = new Set(request.tools?.flatMap((tool) => tool.type === "function" ? [tool.function.name] : []));
    const encode = (name: string): string => {
      if (VALID_NAME.test(name)) return name;
      const existing = aliases.get(name);
      if (existing !== undefined) return existing;
      const prefix = name.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 39);
      let salt = 0;
      let alias: string;
      do {
        const hash = createHash("sha256").update(JSON.stringify([name, salt++])).digest("hex").slice(0, 24);
        alias = `${prefix}_${hash}`;
      } while (reserved.has(alias) || originals.has(alias));
      aliases.set(name, alias);
      originals.set(alias, name);
      return alias;
    };
    const tools = request.tools?.map((tool) => tool.type === "function"
      ? { ...tool, function: { ...tool.function, name: encode(tool.function.name) } }
      : tool);
    const offeredNames = new Map(originals);
    const decode = (name: string) => offeredNames.get(name) ?? name;
    const messages = request.messages.map((message) => {
      const encoded = { ...message };
      if ("name" in encoded && typeof encoded.name === "string") encoded.name = encode(encoded.name);
      if (encoded.role === "assistant" && encoded.tool_calls) {
        // 智谱把带 name、正文为 "" 的工具回放报成 tools[0].function.name 缺失；空正文要变成 null
        if (encoded.content === "" || (Array.isArray(encoded.content) && encoded.content.length === 0)) {
          encoded.content = null;
        }
        encoded.tool_calls = encoded.tool_calls.map((call) => call.type === "function"
          ? { ...call, function: { ...call.function, name: encode(call.function.name) } }
          : call);
      }
      return encoded;
    });
    const choice = request.tool_choice;
    const tool_choice = typeof choice === "object" && choice?.type === "function"
      ? { ...choice, function: { ...choice.function, name: encode(choice.function.name) } }
      : choice;
    if (request.stream) {
      const stream = await super.completionWithRetry({ ...request, tools, messages, tool_choice }, options);
      if (offeredNames.size === 0) return stream;
      return (async function* () {
        const pending = new Map<number, Map<number, string>>();
        for await (const chunk of stream) {
          for (const { index, delta, finish_reason } of chunk.choices) {
            const names = pending.get(index) ?? new Map<number, string>();
            pending.set(index, names);
            for (const call of delta.tool_calls ?? []) {
              const fn = call.function;
              if (!fn?.name) continue;
              const name = (names.get(call.index) ?? "") + fn.name;
              if (!offeredNames.has(name) && [...offeredNames.keys()].some((alias) => alias.startsWith(name))) {
                names.set(call.index, name);
                delete fn.name;
              } else {
                names.delete(call.index);
                fn.name = decode(name);
              }
            }
            if (finish_reason) {
              for (const [callIndex, name] of names) {
                (delta.tool_calls ??= []).push({ index: callIndex, function: { name } });
              }
              pending.delete(index);
            }
          }
          yield chunk;
        }
      })();
    }
    const response = await super.completionWithRetry({ ...request, tools, messages, tool_choice }, options);
    for (const { message } of response.choices) {
      for (const call of message.tool_calls ?? []) {
        if (call.type === "function") call.function.name = decode(call.function.name);
      }
    }
    return response;
  }
}
