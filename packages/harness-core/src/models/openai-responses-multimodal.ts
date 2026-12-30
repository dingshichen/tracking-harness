/**
 * OpenAI Responses API 多模态内容块规范化工具。
 *
 * `@langchain/openai` 的 `convertMessagesToResponsesInput` 存在两处多模态兼容缺陷：
 * 1) 对 `HumanMessage` 中不带 `source_type` 的 LangChain v1 标准 `{ type: "image", mimeType, data }` 块
 *    直接返回空数组 `[]`，导致用户消息中的图片被静默丢弃；
 * 2) 对 `{ type: "image_url", image_url: { url } }`（未显式传 `detail`）输出缺少 `detail` 字段的
 *    `{ type: "input_image", image_url }`，而严格遵循 OpenAI Responses Schema 的上游/代理期望 `detail: "auto"`。
 *
 * 本模块在 `ChatOpenAIResponses` 调用前与中控 LLM 透传网关层统一规范化，防止图片在序列化或代理转发阶段静默丢失。
 *
 * @author ding.shichen
 */
import { HumanMessage, type BaseMessage } from "@langchain/core/messages";
import type { CallbackManagerForLLMRun } from "@langchain/core/callbacks/manager";
import type { ChatOpenAIResponses } from "@langchain/openai";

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
    const cacheControl =
      rec.cache_control && typeof rec.cache_control === "object"
        ? (rec.cache_control as Record<string, unknown>)
        : undefined;
    return {
      type: "image_url",
      image_url: { url, detail },
      ...(cacheControl ? { cache_control: cacheControl } : {})
    };
  }

  return part;
}

/**
 * 在进入 `@langchain/openai` `convertMessagesToResponsesInput` 前规范化 `HumanMessage` 中的图片块，
 * 防止 LangChain v1 `image` 块被静默丢弃以及 `image_url` 缺失 `detail` 字段；无变更时零拷贝返回原数组。
 *
 * @author ding.shichen
 */
export function normalizeMessagesForOpenAIResponses(messages: BaseMessage[]): BaseMessage[] {
  let messagesChanged = false;
  const nextMessages = messages.map((msg) => {
    const msgType = typeof msg.getType === "function" ? msg.getType() : "";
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
 * 将 OpenAI Responses API `input` 条目内的单条内容块规范化为标准 `input_image` 格式；无变更时返回原引用。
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
  error?: Record<string, unknown>;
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
 * 检查 OpenAI Responses 流式事件或非流式响应对象是否处于失败终态（`response.failed`、`error` 或 `status: "failed"`），
 * 若失败则构造带上游错误码与原因的结构化异常供上层传播，避免将半截输出误记为已完成。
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
  if (eventType === "error") {
    return createOpenAIResponsesFailureError(rec.error ?? rec, respId);
  }
  if (eventType === "response.completed" && resp?.status === "failed") {
    return createOpenAIResponsesFailureError(resp.error ?? rec.error, respId);
  }
  if (!eventType && rec.status === "failed") {
    return createOpenAIResponsesFailureError(rec.error, respId);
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
 * 为 `ChatOpenAIResponses` 注入多模态图片规范化与终态失败传播保护：
 * 1) 在 `_generate` / `_streamResponseChunks` / `_streamChatModelEvents` 入口规范化 `HumanMessage` 图片块，
 *    避免 `@langchain/openai` 的 Responses 转换器静默丢弃标准 `image` 块；
 * 2) 在 `completionWithRetry` 兜底补齐 `input_image.detail` 并规范化残留图片块；
 * 3) 在 `completionWithRetry` 返回流与非流式响应中消费 `response.failed` / `error` / `status: "failed"`，
 *    向上层传播上游失败原因，杜绝将半截流式输出误记为 `message.completed`。
 *
 * @author ding.shichen
 */
export function patchOpenAIResponsesMultimodalContent<T extends ChatOpenAIResponses>(model: T): T {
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
    const result = await origCompletionWithRetry(nextRequest, requestOptions);
    if (result && typeof result === "object") {
      if (Symbol.asyncIterator in result && typeof (result as AsyncIterable<unknown>)[Symbol.asyncIterator] === "function") {
        return wrapOpenAIResponsesStreamWithTerminalCheck(result as AsyncIterable<unknown>);
      }
      const nonStreamFailure = extractOpenAIResponsesFailureError(result);
      if (nonStreamFailure) {
        throw nonStreamFailure;
      }
    }
    return result;
  }) as T["completionWithRetry"];

  return model;
}
