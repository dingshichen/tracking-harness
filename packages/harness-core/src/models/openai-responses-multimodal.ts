/**
 * OpenAI Responses API 多模态内容块规范化、工具选择透传与终态失败传播保护。
 *
 * `@langchain/openai` 的 `ChatOpenAIResponses` 存在以下兼容缺陷：
 * 1) 对 `HumanMessage` 中不带 `source_type` 的 LangChain v1 标准 `{ type: "image" | "file", mimeType, data }` 块
 *    静默丢弃；
 * 2) 对 `ToolMessage` 中的 PDF/二进制 `{ type: "file" }` 内容块（如 `read_file` 返回的整份 PDF）未转换为
 *    Responses 原生 `input_file` 数组，而是退化为 `JSON.stringify` Base64 字符串；
 * 3) 对 `{ type: "image_url", image_url: { url } }`（未显式传 `detail`）输出缺少 `detail` 字段的 `input_image`；
 * 4) `invocationParams` 丢失字符串形式的 `tool_choice`（`"auto"` / `"none"` / `"required"` / `"any"`）且未兼容
 *    Responses 原生 `{ type: "function", name }` 格式。
 *
 * 本模块在 `ChatOpenAIResponses` 调用前与中控 LLM 透传网关层统一规范化并保护终态失败传播。
 *
 * @author ding.shichen
 */
import { HumanMessage, ToolMessage, type BaseMessage } from "@langchain/core/messages";
import type { CallbackManagerForLLMRun } from "@langchain/core/callbacks/manager";
import type { ChatOpenAIResponses } from "@langchain/openai";
import {
  decodeOpenAIResponsesObject,
  decodeOpenAIResponsesStream,
  encodeOpenAIResponsesToolNames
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

function extractImageDetail(rec: Record<string, unknown>): OpenAIImageDetail {
  const metadata =
    rec.metadata && typeof rec.metadata === "object"
      ? (rec.metadata as Record<string, unknown>)
      : undefined;
  const nestedImageUrl =
    rec.image_url && typeof rec.image_url === "object"
      ? (rec.image_url as Record<string, unknown>)
      : undefined;
  const raw = rec.detail ?? nestedImageUrl?.detail ?? metadata?.detail;
  if (raw === "auto" || raw === "low" || raw === "high") {
    return raw;
  }
  return "auto";
}

function extractImageUrlFromBlock(rec: Record<string, unknown>): string | undefined {
  const directUrl = readNonEmptyString(rec.url);
  if (directUrl) return directUrl;

  const mimeType =
    readNonEmptyString(rec.mimeType) ??
    readNonEmptyString(rec.mime_type) ??
    readNonEmptyString(rec.media_type) ??
    "image/png";

  const dataUrl = toDataUrl(rec.data, mimeType);
  if (dataUrl) return dataUrl;

  if (rec.source && typeof rec.source === "object") {
    const src = rec.source as Record<string, unknown>;
    const srcUrl = readNonEmptyString(src.url);
    if (srcUrl) return srcUrl;
    const srcMime =
      readNonEmptyString(src.media_type) ??
      readNonEmptyString(src.mime_type) ??
      readNonEmptyString(src.mimeType) ??
      mimeType;
    const srcDataUrl = toDataUrl(src.data, srcMime);
    if (srcDataUrl) return srcDataUrl;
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

function extractExplicitFilename(rec: Record<string, unknown>): string | undefined {
  const metadata =
    rec.metadata && typeof rec.metadata === "object"
      ? (rec.metadata as Record<string, unknown>)
      : undefined;
  return (
    readNonEmptyString(rec.filename) ??
    readNonEmptyString(rec.name) ??
    readNonEmptyString(rec.title) ??
    readNonEmptyString(metadata?.filename) ??
    readNonEmptyString(metadata?.name) ??
    readNonEmptyString(metadata?.title)
  );
}

function extractMimeFromDataUrl(dataUrl: string): string | undefined {
  const match = /^data:([^;,]+)[;,]/i.exec(dataUrl.trim());
  return match?.[1]?.trim() || undefined;
}

function convertFileOrDocumentBlockToResponsesPart(
  rec: Record<string, unknown>
): Record<string, unknown> | undefined {
  const type = typeof rec.type === "string" ? rec.type : "";
  const cacheControl = extractCacheControl(rec);

  if (type === "file") {
    const nestedFile =
      rec.file && typeof rec.file === "object" && !Array.isArray(rec.file)
        ? (rec.file as Record<string, unknown>)
        : undefined;
    const fileId =
      readNonEmptyString(rec.file_id) ??
      readNonEmptyString(rec.fileId) ??
      readNonEmptyString(nestedFile?.file_id) ??
      (rec.source_type === "id" ? readNonEmptyString(rec.id) : undefined);
    const explicitName =
      extractExplicitFilename(rec) ??
      (nestedFile ? extractExplicitFilename(nestedFile) : undefined);

    if (fileId) {
      return {
        type: "input_file",
        file_id: fileId,
        ...(explicitName ? { filename: explicitName } : {}),
        ...(cacheControl ? { cache_control: cacheControl } : {})
      };
    }

    const rawMime =
      readNonEmptyString(rec.mimeType) ??
      readNonEmptyString(rec.mime_type) ??
      readNonEmptyString(rec.media_type) ??
      readNonEmptyString(nestedFile?.mime_type) ??
      readNonEmptyString(nestedFile?.mimeType);
    const rawData = rec.file_data ?? rec.data ?? nestedFile?.file_data ?? nestedFile?.data;
    if (rawData !== undefined) {
      const inferredMime =
        rawMime ??
        (typeof rawData === "string" ? extractMimeFromDataUrl(rawData) : undefined) ??
        "application/octet-stream";
      const fileData = toDataUrl(rawData, inferredMime);
      if (fileData) {
        return {
          type: "input_file",
          filename: explicitName ?? defaultFilenameForMime(inferredMime),
          file_data: fileData,
          ...(cacheControl ? { cache_control: cacheControl } : {})
        };
      }
    }

    const rawUrl =
      readNonEmptyString(rec.file_url) ??
      readNonEmptyString(rec.url) ??
      readNonEmptyString(nestedFile?.file_url) ??
      readNonEmptyString(nestedFile?.url);
    if (rawUrl) {
      if (/^data:/i.test(rawUrl)) {
        const inferredMime = rawMime ?? extractMimeFromDataUrl(rawUrl) ?? "application/octet-stream";
        return {
          type: "input_file",
          filename: explicitName ?? defaultFilenameForMime(inferredMime),
          file_data: rawUrl,
          ...(cacheControl ? { cache_control: cacheControl } : {})
        };
      }
      return {
        type: "input_file",
        file_url: rawUrl,
        ...(explicitName ? { filename: explicitName } : {}),
        ...(cacheControl ? { cache_control: cacheControl } : {})
      };
    }

    return undefined;
  }

  if (type === "document" && rec.source && typeof rec.source === "object") {
    const src = rec.source as Record<string, unknown>;
    if (src.type === "text" && typeof src.data === "string") {
      return {
        type: "input_text",
        text: src.data,
        ...(cacheControl ? { cache_control: cacheControl } : {})
      };
    }
    const explicitName = extractExplicitFilename(rec);
    const srcUrl = readNonEmptyString(src.url);
    if (srcUrl && !/^data:/i.test(srcUrl)) {
      return {
        type: "input_file",
        file_url: srcUrl,
        ...(explicitName ? { filename: explicitName } : {}),
        ...(cacheControl ? { cache_control: cacheControl } : {})
      };
    }
    const mimeType =
      readNonEmptyString(src.media_type) ??
      readNonEmptyString(src.mime_type) ??
      readNonEmptyString(src.mimeType) ??
      (srcUrl ? extractMimeFromDataUrl(srcUrl) : undefined) ??
      "application/pdf";
    const fileData = srcUrl ? srcUrl : toDataUrl(src.data, mimeType);
    if (fileData) {
      return {
        type: "input_file",
        filename: explicitName ?? defaultFilenameForMime(mimeType),
        file_data: fileData,
        ...(cacheControl ? { cache_control: cacheControl } : {})
      };
    }
  }

  return undefined;
}

function normalizeHumanMessagePartForResponses(part: unknown): unknown {
  if (!part || typeof part !== "object") return part;
  const rec = part as Record<string, unknown>;
  const type = typeof rec.type === "string" ? rec.type : "";

  if (type === "image_url") {
    const detail = extractImageDetail(rec);
    if (typeof rec.image_url === "string") {
      const url = rec.image_url.trim();
      if (!url) return part;
      return {
        ...rec,
        type: "image_url",
        image_url: { url, detail }
      };
    }
    if (rec.image_url && typeof rec.image_url === "object") {
      const imgObj = rec.image_url as Record<string, unknown>;
      const url = readNonEmptyString(imgObj.url);
      if (!url) return part;
      if (imgObj.detail === "auto" || imgObj.detail === "low" || imgObj.detail === "high") {
        return part;
      }
      return {
        ...rec,
        type: "image_url",
        image_url: { ...imgObj, url, detail }
      };
    }
    return part;
  }

  if (type === "image") {
    const url = extractImageUrlFromBlock(rec);
    if (!url) return part;
    const detail = extractImageDetail(rec);
    const cacheControl = extractCacheControl(rec);
    return {
      type: "image_url",
      image_url: { url, detail },
      ...(cacheControl ? { cache_control: cacheControl } : {})
    };
  }

  if (type === "file" || type === "document") {
    const converted = convertFileOrDocumentBlockToResponsesPart(rec);
    if (converted) return converted;
  }

  return part;
}

function hasMultimodalBlockInToolContent(content: readonly unknown[]): boolean {
  return content.some((part) => {
    if (!part || typeof part !== "object") return false;
    const type = (part as Record<string, unknown>).type;
    return (
      type === "file" ||
      type === "document" ||
      type === "image" ||
      type === "image_url" ||
      type === "input_file" ||
      type === "input_image"
    );
  });
}

function normalizeToolPartForResponses(part: unknown): Record<string, unknown> {
  if (typeof part === "string") {
    return { type: "input_text", text: part };
  }
  if (!part || typeof part !== "object") {
    return { type: "input_text", text: String(part ?? "") };
  }
  const rec = part as Record<string, unknown>;
  const type = typeof rec.type === "string" ? rec.type : "";

  if (type === "input_text") {
    return typeof rec.text === "string" ? rec : { type: "input_text", text: String(rec.text ?? "") };
  }
  if (type === "text") {
    const cacheControl = extractCacheControl(rec);
    return {
      type: "input_text",
      text: typeof rec.text === "string" ? rec.text : String(rec.text ?? ""),
      ...(cacheControl ? { cache_control: cacheControl } : {})
    };
  }
  if (type === "input_file") {
    return rec;
  }
  if (type === "file" || type === "document") {
    const converted = convertFileOrDocumentBlockToResponsesPart(rec);
    if (converted) return converted;
  }
  if (type === "input_image" || type === "image" || type === "image_url") {
    const normalized = normalizeOpenAIResponsesContentPart(rec);
    if (normalized && typeof normalized === "object") {
      return normalized as Record<string, unknown>;
    }
  }
  return { type: "input_text", text: JSON.stringify(part) };
}

function normalizeToolMessageForResponses(msg: BaseMessage): BaseMessage {
  if (!Array.isArray(msg.content)) {
    return msg;
  }
  const additionalKwargs = (msg.additional_kwargs ?? {}) as Record<string, unknown>;
  if (additionalKwargs.type === "computer_call_output" || additionalKwargs.customTool) {
    return msg;
  }
  if (!hasMultimodalBlockInToolContent(msg.content)) {
    return msg;
  }
  let changed = false;
  const nextContent = msg.content.map((part) => {
    const normalized = normalizeToolPartForResponses(part);
    if (normalized !== part) {
      changed = true;
    }
    return normalized;
  });
  if (!changed) {
    return msg;
  }
  const toolMsg = msg as ToolMessage;
  return new ToolMessage({
    content: nextContent as ToolMessage["content"],
    tool_call_id: toolMsg.tool_call_id,
    ...(toolMsg.name !== undefined ? { name: toolMsg.name } : {}),
    ...(toolMsg.status !== undefined ? { status: toolMsg.status } : {}),
    ...(toolMsg.id !== undefined ? { id: toolMsg.id } : {}),
    ...(toolMsg.artifact !== undefined ? { artifact: toolMsg.artifact } : {}),
    additional_kwargs: toolMsg.additional_kwargs,
    response_metadata: toolMsg.response_metadata
  });
}

/**
 * 在进入 `@langchain/openai` `convertMessagesToResponsesInput` 前规范化 `HumanMessage` 与 `ToolMessage` 中的
 * 图片/PDF 文件内容块，防止标准 `image` / `file` 块被静默丢弃或退化为 Base64 JSON 字符串；无变更时零拷贝返回原数组。
 *
 * @author ding.shichen
 */
export function normalizeMessagesForOpenAIResponses(messages: BaseMessage[]): BaseMessage[] {
  let messagesChanged = false;
  const nextMessages = messages.map((msg) => {
    const msgType = typeof msg.getType === "function" ? msg.getType() : "";
    if (ToolMessage.isInstance(msg) || msgType === "tool") {
      const normalizedTool = normalizeToolMessageForResponses(msg);
      if (normalizedTool !== msg) {
        messagesChanged = true;
      }
      return normalizedTool;
    }
    if (!HumanMessage.isInstance(msg) && msgType !== "human") {
      return msg;
    }
    if (!Array.isArray(msg.content)) {
      return msg;
    }
    let contentChanged = false;
    const nextContent = msg.content.map((part) => {
      const normalized = normalizeHumanMessagePartForResponses(part);
      if (normalized !== part) {
        contentChanged = true;
      }
      return normalized;
    });
    if (!contentChanged) {
      return msg;
    }
    messagesChanged = true;
    return new HumanMessage({
      content: nextContent as BaseMessage["content"],
      ...(msg.id !== undefined ? { id: msg.id } : {}),
      ...(msg.name !== undefined ? { name: msg.name } : {}),
      additional_kwargs: msg.additional_kwargs,
      response_metadata: msg.response_metadata
    });
  });
  return messagesChanged ? nextMessages : messages;
}

/**
 * 将 OpenAI Responses API `input` 条目内的单条内容块规范化为标准 `input_image` / `input_file` 格式；无变更时返回原引用。
 *
 * @author ding.shichen
 */
export function normalizeOpenAIResponsesContentPart(part: unknown): unknown {
  if (!part || typeof part !== "object") {
    return part;
  }
  const rec = part as Record<string, unknown>;
  const type = typeof rec.type === "string" ? rec.type : "";

  if (type === "input_image") {
    const hasValidDetail =
      rec.detail === "auto" || rec.detail === "low" || rec.detail === "high";
    if (hasValidDetail) {
      return part;
    }
    return {
      ...rec,
      detail: "auto"
    };
  }

  if (type === "input_file") {
    return part;
  }

  if (type === "image_url") {
    const detail = extractImageDetail(rec);
    const url =
      typeof rec.image_url === "string"
        ? rec.image_url.trim()
        : rec.image_url && typeof rec.image_url === "object"
          ? readNonEmptyString((rec.image_url as Record<string, unknown>).url)
          : undefined;
    if (url) {
      return {
        type: "input_image",
        image_url: url,
        detail
      };
    }
    return { type: "input_text", text: "[image]" };
  }

  if (type === "image") {
    const detail = extractImageDetail(rec);
    const fileId = readNonEmptyString(rec.fileId) ?? readNonEmptyString(rec.file_id);
    if (fileId) {
      return {
        type: "input_image",
        file_id: fileId,
        detail
      };
    }
    const url = extractImageUrlFromBlock(rec);
    if (url) {
      return {
        type: "input_image",
        image_url: url,
        detail
      };
    }
    return { type: "input_text", text: "[image]" };
  }

  if (type === "file" || type === "document") {
    const converted = convertFileOrDocumentBlockToResponsesPart(rec);
    if (converted) return converted;
    return { type: "input_text", text: "[file]" };
  }

  return part;
}

/**
 * 规范化 OpenAI Responses API 请求体中的 `input` 数组（覆盖 `message.content` 与 `function_call_output.output`）；
 * 若全部内容块已合规，则零拷贝返回原数组。
 *
 * @author ding.shichen
 */
export function normalizeOpenAIResponsesInput<T>(input: readonly T[]): T[] {
  let inputChanged = false;
  const nextInput = input.map((item) => {
    if (!item || typeof item !== "object") {
      return item;
    }
    const rec = item as Record<string, unknown>;
    let itemChanged = false;
    let nextRec: Record<string, unknown> = rec;

    if (Array.isArray(rec.content)) {
      let contentChanged = false;
      const nextContent = rec.content.map((part) => {
        const normalized = normalizeOpenAIResponsesContentPart(part);
        if (normalized !== part) {
          contentChanged = true;
        }
        return normalized;
      });
      if (contentChanged) {
        itemChanged = true;
        nextRec = { ...nextRec, content: nextContent };
      }
    }

    if (Array.isArray(rec.output)) {
      let outputChanged = false;
      const nextOutput = rec.output.map((part) => {
        const normalized = normalizeOpenAIResponsesContentPart(part);
        if (normalized !== part) {
          outputChanged = true;
        }
        return normalized;
      });
      if (outputChanged) {
        itemChanged = true;
        nextRec = { ...nextRec, output: nextOutput };
      }
    }

    if (itemChanged) {
      inputChanged = true;
      return nextRec as T;
    }
    return item;
  });
  return inputChanged ? nextInput : (input as T[]);
}

export interface OpenAIResponsesFailedError extends Error {
  code?: string;
  type?: string;
  param?: string | null;
  responseId?: string;
  incompleteReason?: string;
  error?: Record<string, unknown>;
}

function createOpenAIResponsesIncompleteError(
  rawDetails: unknown,
  responseId?: string
): OpenAIResponsesFailedError {
  const detailsRec =
    rawDetails && typeof rawDetails === "object" && !Array.isArray(rawDetails)
      ? (rawDetails as Record<string, unknown>)
      : undefined;
  const reason = readNonEmptyString(detailsRec?.reason);
  const formattedMessage =
    reason === "max_output_tokens"
      ? `OpenAI Responses 输出未完成（${reason}）：已达到最大输出长度上限，回答被截断。`
      : reason === "content_filter"
        ? `OpenAI Responses 输出未完成（${reason}）：响应被内容安全策略拦截而提前结束。`
        : reason
          ? `OpenAI Responses 输出未完成（${reason}）：响应提前结束，内容可能不完整。`
          : "OpenAI Responses 输出未完成：响应提前结束，内容可能不完整。";

  const err = new Error(formattedMessage) as OpenAIResponsesFailedError;
  err.name = "OpenAIResponsesFailedError";
  err.code = reason ?? "response_incomplete";
  err.type = "response.incomplete";
  err.incompleteReason = reason ?? "incomplete";
  if (responseId) err.responseId = responseId;
  if (detailsRec) err.error = detailsRec;
  return err;
}

function createOpenAIResponsesFailureError(
  rawError: unknown,
  responseId?: string
): OpenAIResponsesFailedError {
  const errRec =
    rawError && typeof rawError === "object" && !Array.isArray(rawError)
      ? (rawError as Record<string, unknown>)
      : undefined;
  const code = readNonEmptyString(errRec?.code);
  const type = readNonEmptyString(errRec?.type);
  const messageText = readNonEmptyString(errRec?.message);
  const param = typeof errRec?.param === "string" ? errRec.param : null;

  const detail = messageText ?? (code ? `Upstream error (${code})` : "Upstream response failed.");
  const formattedMessage =
    code && !detail.includes(code)
      ? `OpenAI Responses failed (${code}): ${detail}`
      : `OpenAI Responses failed: ${detail}`;

  const err = new Error(formattedMessage) as OpenAIResponsesFailedError;
  err.name = "OpenAIResponsesFailedError";
  if (code) err.code = code;
  if (type) err.type = type;
  if (param !== null) err.param = param;
  if (responseId) err.responseId = responseId;
  if (errRec) err.error = errRec;
  return err;
}

/**
 * 检查 OpenAI Responses 流式事件或非流式响应对象是否处于失败或未完成终态
 * （`response.failed`、`response.incomplete`、`error` 或 `status: "failed" | "incomplete"`），
 * 若未正常完成则构造带上游错误码或截断原因的结构化异常供上层传播，避免将半截输出误记为已完成。
 *
 * @author ding.shichen
 */
export function extractOpenAIResponsesFailureError(payload: unknown): OpenAIResponsesFailedError | null {
  if (!payload || typeof payload !== "object") {
    return null;
  }
  const rec = payload as Record<string, unknown>;
  const eventType = typeof rec.type === "string" ? rec.type : "";
  const resp =
    rec.response && typeof rec.response === "object" && !Array.isArray(rec.response)
      ? (rec.response as Record<string, unknown>)
      : undefined;
  const respId = readNonEmptyString(resp?.id) ?? readNonEmptyString(rec.id);

  if (eventType === "response.failed") {
    return createOpenAIResponsesFailureError(resp?.error ?? rec.error, respId);
  }
  if (eventType === "response.incomplete") {
    return createOpenAIResponsesIncompleteError(
      resp?.incomplete_details ?? rec.incomplete_details,
      respId
    );
  }
  if (eventType === "error") {
    return createOpenAIResponsesFailureError(rec.error ?? rec, respId);
  }
  if (eventType === "response.completed" && resp?.status === "failed") {
    return createOpenAIResponsesFailureError(resp.error ?? rec.error, respId);
  }
  if (eventType === "response.completed" && resp?.status === "incomplete") {
    return createOpenAIResponsesIncompleteError(
      resp.incomplete_details ?? rec.incomplete_details,
      respId
    );
  }
  if (!eventType && rec.status === "failed") {
    return createOpenAIResponsesFailureError(rec.error, respId);
  }
  if (!eventType && rec.status === "incomplete") {
    return createOpenAIResponsesIncompleteError(rec.incomplete_details, respId);
  }
  return null;
}

function wrapOpenAIResponsesStreamWithTerminalCheck<T extends AsyncIterable<unknown>>(stream: T): T {
  return new Proxy(stream, {
    get(target, prop, receiver) {
      if (prop === Symbol.asyncIterator) {
        return function wrappedAsyncIterator() {
          const innerIterator = target[Symbol.asyncIterator]();
          const gen = (async function* () {
            try {
              while (true) {
                const next = await innerIterator.next();
                if (next.done) {
                  return;
                }
                const failure = extractOpenAIResponsesFailureError(next.value);
                if (failure) {
                  throw failure;
                }
                yield next.value;
              }
            } finally {
              if (typeof innerIterator.return === "function") {
                await innerIterator.return().catch(() => {});
              }
            }
          })();
          return gen;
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

/**
 * 将 LangChain / Completions / Responses 风格的 `tool_choice` 规范化为 OpenAI Responses API 标准格式，
 * 修复 `@langchain/openai` `ChatOpenAIResponses.invocationParams` 丢弃 `"auto"` / `"none"` / `"required"` / `"any"`
 * 字符串值以及直接传入 `{ type: "function", name }` 时崩溃的问题。
 *
 * @author ding.shichen
 */
export function normalizeOpenAIResponsesToolChoice(toolChoice: unknown): unknown {
  if (toolChoice === undefined || toolChoice === null) {
    return undefined;
  }
  if (typeof toolChoice === "string") {
    const trimmed = toolChoice.trim();
    if (!trimmed) return undefined;
    if (trimmed === "auto") return "auto";
    if (trimmed === "none") return "none";
    if (trimmed === "required" || trimmed === "any") return "required";
    return { type: "function", name: trimmed };
  }
  if (typeof toolChoice === "object" && !Array.isArray(toolChoice)) {
    const rec = toolChoice as Record<string, unknown>;
    if (rec.type === "function") {
      const nestedFn =
        rec.function && typeof rec.function === "object" && !Array.isArray(rec.function)
          ? (rec.function as Record<string, unknown>)
          : undefined;
      const fnName = readNonEmptyString(rec.name) ?? readNonEmptyString(nestedFn?.name);
      if (fnName) {
        return { type: "function", name: fnName };
      }
    }
    if (rec.type === "allowed_tools") {
      const nestedAllowed =
        rec.allowed_tools && typeof rec.allowed_tools === "object" && !Array.isArray(rec.allowed_tools)
          ? (rec.allowed_tools as Record<string, unknown>)
          : undefined;
      if (nestedAllowed) {
        return {
          type: "allowed_tools",
          mode: nestedAllowed.mode,
          tools: nestedAllowed.tools
        };
      }
    }
    if (rec.type === "custom") {
      const nestedCustom =
        rec.custom && typeof rec.custom === "object" && !Array.isArray(rec.custom)
          ? (rec.custom as Record<string, unknown>)
          : undefined;
      const customName = readNonEmptyString(rec.name) ?? readNonEmptyString(nestedCustom?.name);
      if (customName) {
        return { type: "custom", name: customName };
      }
    }
    return toolChoice;
  }
  return undefined;
}

/**
 * 为 `ChatOpenAIResponses` 注入多模态内容规范化、`tool_choice` 透传修复与终态失败传播保护：
 * 1) 在 `_generate` / `_streamResponseChunks` / `_streamChatModelEvents` 入口规范化 `HumanMessage` 与 `ToolMessage`
 *    中的图片/PDF 文件块，避免标准 `image` / `file` 块被静默丢弃或退化为 Base64 JSON 字符串；
 * 2) 包装 `invocationParams` 保留显式 `tool_choice`（`"auto"` / `"none"` / `"required"` / `"any"` 及单工具指定）；
 * 3) 在 `completionWithRetry` 兜底补齐 `input_image.detail` 并规范化残留图片/文件块；
 * 4) 在 `completionWithRetry` 返回流与非流式响应中消费 `response.failed` / `error` / `status: "failed"`，
 *    向上层传播上游失败原因，杜绝将半截流式输出误记为 `message.completed`。
 *
 * @author ding.shichen
 */
export function patchOpenAIResponsesMultimodalContent<T extends ChatOpenAIResponses>(model: T): T {
  const origInvocationParams = model.invocationParams.bind(model);
  model.invocationParams = ((options?: T["ParsedCallOptions"]) => {
    const rawToolChoice = (options as { tool_choice?: unknown } | undefined)?.tool_choice;
    const isNativeResponsesFunctionChoice =
      Boolean(rawToolChoice) &&
      typeof rawToolChoice === "object" &&
      !Array.isArray(rawToolChoice) &&
      (rawToolChoice as Record<string, unknown>).type === "function" &&
      !(rawToolChoice as Record<string, unknown>).function &&
      typeof (rawToolChoice as Record<string, unknown>).name === "string";
    const safeOptions = isNativeResponsesFunctionChoice
      ? ({
          ...(options as Record<string, unknown>),
          tool_choice: {
            type: "function",
            function: { name: (rawToolChoice as { name: string }).name }
          }
        } as T["ParsedCallOptions"])
      : options;
    const params = origInvocationParams(safeOptions);
    if (params.tool_choice === undefined && rawToolChoice !== undefined) {
      const normalizedChoice = normalizeOpenAIResponsesToolChoice(rawToolChoice);
      if (normalizedChoice !== undefined) {
        (params as Record<string, unknown>).tool_choice = normalizedChoice;
      }
    }
    return params;
  }) as T["invocationParams"];

  const origGenerate = model._generate.bind(model);
  model._generate = (
    messages: BaseMessage[],
    options: T["ParsedCallOptions"],
    runManager?: CallbackManagerForLLMRun
  ) => origGenerate(normalizeMessagesForOpenAIResponses(messages), options, runManager);

  const origStreamChunks = model._streamResponseChunks.bind(model);
  model._streamResponseChunks = async function* (
    messages: BaseMessage[],
    options: T["ParsedCallOptions"],
    runManager?: CallbackManagerForLLMRun
  ) {
    yield* origStreamChunks(normalizeMessagesForOpenAIResponses(messages), options, runManager);
  };

  const modelWithEvents = model as unknown as {
    _streamChatModelEvents?: (
      messages: BaseMessage[],
      options: T["ParsedCallOptions"],
      runManager?: CallbackManagerForLLMRun
    ) => AsyncGenerator<unknown>;
  };
  if (typeof modelWithEvents._streamChatModelEvents === "function") {
    const origStreamEvents = modelWithEvents._streamChatModelEvents.bind(model);
    modelWithEvents._streamChatModelEvents = async function* (
      messages: BaseMessage[],
      options: T["ParsedCallOptions"],
      runManager?: CallbackManagerForLLMRun
    ) {
      yield* origStreamEvents(normalizeMessagesForOpenAIResponses(messages), options, runManager);
    };
  }

  const origCompletionWithRetry = model.completionWithRetry.bind(model) as (
    request: Record<string, unknown>,
    requestOptions?: unknown
  ) => Promise<unknown>;
  model.completionWithRetry = (async (
    request: Record<string, unknown>,
    requestOptions?: unknown
  ) => {
    let nextRequest = request;
    if (request && Array.isArray(request.input)) {
      const normalizedInput = normalizeOpenAIResponsesInput(request.input);
      if (normalizedInput !== request.input) {
        nextRequest = {
          ...request,
          input: normalizedInput
        };
      }
    }
    const { request: encodedRequest, codec } = encodeOpenAIResponsesToolNames(nextRequest);
    const result = await origCompletionWithRetry(encodedRequest, requestOptions);
    if (result && typeof result === "object") {
      if (Symbol.asyncIterator in result && typeof (result as AsyncIterable<unknown>)[Symbol.asyncIterator] === "function") {
        return decodeOpenAIResponsesStream(
          wrapOpenAIResponsesStreamWithTerminalCheck(result as AsyncIterable<unknown>),
          codec
        );
      }
      const nonStreamFailure = extractOpenAIResponsesFailureError(result);
      if (nonStreamFailure) {
        throw nonStreamFailure;
      }
      return decodeOpenAIResponsesObject(result, codec);
    }
    return result;
  }) as T["completionWithRetry"];

  return model;
}
