/**
 * OpenAI Chat Completions / DeepSeek 兼容多模态内容块规范化工具。
 *
 * `@langchain/openai` 的 `convertMessagesToCompletionsMessageParams` 在非 v1 输出路径下
 * 仅转换携带 `source_type` 的旧版 DataContentBlock，导致 `read_file` 等工具返回的标准
 * `{ type: "image", mimeType, data }` 与 `{ type: "file", mimeType, data }` 块被原样透传，
 * 进而触发上游接口（如 DeepSeek V4.1）422 反序列化失败：
 * `unknown variant 'image', expected one of 'text', 'image_url', 'file'`。
 *
 * 本模块在请求发出前及中控 LLM 透传网关处统一将此类内容块规范化为 OpenAI Chat Completions
 * 协议标准格式（`image_url` / `file` / `input_audio`）。
 *
 * @author ding.shichen
 */
import { AsyncLocalStorage } from "node:async_hooks";
import type { CallbackManagerForLLMRun } from "@langchain/core/callbacks/manager";
import type { BaseMessage } from "@langchain/core/messages";
import type { ChatOpenAICompletions, OpenAIClient } from "@langchain/openai";

type OpenAIImageDetail = "auto" | "low" | "high";

function readNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function toBase64String(data: unknown): string | undefined {
  if (typeof data === "string") {
    const cleaned = data.replace(/\s+/g, "");
    return cleaned.length > 0 ? cleaned : undefined;
  }
  if (ArrayBuffer.isView(data)) {
    return Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString("base64");
  }
  return undefined;
}

function toDataUrl(data: unknown, mimeType: string): string | undefined {
  if (typeof data === "string") {
    const trimmed = data.trim();
    if (!trimmed) return undefined;
    if (/^data:/i.test(trimmed)) return trimmed;
    const cleaned = trimmed.replace(/\s+/g, "");
    return cleaned ? `data:${mimeType};base64,${cleaned}` : undefined;
  }
  const b64 = toBase64String(data);
  return b64 ? `data:${mimeType};base64,${b64}` : undefined;
}

function extractImageDetail(rec: Record<string, unknown>): OpenAIImageDetail | undefined {
  const metadata =
    rec.metadata && typeof rec.metadata === "object"
      ? (rec.metadata as Record<string, unknown>)
      : undefined;
  const raw = rec.detail ?? metadata?.detail;
  if (raw === "auto" || raw === "low" || raw === "high") {
    return raw;
  }
  return undefined;
}

function extractCacheControl(rec: Record<string, unknown>): Record<string, unknown> | undefined {
  if (rec.cache_control && typeof rec.cache_control === "object") {
    return rec.cache_control as Record<string, unknown>;
  }
  return undefined;
}

function defaultFilenameForMime(mimeType: string): string {
  const clean = mimeType.split(";")[0]?.trim().toLowerCase() ?? "";
  switch (clean) {
    case "application/pdf":
      return "document.pdf";
    case "image/png":
      return "image.png";
    case "image/jpeg":
      return "image.jpg";
    case "image/webp":
      return "image.webp";
    case "image/gif":
      return "image.gif";
    case "text/plain":
      return "file.txt";
    case "text/csv":
      return "file.csv";
    case "application/json":
      return "file.json";
    default:
      return "attachment.bin";
  }
}

function extractFilename(rec: Record<string, unknown>, mimeType: string): string {
  const metadata =
    rec.metadata && typeof rec.metadata === "object"
      ? (rec.metadata as Record<string, unknown>)
      : undefined;
  return (
    readNonEmptyString(rec.filename) ??
    readNonEmptyString(rec.name) ??
    readNonEmptyString(metadata?.filename) ??
    readNonEmptyString(metadata?.name) ??
    defaultFilenameForMime(mimeType)
  );
}

function buildImageUrlPart(
  url: string,
  detail?: OpenAIImageDetail,
  cacheControl?: Record<string, unknown>
): Record<string, unknown> {
  return {
    type: "image_url",
    image_url: {
      url,
      ...(detail ? { detail } : {})
    },
    ...(cacheControl ? { cache_control: cacheControl } : {})
  };
}

/**
 * 将单条消息内容块规范化为 OpenAI Chat Completions 兼容结构；若本身已兼容则返回原引用。
 *
 * @author ding.shichen
 */
export function normalizeOpenAICompletionsContentPart(part: unknown): unknown {
  if (!part || typeof part !== "object") {
    return part;
  }
  const rec = part as Record<string, unknown>;
  const type = typeof rec.type === "string" ? rec.type : "";
  const cacheControl = extractCacheControl(rec);

  if (type === "image_url") {
    if (typeof rec.image_url === "string") {
      const url = rec.image_url.trim();
      if (url) {
        return buildImageUrlPart(url, extractImageDetail(rec), cacheControl);
      }
      return { type: "text", text: "[image]" };
    }
    return part;
  }

  if (type === "image") {
    const detail = extractImageDetail(rec);
    const directUrl = readNonEmptyString(rec.url);
    if (directUrl) {
      return buildImageUrlPart(directUrl, detail, cacheControl);
    }

    const mimeType =
      readNonEmptyString(rec.mimeType) ??
      readNonEmptyString(rec.mime_type) ??
      readNonEmptyString(rec.media_type) ??
      "image/png";
    const dataUrl = toDataUrl(rec.data, mimeType);
    if (dataUrl) {
      return buildImageUrlPart(dataUrl, detail, cacheControl);
    }

    // 兼容 Anthropic 风格 { type: "image", source: { type: "base64" | "url", ... } }
    if (rec.source && typeof rec.source === "object") {
      const src = rec.source as Record<string, unknown>;
      const srcUrl = readNonEmptyString(src.url);
      if (srcUrl) {
        return buildImageUrlPart(srcUrl, detail, cacheControl);
      }
      const srcMime =
        readNonEmptyString(src.media_type) ??
        readNonEmptyString(src.mime_type) ??
        readNonEmptyString(src.mimeType) ??
        mimeType;
      const srcDataUrl = toDataUrl(src.data, srcMime);
      if (srcDataUrl) {
        return buildImageUrlPart(srcDataUrl, detail, cacheControl);
      }
    }

    return { type: "text", text: "[image]" };
  }

  if (type === "file") {
    if (rec.file && typeof rec.file === "object") {
      return part;
    }

    const mimeType =
      readNonEmptyString(rec.mimeType) ??
      readNonEmptyString(rec.mime_type) ??
      readNonEmptyString(rec.media_type) ??
      "application/octet-stream";
    const fileData = toDataUrl(rec.data, mimeType);
    if (fileData) {
      return {
        type: "file",
        file: {
          filename: extractFilename(rec, mimeType),
          file_data: fileData
        },
        ...(cacheControl ? { cache_control: cacheControl } : {})
      };
    }

    const fileId =
      readNonEmptyString(rec.fileId) ??
      (rec.source_type === "id" ? readNonEmptyString(rec.id) : undefined);
    if (fileId) {
      return {
        type: "file",
        file: { file_id: fileId },
        ...(cacheControl ? { cache_control: cacheControl } : {})
      };
    }

    const directUrl = readNonEmptyString(rec.url);
    if (directUrl) {
      if (/^data:/i.test(directUrl)) {
        return {
          type: "file",
          file: {
            filename: extractFilename(rec, mimeType),
            file_data: directUrl
          },
          ...(cacheControl ? { cache_control: cacheControl } : {})
        };
      }
      return { type: "text", text: `[file: ${directUrl}]` };
    }

    return { type: "text", text: "[file]" };
  }

  if (type === "document" && rec.source && typeof rec.source === "object") {
    const src = rec.source as Record<string, unknown>;
    if (src.type === "text" && typeof src.data === "string") {
      return {
        type: "text",
        text: src.data,
        ...(cacheControl ? { cache_control: cacheControl } : {})
      };
    }
    const mimeType =
      readNonEmptyString(src.media_type) ??
      readNonEmptyString(src.mime_type) ??
      readNonEmptyString(src.mimeType) ??
      "application/pdf";
    const fileData = toDataUrl(src.data, mimeType);
    if (fileData) {
      return {
        type: "file",
        file: {
          filename: extractFilename(rec, mimeType),
          file_data: fileData
        },
        ...(cacheControl ? { cache_control: cacheControl } : {})
      };
    }
    return { type: "text", text: "[document]" };
  }

  if (type === "audio") {
    const b64 = toBase64String(rec.data);
    if (b64) {
      const mimeType =
        readNonEmptyString(rec.mimeType) ??
        readNonEmptyString(rec.mime_type) ??
        "audio/wav";
      const subtype = mimeType.split("/")[1]?.split(";")[0]?.trim().toLowerCase();
      const format = subtype === "mp3" || subtype === "mpeg" ? "mp3" : "wav";
      return {
        type: "input_audio",
        input_audio: {
          data: b64,
          format
        },
        ...(cacheControl ? { cache_control: cacheControl } : {})
      };
    }
    return { type: "text", text: "[audio]" };
  }

  return part;
}

/**
 * 规范化 OpenAI Chat Completions 请求中的 `messages` 数组；若全部内容块已兼容则零拷贝返回原数组。
 *
 * @author ding.shichen
 */
export function normalizeOpenAICompletionsMessages<T extends { content?: unknown }>(
  messages: readonly T[]
): T[] {
  let messagesChanged = false;
  const nextMessages = messages.map((message) => {
    if (!message || typeof message !== "object" || !Array.isArray(message.content)) {
      return message;
    }
    let contentChanged = false;
    const nextContent = message.content.map((part) => {
      const normalized = normalizeOpenAICompletionsContentPart(part);
      if (normalized !== part) {
        contentChanged = true;
      }
      return normalized;
    });
    if (!contentChanged) {
      return message;
    }
    messagesChanged = true;
    return {
      ...message,
      content: nextContent
    };
  });
  return messagesChanged ? nextMessages : (messages as T[]);
}

const completionsReasoningSlot = new AsyncLocalStorage<ReadonlyArray<string | undefined>>();

function extractMessageReasoningContent(message: BaseMessage): string | undefined {
  const additional = message.additional_kwargs as Record<string, unknown> | undefined;
  if (additional) {
    if (
      Object.prototype.hasOwnProperty.call(additional, "reasoning_content") &&
      typeof additional.reasoning_content === "string" &&
      additional.reasoning_content.length > 0
    ) {
      return additional.reasoning_content;
    }
    if (typeof additional.reasoning === "string" && additional.reasoning.length > 0) {
      return additional.reasoning;
    }
    if (
      Object.prototype.hasOwnProperty.call(additional, "reasoning_content") &&
      typeof additional.reasoning_content === "string"
    ) {
      return additional.reasoning_content;
    }
  }
  if (Array.isArray(message.content)) {
    const parts: string[] = [];
    for (const block of message.content) {
      if (!block || typeof block !== "object") continue;
      const rec = block as Record<string, unknown>;
      if (rec.type === "reasoning_content" && typeof rec.reasoning_content === "string") {
        parts.push(rec.reasoning_content);
      } else if (rec.type === "reasoning" && typeof rec.reasoning === "string") {
        parts.push(rec.reasoning);
      } else if (rec.type === "thinking" && typeof rec.thinking === "string") {
        parts.push(rec.thinking);
      }
    }
    if (parts.length > 0) {
      return parts.join("");
    }
  }
  return undefined;
}

/**
 * 提取与 `convertMessagesToCompletionsMessageParams` 输出顺序对齐的 `reasoning_content` 数组；
 * 兼容含 `additional_kwargs.audio.id` 被拆分为两条消息的特殊场景，保证下标严格对齐。
 *
 * @author ding.shichen
 */
function extractReasoningByCompletionsMessage(
  messages: readonly BaseMessage[]
): Array<string | undefined> {
  const result: Array<string | undefined> = [];
  for (const message of messages) {
    result.push(extractMessageReasoningContent(message));
    const audio = message.additional_kwargs?.audio;
    if (audio && typeof audio === "object" && "id" in audio) {
      result.push(undefined);
    }
  }
  return result;
}

/**
 * 将按原消息下标对齐的 `reasoning_content` 回填到 Chat Completions 请求中的 assistant 消息；
 * 保留消息顺序与已有字段，若无变更则零拷贝返回原数组。
 *
 * @author ding.shichen
 */
function attachReasoningContentToMessages<
  T extends { role?: unknown; reasoning_content?: unknown }
>(messages: readonly T[], carried: ReadonlyArray<string | undefined>): T[] {
  if (carried.length !== messages.length) {
    return messages as T[];
  }
  let changed = false;
  const next = messages.map((message, index) => {
    const reasoning = carried[index];
    if (
      reasoning === undefined ||
      !message ||
      typeof message !== "object" ||
      message.role !== "assistant" ||
      message.reasoning_content !== undefined
    ) {
      return message;
    }
    changed = true;
    return {
      ...message,
      reasoning_content: reasoning
    };
  });
  return changed ? next : (messages as T[]);
}

async function* runAsyncGeneratorWithReasoning<T>(
  carried: ReadonlyArray<string | undefined>,
  factory: () => AsyncGenerator<T>
): AsyncGenerator<T> {
  const iterator = completionsReasoningSlot.run(carried, factory);
  try {
    while (true) {
      const step = await completionsReasoningSlot.run(carried, () => iterator.next());
      if (step.done) return;
      yield step.value;
    }
  } finally {
    await completionsReasoningSlot.run(carried, () => iterator.return?.(undefined as never));
  }
}

function preserveProviderReasoningField(
  converted: BaseMessage,
  rawSource: unknown
): BaseMessage {
  if (!rawSource || typeof rawSource !== "object") {
    return converted;
  }
  const src = rawSource as Record<string, unknown>;
  const rawReasoning = src.reasoning;
  if (rawReasoning === undefined || rawReasoning === null) {
    return converted;
  }
  if (typeof rawReasoning === "string" && rawReasoning.length === 0) {
    return converted;
  }
  const kw = (converted.additional_kwargs ?? {}) as Record<string, unknown>;
  if (kw.reasoning === undefined) {
    converted.additional_kwargs = {
      ...kw,
      reasoning: rawReasoning
    };
  }
  return converted;
}

export interface PatchOpenAICompletionsOptions {
  /** 是否在续轮请求中将历史助手消息的 `reasoning_content` 按原顺序回传给上游。 */
  preserveReasoningContent?: boolean;
  /** 指定 Chat Completions 出站请求使用的输出上限字段名（严格互斥，不同时下发两个字段）。 */
  maxTokensField?: "max_tokens" | "max_completion_tokens";
}

/**
 * 为 `ChatOpenAICompletions` 及其子类（`ChatDeepSeek`、`GlmChatCompletions`）注入多模态内容块规范化，
 * 确保工具消息与用户消息中的标准 `image` / `file` / `audio` 块均被转换为 OpenAI 兼容协议格式；
 * 当 `preserveReasoningContent` 启用时，同步在续轮请求中保留历史助手消息的 `reasoning_content`；
 * 当 `maxTokensField` 指定时，按协议能力精确下发 `max_completion_tokens` 或 `max_tokens`。
 *
 * @author ding.shichen
 */
export function patchOpenAICompletionsMultimodalContent<T extends ChatOpenAICompletions>(
  model: T,
  options: PatchOpenAICompletionsOptions = {}
): T {
  const preserveReasoningContent = Boolean(options.preserveReasoningContent);
  const maxTokensField = options.maxTokensField;

  if (maxTokensField) {
    const origInvocationParams = model.invocationParams.bind(model);
    model.invocationParams = function (callOptions, extra) {
      const params = origInvocationParams(callOptions, extra) as unknown as Record<string, unknown>;
      const limit = params.max_completion_tokens ?? params.max_tokens;
      if (limit !== undefined) {
        if (maxTokensField === "max_completion_tokens") {
          delete params.max_tokens;
          params.max_completion_tokens = limit;
        } else {
          delete params.max_completion_tokens;
          params.max_tokens = limit;
        }
      }
      return params as ReturnType<typeof origInvocationParams>;
    } as T["invocationParams"];
  }

  if (preserveReasoningContent) {
    const origGenerate = model._generate.bind(model);
    model._generate = (
      messages: BaseMessage[],
      callOptions: T["ParsedCallOptions"],
      runManager?: CallbackManagerForLLMRun
    ) => {
      const carried = extractReasoningByCompletionsMessage(messages);
      return completionsReasoningSlot.run(carried, () =>
        origGenerate(messages, callOptions, runManager)
      );
    };

    const origStreamChunks = model._streamResponseChunks.bind(model);
    model._streamResponseChunks = function (
      messages: BaseMessage[],
      callOptions: T["ParsedCallOptions"],
      runManager?: CallbackManagerForLLMRun
    ) {
      const carried = extractReasoningByCompletionsMessage(messages);
      return runAsyncGeneratorWithReasoning(carried, () =>
        origStreamChunks(messages, callOptions, runManager)
      );
    };

    const modelWithEvents = model as unknown as {
      _streamChatModelEvents?: (
        messages: BaseMessage[],
        callOptions: T["ParsedCallOptions"],
        runManager?: CallbackManagerForLLMRun
      ) => AsyncGenerator<unknown>;
    };
    if (typeof modelWithEvents._streamChatModelEvents === "function") {
      const origStreamEvents = modelWithEvents._streamChatModelEvents.bind(model);
      modelWithEvents._streamChatModelEvents = function (
        messages: BaseMessage[],
        callOptions: T["ParsedCallOptions"],
        runManager?: CallbackManagerForLLMRun
      ) {
        const carried = extractReasoningByCompletionsMessage(messages);
        return runAsyncGeneratorWithReasoning(carried, () =>
          origStreamEvents(messages, callOptions, runManager)
        );
      };
    }
  }

  const modelWithConverters = model as unknown as {
    _convertCompletionsDeltaToBaseMessageChunk?: (
      delta: Record<string, unknown>,
      rawResponse: unknown,
      defaultRole?: unknown
    ) => BaseMessage;
    _convertCompletionsMessageToBaseMessage?: (
      message: Record<string, unknown>,
      rawResponse: unknown
    ) => BaseMessage;
  };
  if (typeof modelWithConverters._convertCompletionsDeltaToBaseMessageChunk === "function") {
    const origConvertDelta =
      modelWithConverters._convertCompletionsDeltaToBaseMessageChunk.bind(model);
    modelWithConverters._convertCompletionsDeltaToBaseMessageChunk = function (
      delta,
      rawResponse,
      defaultRole
    ) {
      const converted = origConvertDelta(delta, rawResponse, defaultRole);
      return preserveProviderReasoningField(converted, delta);
    };
  }
  if (typeof modelWithConverters._convertCompletionsMessageToBaseMessage === "function") {
    const origConvertMessage =
      modelWithConverters._convertCompletionsMessageToBaseMessage.bind(model);
    modelWithConverters._convertCompletionsMessageToBaseMessage = function (
      message,
      rawResponse
    ) {
      const converted = origConvertMessage(message, rawResponse);
      return preserveProviderReasoningField(converted, message);
    };
  }

  const origCompletionWithRetry = model.completionWithRetry.bind(model) as (
    request:
      | OpenAIClient.Chat.ChatCompletionCreateParamsStreaming
      | OpenAIClient.Chat.ChatCompletionCreateParamsNonStreaming,
    requestOptions?: OpenAIClient.RequestOptions
  ) => Promise<
    | AsyncIterable<OpenAIClient.Chat.Completions.ChatCompletionChunk>
    | OpenAIClient.Chat.Completions.ChatCompletion
  >;
  model.completionWithRetry = ((
    request:
      | OpenAIClient.Chat.ChatCompletionCreateParamsStreaming
      | OpenAIClient.Chat.ChatCompletionCreateParamsNonStreaming,
    requestOptions?: OpenAIClient.RequestOptions
  ) => {
    if (request && Array.isArray(request.messages)) {
      const normalizedMessages = normalizeOpenAICompletionsMessages(request.messages);
      const carried = preserveReasoningContent ? completionsReasoningSlot.getStore() : undefined;
      const finalMessages = carried
        ? attachReasoningContentToMessages(
            normalizedMessages as Array<{ role?: unknown; reasoning_content?: unknown }>,
            carried
          )
        : normalizedMessages;
      if (finalMessages !== request.messages) {
        return origCompletionWithRetry(
          {
            ...request,
            messages: finalMessages
          } as typeof request,
          requestOptions
        );
      }
    }
    return origCompletionWithRetry(request, requestOptions);
  }) as T["completionWithRetry"];
  return model;
}
