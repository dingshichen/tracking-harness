import { createHash } from "node:crypto";
import type { AIMessage, AIMessageChunk, BaseMessage } from "@langchain/core/messages";
import { createId } from "./id.js";

/**
 * 为缺失 `tool_calls[].id` 的模型输出按 `(messageId, slotIndex)` 推导确定性 `toolCallId`，
 * 使流式汇编器、`afterModel` 补齐逻辑与 `ToolNode` 产出的 `ToolMessage.tool_call_id` 严格一致。
 *
 * @author ding.shichen
 */
export function deriveDeterministicToolCallId(messageId: string, slotIndex: number): string {
  const normalized = messageId.trim();
  const digest = createHash("sha256").update(normalized).digest("hex").slice(0, 12);
  return `tc_slot_${digest}_${slotIndex}`;
}

/**
 * 有状态流式 `<think>...</think>` 标签解析器：
 * 针对通过 OpenAI 兼容接口输出的推理模型（如 Qwen3、DeepSeek-R1、GLM、vLLM/Ollama），
 * 仅在助手首部出现 `<think>` 时进入思考态，将标签内增量拆分至 `reasoningDelta`，
 * 标签外正文拆分至 `textDelta`，避免跨 chunk 截断导致残留半截标签或误伤正文代码块。
 *
 * @author ding.shichen
 */
export class ThinkTagStreamParser {
  private static readonly OPEN_TAG = "<think>";
  private static readonly CLOSE_TAG = "</think>";

  private state: "initial" | "thinking" | "content" = "initial";
  private buffer = "";

  feed(rawChunk: string): { reasoningDelta: string; textDelta: string } {
    if (!rawChunk) {
      return { reasoningDelta: "", textDelta: "" };
    }

    if (this.state === "content") {
      return { reasoningDelta: "", textDelta: rawChunk };
    }

    this.buffer += rawChunk;
    let reasoningDelta = "";
    let textDelta = "";

    if (this.state === "initial") {
      const trimmedStart = this.buffer.trimStart();
      if (trimmedStart.length === 0) {
        // 仅收到前导空白，暂存等待后续字符确认是否以 <think> 开头
        if (this.buffer.length > 32) {
          this.state = "content";
          const out = this.buffer;
          this.buffer = "";
          return { reasoningDelta: "", textDelta: out };
        }
        return { reasoningDelta: "", textDelta: "" };
      }

      if (trimmedStart.startsWith(ThinkTagStreamParser.OPEN_TAG)) {
        const openIdx = this.buffer.indexOf(ThinkTagStreamParser.OPEN_TAG);
        this.buffer = this.buffer.slice(openIdx + ThinkTagStreamParser.OPEN_TAG.length);
        this.state = "thinking";
      } else if (ThinkTagStreamParser.OPEN_TAG.startsWith(trimmedStart)) {
        // 可能是被分片的 "<th" 前缀，继续等待下一帧
        return { reasoningDelta: "", textDelta: "" };
      } else {
        this.state = "content";
        const out = this.buffer;
        this.buffer = "";
        return { reasoningDelta: "", textDelta: out };
      }
    }

    if (this.state === "thinking") {
      const closeIdx = this.buffer.indexOf(ThinkTagStreamParser.CLOSE_TAG);
      if (closeIdx >= 0) {
        reasoningDelta += this.buffer.slice(0, closeIdx);
        const afterClose = this.buffer
          .slice(closeIdx + ThinkTagStreamParser.CLOSE_TAG.length)
          .replace(/^\r?\n/, "");
        this.buffer = "";
        this.state = "content";
        textDelta += afterClose;
      } else {
        const holdLen = longestTagPrefixSuffix(this.buffer, ThinkTagStreamParser.CLOSE_TAG);
        const safeEnd = this.buffer.length - holdLen;
        if (safeEnd > 0) {
          reasoningDelta += this.buffer.slice(0, safeEnd);
          this.buffer = this.buffer.slice(safeEnd);
        }
      }
    }

    return { reasoningDelta, textDelta };
  }

  flush(): { reasoningDelta: string; textDelta: string } {
    if (!this.buffer) {
      return { reasoningDelta: "", textDelta: "" };
    }
    const leftover = this.buffer;
    this.buffer = "";
    if (this.state === "thinking") {
      this.state = "content";
      return { reasoningDelta: leftover, textDelta: "" };
    }
    this.state = "content";
    return { reasoningDelta: "", textDelta: leftover };
  }

  reset(): void {
    this.state = "initial";
    this.buffer = "";
  }
}

function longestTagPrefixSuffix(text: string, tag: string): number {
  const maxCheck = Math.min(text.length, tag.length - 1);
  for (let len = maxCheck; len >= 1; len -= 1) {
    if (text.endsWith(tag.slice(0, len))) {
      return len;
    }
  }
  return 0;
}

/**
 * 从 LangChain `AIMessageChunk` / `AIMessage` 中跨供应商统一提取思考增量与正文增量：
 * - Anthropic / Google Gemini：`content` 数组中的 `{ type: "thinking", thinking: string }`
 * - OpenAI Responses API：`content` 数组中的 `{ type: "reasoning", reasoning: string }` 或 `additional_kwargs.reasoning.summary`
 * - DeepSeek / OpenAI 兼容网关：`additional_kwargs.reasoning_content` / `additional_kwargs.reasoning`
 * - `<think>...</think>` 流式内嵌思考标签自动剥离
 *
 * @author ding.shichen
 */
export function extractReasoningAndTextFromMessage(
  message: BaseMessage,
  thinkParser?: ThinkTagStreamParser
): { reasoningDelta: string; textDelta: string } {
  const reasoningParts: string[] = [];
  const rawTextParts: string[] = [];
  let sawContentReasoningBlock = false;

  const content = message.content;
  if (typeof content === "string") {
    if (content) rawTextParts.push(content);
  } else if (Array.isArray(content)) {
    for (const part of content) {
      if (typeof part === "string") {
        if (part) rawTextParts.push(part);
        continue;
      }
      if (!part || typeof part !== "object") continue;
      const rec = part as Record<string, unknown>;
      const blockType = typeof rec.type === "string" ? rec.type : "";

      if (blockType === "thinking") {
        sawContentReasoningBlock = true;
        if (typeof rec.thinking === "string" && rec.thinking) {
          reasoningParts.push(rec.thinking);
        } else if (typeof rec.text === "string" && rec.text) {
          reasoningParts.push(rec.text);
        }
        continue;
      }

      if (blockType === "reasoning") {
        sawContentReasoningBlock = true;
        if (typeof rec.reasoning === "string" && rec.reasoning) {
          reasoningParts.push(rec.reasoning);
        } else if (Array.isArray(rec.summary)) {
          for (const item of rec.summary) {
            if (item && typeof item === "object" && typeof (item as { text?: unknown }).text === "string") {
              const sText = (item as { text: string }).text;
              if (sText) reasoningParts.push(sText);
            }
          }
        }
        continue;
      }

      if (
        blockType === "tool_use" ||
        blockType === "server_tool_use" ||
        blockType === "input_json_delta" ||
        blockType === "tool_call" ||
        blockType === "tool_call_chunk" ||
        blockType === "functionCall" ||
        blockType === "functionResponse" ||
        blockType === "redacted_thinking" ||
        blockType === "image" ||
        blockType === "image_url" ||
        blockType === "file" ||
        blockType === "audio" ||
        blockType === "video" ||
        blockType === "inlineData"
      ) {
        continue;
      }

      if (typeof rec.text === "string" && rec.text) {
        if (rec.thought === true) {
          sawContentReasoningBlock = true;
          reasoningParts.push(rec.text);
        } else {
          rawTextParts.push(rec.text);
        }
      }
    }
  }

  const kw = (message.additional_kwargs ?? {}) as Record<string, unknown>;
  if (typeof kw.reasoning_content === "string" && kw.reasoning_content) {
    reasoningParts.push(kw.reasoning_content);
  } else if (!sawContentReasoningBlock && kw.reasoning !== undefined && kw.reasoning !== null) {
    if (typeof kw.reasoning === "string" && kw.reasoning) {
      reasoningParts.push(kw.reasoning);
    } else if (typeof kw.reasoning === "object") {
      const rObj = kw.reasoning as Record<string, unknown>;
      if (typeof rObj.text === "string" && rObj.text) {
        reasoningParts.push(rObj.text);
      } else if (Array.isArray(rObj.summary)) {
        for (const item of rObj.summary) {
          if (item && typeof item === "object" && typeof (item as { text?: unknown }).text === "string") {
            const sText = (item as { text: string }).text;
            if (sText) reasoningParts.push(sText);
          }
        }
      }
    }
  }

  const directReasoning = reasoningParts.join("");
  const joinedRawText = rawTextParts.join("");

  if (!joinedRawText) {
    return { reasoningDelta: directReasoning, textDelta: "" };
  }

  // 若上游已通过结构化字段返回思考内容，则正文无需再走 <think> 剥离
  if (directReasoning || !thinkParser) {
    return { reasoningDelta: directReasoning, textDelta: joinedRawText };
  }

  const parsed = thinkParser.feed(joinedRawText);
  return {
    reasoningDelta: parsed.reasoningDelta,
    textDelta: parsed.textDelta
  };
}

/**
 * 从 LangChain `AIMessage` / `AIMessageChunk` 中提取模型原生直出的图片块（如 Gemini Native Image）。
 *
 * @author ding.shichen
 */
export function extractGeneratedImagesFromMessage(
  message: BaseMessage
): Array<{ mimeType: string; data: string }> {
  const content = message.content;
  if (!Array.isArray(content)) return [];
  const images: Array<{ mimeType: string; data: string }> = [];
  for (const part of content) {
    if (!part || typeof part !== "object") continue;
    const rec = part as Record<string, unknown>;
    if (rec.thought === true) continue;
    if (rec.type === "image" && typeof rec.data === "string" && rec.data.trim()) {
      images.push({
        mimeType:
          typeof rec.mimeType === "string" && rec.mimeType.trim()
            ? rec.mimeType.trim()
            : "image/png",
        data: rec.data.replace(/\s+/g, "")
      });
      continue;
    }
    const inlineData =
      rec.inlineData && typeof rec.inlineData === "object"
        ? (rec.inlineData as Record<string, unknown>)
        : undefined;
    if (inlineData && typeof inlineData.data === "string" && inlineData.data.trim()) {
      images.push({
        mimeType:
          typeof inlineData.mimeType === "string" && inlineData.mimeType.trim()
            ? inlineData.mimeType.trim()
            : "image/png",
        data: inlineData.data.replace(/\s+/g, "")
      });
    }
  }
  return images;
}

const PREVIEW_TARGET_KEYS = [
  "file_path",
  "path",
  "command",
  "query",
  "url",
  "pattern",
  "glob",
  "title",
  "subagent_type",
  "description",
  "prompt"
] as const;

/**
 * 从尚未闭合的流式 JSON 参数缓冲中安全提取已完成闭合引号的关键目标字段，
 * 使模型在流式生成大文件写入内容期间，前端也能第一时间展示目标路径或命令。
 *
 * @author ding.shichen
 */
export function extractPartialJsonPreviewArgs(rawJson: string): Record<string, unknown> {
  const trimmed = rawJson.trim();
  if (!trimmed) return {};
  try {
    const parsed = JSON.parse(trimmed);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // JSON 尚未流式闭合，继续按字段名嗅探已完成的首部键值
  }

  const out: Record<string, unknown> = {};
  for (const key of PREVIEW_TARGET_KEYS) {
    const escapedKey = key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const strMatch = new RegExp(
      `"${escapedKey}"\\s*:\\s*"((?:\\\\.|[^"\\\\])*)"`
    ).exec(trimmed);
    if (strMatch && strMatch[1] !== undefined) {
      try {
        out[key] = JSON.parse(`"${strMatch[1]}"`);
      } catch {
        out[key] = strMatch[1];
      }
    }
  }
  return out;
}

function stableJsonStringify(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value) ?? "null";
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableJsonStringify(item)).join(",")}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj)
    .filter((key) => obj[key] !== undefined)
    .sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${stableJsonStringify(obj[key])}`).join(",")}}`;
}

/** 流式工具调用拼装后的动作：第一次出现记为开始，参数增长记为更新。 */
export type ToolStreamAction =
  | {
      kind: "started";
      toolCallId: string;
      toolName: string;
      args: Record<string, unknown>;
    }
  | {
      kind: "updated";
      toolCallId: string;
      toolName: string;
      args: Record<string, unknown>;
    };

interface AssembledToolEntry {
  toolCallId: string;
  toolName: string;
  rawArgsBuffer: string;
  emittedStarted: boolean;
  lastEmittedArgsJson: string;
  isSyntheticId?: boolean;
}

/**
 * 追踪单轮流式响应中的 `tool_call_chunks` 与完整 `tool_calls`：
 * 1. 收到工具名称与 ID 首帧立即产生 `started`；
 * 2. 参数流式增长中一旦解析出目标路径/命令/查询词，产生去重后的轻量 `updated`；
 * 3. 节点完成收到完整解析后的 `AIMessage.tool_calls` 时，自动补齐最终完整 `args`。
 *
 * @author ding.shichen
 */
export class ToolCallStreamAssembler {
  private readonly byId = new Map<string, AssembledToolEntry>();
  private readonly idByStepSlot = new Map<string, string>();
  private readonly createdIdsByStep = new Map<string, Set<string>>();

  /**
   * 丢弃某次失败模型尝试（如主模型流式中断回退到备用模型）在该 `stepKey` 中产生的半截工具调用状态，
   * 避免失败尝试的残缺槽位或参数污染后续重试。
   *
   * @author ding.shichen
   */
  discardStep(stepKey: string): string[] {
    const discardedIds: string[] = [];
    const prefix = `${stepKey}:`;
    for (const slotKey of Array.from(this.idByStepSlot.keys())) {
      if (slotKey.startsWith(prefix)) {
        this.idByStepSlot.delete(slotKey);
      }
    }
    const created = this.createdIdsByStep.get(stepKey);
    if (created) {
      for (const id of created) {
        this.byId.delete(id);
        discardedIds.push(id);
      }
      this.createdIdsByStep.delete(stepKey);
    }
    return discardedIds;
  }

  private trackCreatedId(stepKey: string, callId: string): void {
    let set = this.createdIdsByStep.get(stepKey);
    if (!set) {
      set = new Set<string>();
      this.createdIdsByStep.set(stepKey, set);
    }
    set.add(callId);
  }

  /**
   * 中断恢复续跑时，将本回合已发射过 `tool.started` 的工具预注入汇编器，
   * 避免 HITL 恢复节点回放 `AIMessage` 时重复发射 `tool.started`，同时保留 `edit` 审批触发 `tool.updated` 与 `getResolvedArgs` 能力。
   *
   * @author ding.shichen
   */
  seedExistingToolCall(
    toolCallId: string,
    toolName: string,
    args: Record<string, unknown>
  ): void {
    const id = toolCallId.trim();
    if (!id) return;
    const normalizedArgs =
      args && typeof args === "object" && !Array.isArray(args) ? args : {};
    this.byId.set(id, {
      toolCallId: id,
      toolName: toolName.trim() || "tool",
      rawArgsBuffer: "",
      emittedStarted: true,
      lastEmittedArgsJson: stableJsonStringify(normalizedArgs)
    });
  }

  ingestStreamChunk(message: BaseMessage, stepKey = "default"): ToolStreamAction[] {
    const actions: ToolStreamAction[] = [];
    const aiChunk = message as AIMessageChunk;
    const msgId = typeof message.id === "string" && message.id.trim() ? message.id.trim() : undefined;
    const rawChunks = Array.isArray(aiChunk.tool_call_chunks) ? aiChunk.tool_call_chunks : [];

    for (const chunk of rawChunks) {
      if (!chunk || typeof chunk !== "object") continue;
      const slotIndex = typeof chunk.index === "number" ? chunk.index : 0;
      const slotKey = `${stepKey}:${slotIndex}`;
      const rawChunkName = typeof chunk.name === "string" ? chunk.name.trim() : "";
      const rawChunkArgs = typeof chunk.args === "string" ? chunk.args : "";
      let callId = typeof chunk.id === "string" && chunk.id.trim() ? chunk.id.trim() : undefined;
      let isSyntheticId = false;

      if (callId) {
        this.idByStepSlot.set(slotKey, callId);
      } else {
        callId = this.idByStepSlot.get(slotKey);
        if (callId) {
          isSyntheticId = Boolean(this.byId.get(callId)?.isSyntheticId);
        }
      }

      if (!callId && (rawChunkName || rawChunkArgs)) {
        callId = msgId ? deriveDeterministicToolCallId(msgId, slotIndex) : createId("tc");
        isSyntheticId = true;
        this.idByStepSlot.set(slotKey, callId);
      }
      if (!callId) continue;

      let entry = this.byId.get(callId);
      let nameChanged = false;
      if (!entry) {
        entry = {
          toolCallId: callId,
          toolName: rawChunkName,
          rawArgsBuffer: "",
          emittedStarted: false,
          lastEmittedArgsJson: "{}",
          isSyntheticId
        };
        this.byId.set(callId, entry);
        this.trackCreatedId(stepKey, callId);
      } else if (rawChunkName) {
        const prevToolName = entry.toolName;
        if (!entry.toolName) {
          entry.toolName = rawChunkName;
        } else if (entry.rawArgsBuffer === "") {
          // 仅在参数流尚未开始前拼接流式分片工具名，同时避免重复完整工具名被翻倍拼接
          if (rawChunkName !== entry.toolName || entry.toolName.length === 1) {
            entry.toolName += rawChunkName;
          }
        }
        nameChanged = entry.toolName !== prevToolName;
      }

      if (rawChunkArgs) {
        entry.rawArgsBuffer += rawChunkArgs;
      }

      if (!entry.toolName) continue;

      const previewArgs = extractPartialJsonPreviewArgs(entry.rawArgsBuffer);
      const previewJson = stableJsonStringify(previewArgs);

      if (!entry.emittedStarted) {
        entry.emittedStarted = true;
        entry.lastEmittedArgsJson = previewJson;
        actions.push({
          kind: "started",
          toolCallId: entry.toolCallId,
          toolName: entry.toolName,
          args: previewArgs
        });
      } else {
        const argsChanged =
          Object.keys(previewArgs).length > 0 && previewJson !== entry.lastEmittedArgsJson;
        if (nameChanged || argsChanged) {
          if (argsChanged) {
            entry.lastEmittedArgsJson = previewJson;
          }
          actions.push({
            kind: "updated",
            toolCallId: entry.toolCallId,
            toolName: entry.toolName,
            args: argsChanged ? previewArgs : (this.getResolvedArgs(entry.toolCallId) ?? previewArgs)
          });
        }
      }
    }

    // 同时兼容直接填充 tool_calls 的模型（如 DeterministicMockChatModel 或完整消息块）
    const directCalls = Array.isArray((message as AIMessage).tool_calls)
      ? (message as AIMessage).tool_calls!
      : [];
    for (let directIdx = 0; directIdx < directCalls.length; directIdx += 1) {
      const tc = directCalls[directIdx];
      if (!tc || typeof tc.name !== "string") continue;
      const canonicalName = tc.name.trim();
      if (!canonicalName) continue;

      const slotKey = `${stepKey}:${directIdx}`;
      const explicitId = typeof tc.id === "string" && tc.id.trim() ? tc.id.trim() : undefined;
      let callId = explicitId;
      let isSyntheticId = false;

      if (callId) {
        // 若流式阶段省略了 id 已为同槽位发射合成 started，优先复用槽位或绑定真实 id 避免重复 started
        const existingSlotId = this.idByStepSlot.get(slotKey);
        if (!this.byId.has(callId) && existingSlotId) {
          const slotEntry = this.byId.get(existingSlotId);
          if (slotEntry?.isSyntheticId) {
            callId = existingSlotId;
            isSyntheticId = true;
          }
        }
        this.idByStepSlot.set(slotKey, callId);
      } else {
        const existingSlotId = this.idByStepSlot.get(slotKey);
        if (existingSlotId) {
          callId = existingSlotId;
          isSyntheticId = Boolean(this.byId.get(existingSlotId)?.isSyntheticId);
        } else {
          callId = msgId ? deriveDeterministicToolCallId(msgId, directIdx) : createId("tc");
          isSyntheticId = true;
          this.idByStepSlot.set(slotKey, callId);
        }
      }

      const argsObj =
        tc.args && typeof tc.args === "object" && !Array.isArray(tc.args)
          ? (tc.args as Record<string, unknown>)
          : {};
      const argsJson = stableJsonStringify(argsObj);

      let entry = this.byId.get(callId);
      if (!entry) {
        entry = {
          toolCallId: callId,
          toolName: canonicalName,
          rawArgsBuffer: "",
          emittedStarted: true,
          lastEmittedArgsJson: argsJson,
          isSyntheticId
        };
        this.byId.set(callId, entry);
        this.trackCreatedId(stepKey, callId);
        actions.push({
          kind: "started",
          toolCallId: callId,
          toolName: canonicalName,
          args: argsObj
        });
      } else if (!entry.emittedStarted) {
        entry.toolName = canonicalName;
        entry.emittedStarted = true;
        entry.lastEmittedArgsJson = argsJson;
        actions.push({
          kind: "started",
          toolCallId: callId,
          toolName: entry.toolName,
          args: argsObj
        });
      } else {
        const nameChanged = canonicalName !== entry.toolName;
        const argsChanged =
          Object.keys(argsObj).length > 0 && argsJson !== entry.lastEmittedArgsJson;
        if (nameChanged || argsChanged) {
          if (nameChanged) {
            entry.toolName = canonicalName;
          }
          if (argsChanged) {
            entry.lastEmittedArgsJson = argsJson;
          }
          actions.push({
            kind: "updated",
            toolCallId: callId,
            toolName: entry.toolName,
            args: argsChanged ? argsObj : (this.getResolvedArgs(callId) ?? argsObj)
          });
        }
      }
    }

    // 兼容非流式畸形工具调用（invalid_tool_calls）：若此前未通过流式 chunk 发射 started，
    // 补发 started 以便与 InvalidToolCallsRecoveryMiddleware 注入的 error ToolMessage 形成 tool.started → tool.completed(isError:true) 闭环。
    const invalidCalls = Array.isArray((message as AIMessage).invalid_tool_calls)
      ? (message as AIMessage).invalid_tool_calls!
      : [];
    for (const inv of invalidCalls) {
      if (!inv || !inv.name) continue;
      const callId = inv.id?.trim();
      if (!callId || this.byId.has(callId)) continue;
      const previewArgs =
        typeof inv.args === "string" ? extractPartialJsonPreviewArgs(inv.args) : {};
      const previewJson = stableJsonStringify(previewArgs);
      this.byId.set(callId, {
        toolCallId: callId,
        toolName: inv.name,
        rawArgsBuffer: typeof inv.args === "string" ? inv.args : "",
        emittedStarted: true,
        lastEmittedArgsJson: previewJson
      });
      actions.push({
        kind: "started",
        toolCallId: callId,
        toolName: inv.name,
        args: previewArgs
      });
    }

    return actions;
  }

  /**
   * 当下游 `ToolMessage` 缺失 `tool_call_id` 时，按工具名匹配尚未完成的已启动条目，
   * 避免生成第三套随机 ID 导致前端工具卡片永久停留在“执行中”。
   *
   * @author ding.shichen
   */
  resolveUnmatchedToolCallId(
    toolName: string,
    completedIds: ReadonlySet<string>
  ): string | undefined {
    const normalizedName = toolName.trim();
    let fallbackByName: string | undefined;
    let fallbackSynthetic: string | undefined;

    for (const entry of this.byId.values()) {
      if (!entry.emittedStarted || completedIds.has(entry.toolCallId)) continue;
      if (normalizedName && entry.toolName === normalizedName) {
        if (entry.isSyntheticId) {
          return entry.toolCallId;
        }
        if (!fallbackByName) {
          fallbackByName = entry.toolCallId;
        }
      } else if (entry.isSyntheticId && !fallbackSynthetic) {
        fallbackSynthetic = entry.toolCallId;
      }
    }

    return fallbackByName ?? fallbackSynthetic;
  }

  getResolvedArgs(toolCallId: string): Record<string, unknown> | undefined {
    const entry = this.byId.get(toolCallId);
    if (!entry) return undefined;
    try {
      const parsed = JSON.parse(entry.lastEmittedArgsJson);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed) && Object.keys(parsed).length > 0) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      // ignore
    }
    return undefined;
  }

  hasStarted(toolCallId: string): boolean {
    return Boolean(this.byId.get(toolCallId)?.emittedStarted);
  }
}
