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
import {
  decodeOpenAICompletionsResponse,
  decodeOpenAICompletionsStream,
  encodeOpenAICompletionsToolNames
} from "./openai-tool-names.js";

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

function isOpenAICompletionsTextPart(part: unknown): boolean {
  return (
    Boolean(part) &&
    typeof part === "object" &&
    !Array.isArray(part) &&
    (part as Record<string, unknown>).type === "text"
  );
}

function summarizePromotedToolText(
  textParts: Array<Record<string, unknown>>,
  toolName: unknown,
  promotedCount: number
): string | Array<Record<string, unknown>> {
  const hasCacheControl = textParts.some(
    (part) => part.cache_control !== undefined && part.cache_control !== null
  );
  const label =
    typeof toolName === "string" && toolName.trim().length > 0 ? toolName.trim() : "Tool";
  const note =
    promotedCount > 1
      ? `[${label} returned ${promotedCount} multimodal attachments; see the following user message.]`
      : `[${label} returned a multimodal attachment; see the following user message.]`;

  if (textParts.length === 0) {
    return note;
  }

  if (hasCacheControl) {
    return [...textParts, { type: "text", text: note }];
  }

  const combined = textParts
    .map((part) => (typeof part.text === "string" ? part.text : ""))
    .filter((text) => text.length > 0)
    .join("\n")
    .trim();
  return combined ? `${combined}\n${note}` : note;
}

/**
 * 清洗出站 Chat Completions 消息中无紧邻配对 `role: "tool"` 的悬空 `assistant.tool_calls`，
 * 防止检查点残留 `additional_kwargs.tool_calls`（如畸形 JSON 工具调用）触发 OpenAI 协议 HTTP 400。
 *
 * @author ding.shichen
 */
function sanitizeDanglingAssistantToolCalls<
  T extends { role?: unknown; content?: unknown; tool_calls?: unknown; tool_call_id?: unknown }
>(messages: readonly T[]): T[] {
  let changed = false;
  const next = messages.map((message, index) => {
    if (
      !message ||
      typeof message !== "object" ||
      message.role !== "assistant" ||
      !Array.isArray(message.tool_calls) ||
      message.tool_calls.length === 0
    ) {
      return message;
    }

    const answeredIds = new Set<string>();
    for (let j = index + 1; j < messages.length; j += 1) {
      const follower = messages[j];
      if (!follower || typeof follower !== "object" || follower.role !== "tool") {
        break;
      }
      if (typeof follower.tool_call_id === "string" && follower.tool_call_id.length > 0) {
        answeredIds.add(follower.tool_call_id);
      }
    }

    const keptCalls = message.tool_calls.filter((call) => {
      if (!call || typeof call !== "object") return false;
      const callId = (call as Record<string, unknown>).id;
      return typeof callId === "string" && callId.length > 0 && answeredIds.has(callId);
    });

    if (keptCalls.length === message.tool_calls.length) {
      return message;
    }

    changed = true;
    const cloned = { ...message } as Record<string, unknown>;
    if (keptCalls.length > 0) {
      cloned.tool_calls = keptCalls;
    } else {
      delete cloned.tool_calls;
      if (cloned.content === null || cloned.content === undefined) {
        cloned.content = "";
      }
    }
    return cloned as T;
  });
  return changed ? next : (messages as T[]);
}

/**
 * 规范化 OpenAI Chat Completions 请求中的 `messages` 数组：
 * 1) 将标准 `image` / `file` / `document` / `audio` 内容块转为 OpenAI Chat Completions 兼容格式；
 * 2) 剥离未配对的悬空 `assistant.tool_calls` 防止协议 HTTP 400；
 * 3) 若连续批次的 `role: "tool"` 消息包含非文本多模态块（`image_url` / `file` / `input_audio`），
 *    将 `role: "tool"` 收敛为纯文本摘要，并把提取出的多模态块提升至紧随整批 `role: "tool"` 之后的一条合成 `role: "user"` 消息中，
 *    在不打断 `assistant.tool_calls` → `role: "tool"` 配对顺序的前提下完整保留视觉/文档理解能力；
 * 4) 若全部消息均已合规，则零拷贝返回原数组引用。
 *
 * @author ding.shichen
 */
export function normalizeOpenAICompletionsMessages<
  T extends { role?: unknown; name?: unknown; content?: unknown; tool_calls?: unknown; tool_call_id?: unknown }
>(messages: readonly T[]): T[] {
  const withoutDangling = sanitizeDanglingAssistantToolCalls(messages);
  let changed = withoutDangling !== messages;
  const output: T[] = [];
  let pendingToolMedia: unknown[] = [];

  const flushPendingToolMedia = () => {
    if (pendingToolMedia.length === 0) return;
    changed = true;
    output.push({
      role: "user",
      content: [
        {
          type: "text",
          text: "Multimodal content returned by the preceding tool call(s):"
        },
        ...pendingToolMedia
      ]
    } as unknown as T);
    pendingToolMedia = [];
  };

  for (const message of withoutDangling) {
    const isToolMessage =
      Boolean(message) && typeof message === "object" && message.role === "tool";
    if (!isToolMessage) {
      flushPendingToolMedia();
    }

    if (!message || typeof message !== "object" || !Array.isArray(message.content)) {
      output.push(message);
      continue;
    }

    let contentChanged = false;
    const normalizedParts = message.content.map((part) => {
      const normalized = normalizeOpenAICompletionsContentPart(part);
      if (normalized !== part) {
        contentChanged = true;
      }
      return normalized;
    });

    if (isToolMessage) {
      const textParts: Array<Record<string, unknown>> = [];
      const mediaParts: unknown[] = [];
      for (const part of normalizedParts) {
        if (isOpenAICompletionsTextPart(part)) {
          textParts.push(part as Record<string, unknown>);
        } else {
          mediaParts.push(part);
        }
      }
      if (mediaParts.length > 0) {
        changed = true;
        pendingToolMedia.push(...mediaParts);
        output.push({
          ...message,
          content: summarizePromotedToolText(textParts, message.name, mediaParts.length)
        });
        continue;
      }
    }

    if (contentChanged) {
      changed = true;
      output.push({
        ...message,
        content: normalizedParts
      });
    } else {
      output.push(message);
    }
  }

  flushPendingToolMedia();
  return changed ? output : (messages as T[]);
}

/**
 * 持久化保存在 `AIMessage.additional_kwargs.__openai_tool_call_extra_content` 中的条目。
 * 故意不使用 `id` / `index` 键名，避免 `@langchain/core` 在 `AIMessageChunk.concat` 合并列表时
 * 误触发 `_mergeDicts` 把 `thought_signature` 等字符串字段拼接翻倍。
 */
export interface ToolCallExtraContentEntry {
  callIndex: number;
  callId?: string;
  extraContent: Record<string, unknown>;
}

const TOOL_CALL_EXTRA_CONTENT_KW_KEY = "__openai_tool_call_extra_content";

interface ToolCallExtraContentLookup {
  byId: Map<string, Record<string, unknown>>;
  byIndex: Map<number, Record<string, unknown>>;
}

interface OutboundMessageCarry {
  reasoningContent?: string;
  toolCallExtraContent?: ToolCallExtraContentLookup;
}

const completionsOutboundCarrySlot = new AsyncLocalStorage<ReadonlyArray<OutboundMessageCarry | undefined>>();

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

function isNonNullRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/**
 * 从历史 `AIMessage.additional_kwargs` 提取每个工具调用关联的 `extra_content`（如 Gemini 3 `thought_signature`）。
 * 同时兼容入站采集保存的 `__openai_tool_call_extra_content` 与上游/旧检查点已有的 `additional_kwargs.tool_calls[].extra_content`。
 *
 * @author ding.shichen
 */
function extractMessageToolCallExtraContent(
  message: BaseMessage
): ToolCallExtraContentLookup | undefined {
  const additional = message.additional_kwargs as Record<string, unknown> | undefined;
  if (!additional) return undefined;

  const byId = new Map<string, Record<string, unknown>>();
  const byIndex = new Map<number, Record<string, unknown>>();

  // 1) 回退读取 additional_kwargs.tool_calls[].extra_content
  if (Array.isArray(additional.tool_calls)) {
    for (let i = 0; i < additional.tool_calls.length; i += 1) {
      const rawCall = additional.tool_calls[i];
      if (!isNonNullRecord(rawCall) || !isNonNullRecord(rawCall.extra_content)) continue;
      const idx = typeof rawCall.index === "number" ? rawCall.index : i;
      byIndex.set(idx, rawCall.extra_content);
      if (typeof rawCall.id === "string" && rawCall.id.trim().length > 0) {
        byId.set(rawCall.id.trim(), rawCall.extra_content);
      }
    }
  }

  // 2) 优先读取稳定字段 __openai_tool_call_extra_content（抗流式 concat 字符串拼接污染）
  const entries = additional[TOOL_CALL_EXTRA_CONTENT_KW_KEY];
  if (Array.isArray(entries)) {
    for (const item of entries) {
      if (!isNonNullRecord(item) || !isNonNullRecord(item.extraContent)) continue;
      if (typeof item.callIndex === "number" && Number.isFinite(item.callIndex)) {
        byIndex.set(item.callIndex, item.extraContent);
      }
      if (typeof item.callId === "string" && item.callId.trim().length > 0) {
        byId.set(item.callId.trim(), item.extraContent);
      }
    }
  }

  if (byId.size === 0 && byIndex.size === 0) {
    return undefined;
  }
  return { byId, byIndex };
}

/**
 * 提取与 `convertMessagesToCompletionsMessageParams` 输出顺序严格对齐的出站附带信息
 * （`reasoning_content` 与 `tool_calls[].extra_content`）；
 * 兼容含 `additional_kwargs.audio.id` 被拆分为两条消息的特殊场景，保证下标严格对齐。
 *
 * @author ding.shichen
 */
function extractOutboundCarryByCompletionsMessage(
  messages: readonly BaseMessage[],
  preserveReasoningContent: boolean
): Array<OutboundMessageCarry | undefined> {
  const result: Array<OutboundMessageCarry | undefined> = [];
  for (const message of messages) {
    const reasoningContent = preserveReasoningContent
      ? extractMessageReasoningContent(message)
      : undefined;
    const toolCallExtraContent = extractMessageToolCallExtraContent(message);
    result.push(
      reasoningContent !== undefined || toolCallExtraContent !== undefined
        ? { reasoningContent, toolCallExtraContent }
        : undefined
    );
    const audio = message.additional_kwargs?.audio;
    if (audio && typeof audio === "object" && "id" in audio) {
      result.push(undefined);
    }
  }
  return result;
}

/**
 * 将按原消息下标对齐的 `reasoning_content` 与 `tool_calls[].extra_content` 回填到
 * Chat Completions 出站请求中的 assistant 消息；保留消息顺序与已有字段，若无变更则零拷贝返回原数组。
 *
 * @author ding.shichen
 */
function attachOutboundCarryToMessages<
  T extends { role?: unknown; reasoning_content?: unknown; tool_calls?: unknown }
>(messages: readonly T[], carried: ReadonlyArray<OutboundMessageCarry | undefined>): T[] {
  if (carried.length !== messages.length) {
    return messages as T[];
  }
  let changed = false;
  const next = messages.map((message, index) => {
    const entry = carried[index];
    if (!entry || !message || typeof message !== "object" || message.role !== "assistant") {
      return message;
    }

    let msgChanged = false;
    const patched: Record<string, unknown> = { ...message };

    if (entry.reasoningContent !== undefined && patched.reasoning_content === undefined) {
      patched.reasoning_content = entry.reasoningContent;
      msgChanged = true;
    }

    if (entry.toolCallExtraContent && Array.isArray(patched.tool_calls)) {
      const { byId, byIndex } = entry.toolCallExtraContent;
      let callsChanged = false;
      const nextCalls = patched.tool_calls.map((call, callIdx) => {
        if (!isNonNullRecord(call) || call.extra_content !== undefined) {
          return call;
        }
        const callId = typeof call.id === "string" ? call.id.trim() : "";
        const matched = (callId ? byId.get(callId) : undefined) ?? byIndex.get(callIdx);
        if (!matched) {
          return call;
        }
        callsChanged = true;
        return {
          ...call,
          extra_content: matched
        };
      });
      if (callsChanged) {
        patched.tool_calls = nextCalls;
        msgChanged = true;
      }
    }

    if (!msgChanged) {
      return message;
    }
    changed = true;
    return patched as T;
  });
  return changed ? next : (messages as T[]);
}

async function* runAsyncGeneratorWithOutboundCarry<T>(
  carried: ReadonlyArray<OutboundMessageCarry | undefined>,
  factory: () => AsyncGenerator<T>
): AsyncGenerator<T> {
  const iterator = completionsOutboundCarrySlot.run(carried, factory);
  try {
    while (true) {
      const step = await completionsOutboundCarrySlot.run(carried, () => iterator.next());
      if (step.done) return;
      yield step.value;
    }
  } finally {
    await completionsOutboundCarrySlot.run(carried, () => iterator.return?.(undefined as never));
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

/**
 * 在流式 delta 与非流式 message 入站转换阶段采集 `tool_calls[].extra_content`（如 Gemini 3 `thought_signature`），
 * 写入防拼接污染的 `additional_kwargs.__openai_tool_call_extra_content`；
 * 普通不带 `extra_content` 的响应零开销、不附加任何多余字段。
 *
 * @author ding.shichen
 */
function preserveToolCallExtraContent(
  converted: BaseMessage,
  rawSource: unknown
): BaseMessage {
  if (!isNonNullRecord(rawSource) || !Array.isArray(rawSource.tool_calls)) {
    return converted;
  }
  const captured: ToolCallExtraContentEntry[] = [];
  for (let i = 0; i < rawSource.tool_calls.length; i += 1) {
    const rawCall = rawSource.tool_calls[i];
    if (!isNonNullRecord(rawCall) || !isNonNullRecord(rawCall.extra_content)) continue;
    const callIndex = typeof rawCall.index === "number" && Number.isFinite(rawCall.index) ? rawCall.index : i;
    const callId =
      typeof rawCall.id === "string" && rawCall.id.trim().length > 0 ? rawCall.id.trim() : undefined;
    captured.push({
      callIndex,
      ...(callId ? { callId } : {}),
      extraContent: rawCall.extra_content
    });
  }
  if (captured.length === 0) {
    return converted;
  }
  const kw = (converted.additional_kwargs ?? {}) as Record<string, unknown>;
  const existing = Array.isArray(kw[TOOL_CALL_EXTRA_CONTENT_KW_KEY])
    ? (kw[TOOL_CALL_EXTRA_CONTENT_KW_KEY] as ToolCallExtraContentEntry[])
    : [];
  converted.additional_kwargs = {
    ...kw,
    [TOOL_CALL_EXTRA_CONTENT_KW_KEY]: [...existing, ...captured]
  };
  return converted;
}

export interface PatchOpenAICompletionsOptions {
  /** 是否在续轮请求中将历史助手消息的 `reasoning_content` 按原顺序回传给上游。 */
  preserveReasoningContent?: boolean;
  /** 指定 Chat Completions 出站请求使用的输出上限字段名（严格互斥，不同时下发两个字段）。 */
  maxTokensField?: "max_tokens" | "max_completion_tokens";
}

/**
 * 为 `ChatOpenAICompletions` 及其子类（`ChatDeepSeek`、`GlmChatCompletions`）注入多模态内容块规范化、
 * `role: "tool"` 媒体块提升、悬空 `assistant.tool_calls` 清洗与 `tool_calls[].extra_content` 严格往返；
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

  // 始终在调用链中传递每条历史消息的出站附带信息（tool_calls[].extra_content 始终启用，reasoning_content 按需启用）
  const origGenerate = model._generate.bind(model);
  model._generate = (
    messages: BaseMessage[],
    callOptions: T["ParsedCallOptions"],
    runManager?: CallbackManagerForLLMRun
  ) => {
    const carried = extractOutboundCarryByCompletionsMessage(messages, preserveReasoningContent);
    return completionsOutboundCarrySlot.run(carried, () =>
      origGenerate(messages, callOptions, runManager)
    );
  };

  const origStreamChunks = model._streamResponseChunks.bind(model);
  model._streamResponseChunks = function (
    messages: BaseMessage[],
    callOptions: T["ParsedCallOptions"],
    runManager?: CallbackManagerForLLMRun
  ) {
    const carried = extractOutboundCarryByCompletionsMessage(messages, preserveReasoningContent);
    return runAsyncGeneratorWithOutboundCarry(carried, () =>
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
      const carried = extractOutboundCarryByCompletionsMessage(messages, preserveReasoningContent);
      return runAsyncGeneratorWithOutboundCarry(carried, () =>
        origStreamEvents(messages, callOptions, runManager)
      );
    };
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
      return preserveToolCallExtraContent(
        preserveProviderReasoningField(converted, delta),
        delta
      );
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
      return preserveToolCallExtraContent(
        preserveProviderReasoningField(converted, message),
        message
      );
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
  model.completionWithRetry = (async (
    request:
      | OpenAIClient.Chat.ChatCompletionCreateParamsStreaming
      | OpenAIClient.Chat.ChatCompletionCreateParamsNonStreaming,
    requestOptions?: OpenAIClient.RequestOptions
  ) => {
    let nextRequest = request;
    if (request && Array.isArray(request.messages)) {
      const carried = completionsOutboundCarrySlot.getStore();
      // 先在原始下标严格对齐状态下回填 reasoning_content 与 tool_calls[].extra_content，
      // 再执行悬空 tool_calls 清洗与 role="tool" 多模态提升（可能追加合成 user 消息改变数组长度）。
      const withCarry = carried
        ? attachOutboundCarryToMessages(
            request.messages as Array<{
              role?: unknown;
              reasoning_content?: unknown;
              tool_calls?: unknown;
            }>,
            carried
          )
        : request.messages;
      const finalMessages = normalizeOpenAICompletionsMessages(
        withCarry as Array<{
          role?: unknown;
          name?: unknown;
          content?: unknown;
          tool_calls?: unknown;
          tool_call_id?: unknown;
        }>
      );
      if (finalMessages !== request.messages) {
        nextRequest = {
          ...request,
          messages: finalMessages
        } as typeof request;
      }
    }

    const { request: encodedRequest, codec } = encodeOpenAICompletionsToolNames(nextRequest);
    const result = await origCompletionWithRetry(encodedRequest, requestOptions);
    if (encodedRequest.stream) {
      return decodeOpenAICompletionsStream(
        result as AsyncIterable<OpenAIClient.Chat.Completions.ChatCompletionChunk>,
        codec
      );
    }
    return decodeOpenAICompletionsResponse(
      result as OpenAIClient.Chat.Completions.ChatCompletion,
      codec
    );
  }) as T["completionWithRetry"];
  return model;
}
