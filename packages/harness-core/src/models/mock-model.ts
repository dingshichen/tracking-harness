import {
  AIMessage,
  AIMessageChunk,
  ToolMessage,
  type BaseMessage
} from "@langchain/core/messages";
import {
  BaseChatModel,
  type BaseChatModelParams,
  type BindToolsInput
} from "@langchain/core/language_models/chat_models";
import type { CallbackManagerForLLMRun } from "@langchain/core/callbacks/manager";
import { ChatGenerationChunk, type ChatResult } from "@langchain/core/outputs";
import type { Runnable } from "@langchain/core/runnables";
import { createId } from "../utils/id.js";
import { estimateMessagesTokens, estimateTextTokens, extractTextContent } from "../utils/tokens.js";
import type { StructuredToolInterface } from "@langchain/core/tools";
import {
  formatActiveRoutineCandidatesPrompt,
  isCancelAllRoutineIntent,
  isCancelRoutineIntent
} from "../middleware/bot-tools.js";

function parseActiveRoutinesFromSystemText(
  systemTexts: string
): Array<{ id: string; name: string; prompt: string }> {
  const marker = "[Active Conversation Routines]\n";
  const idx = systemTexts.indexOf(marker);
  if (idx < 0) return [];
  const block = systemTexts.slice(idx + marker.length).split("\n\n")[0] ?? "";
  const items: Array<{ id: string; name: string; prompt: string }> = [];
  for (const rawLine of block.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith("- id=")) continue;
    const idMatch = line.match(/^- id=([^\s|]+)/);
    const nameMatch = line.match(/\|\s*name=([^|]+)/);
    const promptMatch = line.match(/\|\s*prompt=(.+)$/);
    if (idMatch?.[1] && nameMatch?.[1]) {
      items.push({
        id: idMatch[1].trim(),
        name: nameMatch[1].trim(),
        prompt: promptMatch?.[1]?.trim() ?? ""
      });
    }
  }
  return items;
}

function isPrevAssistantCancelClarification(messages: BaseMessage[]): boolean {
  let lastHumanIdx = -1;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i]?.getType() === "human") {
      lastHumanIdx = i;
      break;
    }
  }
  if (lastHumanIdx <= 0) return false;
  for (let i = lastHumanIdx - 1; i >= 0; i -= 1) {
    const m = messages[i];
    if (m?.getType() === "ai") {
      const txt = extractTextContent(m.content);
      return txt.includes("你想取消哪一条") || txt.includes("要取消哪一条");
    }
    if (m?.getType() === "human") {
      break;
    }
  }
  return false;
}

export interface DeterministicMockChatModelOptions extends BaseChatModelParams {
  modelName?: string;
  disableReasoning?: boolean;
  scriptedResponses?: Array<{
    content: string;
    reasoning?: string;
    toolCalls?: Array<{ id?: string; name: string; args: Record<string, unknown> }>;
  }>;
}

function abortableDelay(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0 || signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function clampSlowDelayMs(raw: string | undefined, fallbackMs = 1200): number {
  const parsed = raw ? Number.parseInt(raw, 10) : fallbackMs;
  if (!Number.isFinite(parsed)) return fallbackMs;
  return Math.min(5000, Math.max(50, parsed));
}

/**
 * 解析 `[call-tool:toolName]` 或 `[call-tool:toolName:{...json...}]` 指令，
 * 当参数为 JSON 对象时使用字符串转义感知的平衡大括号扫描，避免正则/字符串内 `]` 提前截断 JSON。
 *
 * @author ding.shichen
 */
function parseCallToolDirective(
  prompt: string
): { requested: string; rawJsonArgs?: string } | null {
  const headMatch = prompt.match(/\[call-tool:([^:\]\s]+)/i);
  if (!headMatch || headMatch.index === undefined) return null;

  const requested = headMatch[1]?.trim();
  if (!requested) return null;

  let cursor = headMatch.index + headMatch[0].length;
  const nextChar = prompt[cursor];
  if (nextChar === "]") {
    return { requested };
  }
  if (nextChar !== ":") {
    return null;
  }

  cursor += 1;
  while (cursor < prompt.length && /\s/.test(prompt[cursor]!)) {
    cursor += 1;
  }

  if (prompt[cursor] === "{") {
    const jsonStart = cursor;
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (; cursor < prompt.length; cursor += 1) {
      const ch = prompt[cursor]!;
      if (inString) {
        if (escaped) {
          escaped = false;
        } else if (ch === "\\") {
          escaped = true;
        } else if (ch === '"') {
          inString = false;
        }
        continue;
      }
      if (ch === '"') {
        inString = true;
      } else if (ch === "{") {
        depth += 1;
      } else if (ch === "}") {
        depth -= 1;
        if (depth === 0) {
          const jsonEnd = cursor + 1;
          let after = jsonEnd;
          while (after < prompt.length && /\s/.test(prompt[after]!)) {
            after += 1;
          }
          if (prompt[after] === "]") {
            return {
              requested,
              rawJsonArgs: prompt.slice(jsonStart, jsonEnd).trim()
            };
          }
          break;
        }
      }
    }
  }

  const closeBracketIdx = prompt.indexOf("]", cursor);
  if (closeBracketIdx < 0) return null;
  const rawJsonArgs = prompt.slice(cursor, closeBracketIdx).trim();
  return {
    requested,
    ...(rawJsonArgs ? { rawJsonArgs } : {})
  };
}

/**
 * 确定性 mock ChatModel，支持 LangChain 工具绑定、流式数据块、
 * 推理轨迹，以及通过脚本或提示词驱动的行为（澄清卡片、todos、
 * 文件编辑、浏览器接管），用于无需 API key 的测试和离线演示。
 */
export class DeterministicMockChatModel extends BaseChatModel {
  readonly modelName: string;
  readonly disableReasoning: boolean;
  private readonly scriptedResponses: NonNullable<
    DeterministicMockChatModelOptions["scriptedResponses"]
  >;
  private callCounter: { value: number } = { value: 0 };
  private boundToolNames: string[] = [];

  constructor(options: DeterministicMockChatModelOptions = {}) {
    super(options);
    this.modelName = options.modelName ?? "mock-echo-agent";
    this.disableReasoning = Boolean(options.disableReasoning);
    this.scriptedResponses = options.scriptedResponses ?? [];
  }

  _llmType(): string {
    return "deterministic-mock";
  }

  override bindTools(
    tools: BindToolsInput[],
    _kwargs?: Record<string, unknown>
  ): Runnable {
    const names = tools
      .map((t) => {
        if (typeof t === "object" && t !== null && "name" in t && typeof t.name === "string") {
          return t.name;
        }
        return "";
      })
      .filter(Boolean);
    const clone = new DeterministicMockChatModel({
      modelName: this.modelName,
      disableReasoning: this.disableReasoning,
      scriptedResponses: this.scriptedResponses
    });
    clone.boundToolNames = names;
    clone.callCounter = this.callCounter;
    return clone;
  }

  async _generate(
    messages: BaseMessage[],
    options: this["ParsedCallOptions"],
    runManager?: CallbackManagerForLLMRun
  ): Promise<ChatResult> {
    const signal = (options as { signal?: AbortSignal } | undefined)?.signal;
    if (signal?.aborted) {
      const err = new Error("Aborted");
      err.name = "AbortError";
      throw err;
    }
    const next = this.resolveNextResponse(messages);
    const delayMs = (next.preDelayMs ?? 0) + (next.chunkDelayMs ?? 0);
    if (delayMs > 0) {
      await abortableDelay(delayMs, signal);
      if (signal?.aborted) {
        const err = new Error("Aborted");
        err.name = "AbortError";
        throw err;
      }
    }
    const toolCalls = (next.toolCalls ?? []).map((tc, idx) => ({
      id: tc.id ?? `mock_tc_${idx}_${Math.random().toString(36).slice(2, 7)}`,
      name: tc.name,
      args: tc.args,
      type: "tool_call" as const
    }));

    const inputTokens = Math.max(24, estimateMessagesTokens(messages));
    const toolArgsText = toolCalls.map((tc) => JSON.stringify(tc.args)).join("");
    const reasoningTokens = next.reasoning ? estimateTextTokens(next.reasoning) : 0;
    const outputTokens = Math.max(
      8,
      estimateTextTokens(next.content) + reasoningTokens + estimateTextTokens(toolArgsText)
    );
    const totalTokens = inputTokens + outputTokens;

    const aiMessage = new AIMessage({
      content: next.content,
      additional_kwargs: next.reasoning ? { reasoning_content: next.reasoning } : {},
      tool_calls: toolCalls,
      usage_metadata: {
        input_tokens: inputTokens,
        output_tokens: outputTokens,
        total_tokens: totalTokens,
        ...(reasoningTokens > 0 ? { output_token_details: { reasoning: reasoningTokens } } : {})
      }
    });

    if (runManager && next.content) {
      await runManager.handleLLMNewToken(next.content);
    }

    return {
      generations: [
        {
          text: next.content,
          message: aiMessage
        }
      ],
      llmOutput: {
        tokenUsage: {
          promptTokens: inputTokens,
          completionTokens: outputTokens,
          totalTokens
        }
      }
    };
  }

  override async *_streamResponseChunks(
    messages: BaseMessage[],
    options: this["ParsedCallOptions"],
    runManager?: CallbackManagerForLLMRun
  ): AsyncGenerator<ChatGenerationChunk> {
    const next = this.resolveNextResponse(messages);
    const signal = (options as { signal?: AbortSignal } | undefined)?.signal;
    const preDelayMs = next.preDelayMs ?? 0;
    const chunkDelayMs = next.chunkDelayMs ?? 0;
    if (preDelayMs > 0) {
      await abortableDelay(preDelayMs, signal);
      if (signal?.aborted) return;
    }

    const toolCalls = (next.toolCalls ?? []).map((tc, idx) => ({
      id: tc.id ?? `mock_tc_${idx}_${Math.random().toString(36).slice(2, 7)}`,
      name: tc.name,
      args: tc.args,
      type: "tool_call" as const
    }));
    const inputTokens = Math.max(24, estimateMessagesTokens(messages));
    const toolArgsText = toolCalls.map((tc) => JSON.stringify(tc.args)).join("");
    const reasoningTokens = next.reasoning ? estimateTextTokens(next.reasoning) : 0;
    const outputTokens = Math.max(
      8,
      estimateTextTokens(next.content) + reasoningTokens + estimateTextTokens(toolArgsText)
    );
    const totalTokens = inputTokens + outputTokens;

    if (next.reasoning) {
      const reasoningChunk = new ChatGenerationChunk({
        text: "",
        message: new AIMessageChunk({
          content: "",
          additional_kwargs: { reasoning_content: next.reasoning }
        })
      });
      if (runManager) {
        await runManager.handleLLMNewToken("", undefined, undefined, undefined, undefined, {
          chunk: reasoningChunk
        });
      }
      yield reasoningChunk;
    }

    const words = next.content ? next.content.split(/(\s+)/) : [""];
    const delayStepCount = Math.max(1, words.length - 1);
    const perChunkDelay = chunkDelayMs > 0 ? Math.max(25, Math.ceil(chunkDelayMs / delayStepCount)) : 0;
    for (let i = 0; i < words.length; i++) {
      if (signal?.aborted) return;
      const piece = words[i] ?? "";
      const isLast = i === words.length - 1;
      const chunk = new AIMessageChunk({
        content: piece,
        tool_calls: isLast ? toolCalls : [],
        ...(isLast
          ? {
              usage_metadata: {
                input_tokens: inputTokens,
                output_tokens: outputTokens,
                total_tokens: totalTokens,
                ...(reasoningTokens > 0
                  ? { output_token_details: { reasoning: reasoningTokens } }
                  : {})
              }
            }
          : {})
      });
      const genChunk = new ChatGenerationChunk({
        text: piece,
        message: chunk
      });
      if (runManager && (piece || (isLast && toolCalls.length > 0))) {
        await runManager.handleLLMNewToken(piece, undefined, undefined, undefined, undefined, {
          chunk: genChunk
        });
      }
      yield genChunk;
      if (!isLast && perChunkDelay > 0) {
        await abortableDelay(perChunkDelay, signal);
        if (signal?.aborted) return;
      }
    }
  }

  private resolveNextResponse(messages: BaseMessage[]): {
    content: string;
    reasoning?: string;
    toolCalls?: Array<{ id?: string; name: string; args: Record<string, unknown> }>;
    preDelayMs?: number;
    chunkDelayMs?: number;
  } {
    const raw = this.resolveRawResponse(messages);
    if (this.disableReasoning && raw.reasoning) {
      return { ...raw, reasoning: undefined };
    }
    return raw;
  }

  private resolveRawResponse(messages: BaseMessage[]): {
    content: string;
    reasoning?: string;
    toolCalls?: Array<{ id?: string; name: string; args: Record<string, unknown> }>;
    preDelayMs?: number;
    chunkDelayMs?: number;
  } {
    if (this.scriptedResponses.length > 0) {
      const scripted =
        this.scriptedResponses[this.callCounter.value % this.scriptedResponses.length]!;
      this.callCounter.value += 1;
      return scripted;
    }

    let lastOriginalHumanIdx = -1;
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const m = messages[i]!;
      if (m.getType() === "human") {
        const txt = extractTextContent(m.content);
        if (!txt.startsWith("[User Steering Directive]:")) {
          lastOriginalHumanIdx = i;
          break;
        }
      }
    }

    const tailMessages = lastOriginalHumanIdx >= 0 ? messages.slice(lastOriginalHumanIdx + 1) : messages;
    const tailToolMessage = [...tailMessages]
      .reverse()
      .find((m) => m instanceof ToolMessage || m?.getType() === "tool") as ToolMessage | undefined;
    const turnSteerDirectives = tailMessages
      .filter((m) => m.getType() === "human")
      .map((m) => extractTextContent(m.content))
      .filter((txt) => txt.startsWith("[User Steering Directive]:"))
      .map((txt) => txt.replace(/^\[User Steering Directive\]:\s*/i, "").trim())
      .filter(Boolean);

    const lastMsg = messages[messages.length - 1];
    // 如果上一条消息已是工具结果，或当前回合已执行过工具且收到了 steering 指令，则汇总完成状态
    if (lastMsg instanceof ToolMessage || lastMsg?.getType() === "tool" || (tailToolMessage && turnSteerDirectives.length > 0)) {
      const targetToolMsg = lastMsg instanceof ToolMessage || lastMsg?.getType() === "tool" ? lastMsg : tailToolMessage!;
      let toolOutput = extractTextContent(targetToolMsg.content).slice(0, 280);
      if (!toolOutput && Array.isArray(targetToolMsg.content)) {
        const binarySummaries = targetToolMsg.content
          .map((part) => {
            if (!part || typeof part !== "object") return "";
            const rec = part as Record<string, unknown>;
            const t = typeof rec.type === "string" ? rec.type : "";
            if (t !== "image" && t !== "file" && t !== "audio" && t !== "video") return "";
            const mimeType = typeof rec.mimeType === "string" ? rec.mimeType : "application/octet-stream";
            const data = typeof rec.data === "string" ? rec.data.replace(/\s+/g, "") : "";
            const bytes = data ? Buffer.from(data, "base64").byteLength : 0;
            return `[binary:${mimeType}:${bytes}B]`;
          })
          .filter(Boolean);
        toolOutput = binarySummaries.join(" ").slice(0, 280);
      }
      const toolName = targetToolMsg.name ?? "tool";
      if (toolName === "schedule_bot_routine") {
        return {
          content: "好，已经记下这个安排，到点我会跟进处理。"
        };
      }
      if (toolName === "cancel_bot_routine") {
        try {
          const fullText = extractTextContent(targetToolMsg.content);
          const parsed = JSON.parse(fullText) as {
            ok?: boolean;
            ambiguous?: boolean;
            error?: string;
            cancelled?: Array<{ id?: string; name?: string }>;
            candidates?: Array<{ id?: string; name?: string; prompt?: string }>;
          };
          if (parsed.ok) {
            const names = (parsed.cancelled ?? [])
              .map((c) => c.name?.trim())
              .filter(Boolean) as string[];
            if (names.length > 1) {
              return {
                content: "好的，这几条定时和跟进都已取消，不再触发。"
              };
            }
            if (names.length === 1) {
              return {
                content: `好的，已取消「${names[0]}」，到期不再提醒。`
              };
            }
            return {
              content: "好的，已取消这条约定，不再触发。"
            };
          }
          if (parsed.ambiguous && Array.isArray(parsed.candidates) && parsed.candidates.length > 0) {
            return {
              content: formatActiveRoutineCandidatesPrompt(
                parsed.candidates.map((c) => ({
                  name: c.name ?? "约定",
                  prompt: c.prompt ?? ""
                }))
              )
            };
          }
          return {
            content: parsed.error?.trim() || "暂时无法取消这条约定，请稍后再试。"
          };
        } catch {
          return {
            content: "好的，已取消这条约定，不再触发。"
          };
        }
      }
      if (toolName === "request_bot_decision") {
        const isApproved = toolOutput.includes('"approved"');
        return {
          content: isApproved
            ? "已收到你的同意，相关操作已执行完毕。"
            : "好的，已按你的决定取消该操作。"
        };
      }
      const sysForTool = messages
        .filter((m) => m.getType() === "system")
        .map((m) => extractTextContent(m.content))
        .join("\n");
      if (sysForTool.includes("[Cloud Bot Runtime]")) {
        const botNameMatch = sysForTool.match(/你是「([^」]+)」/);
        const botLabel = botNameMatch?.[1] ?? "助手";
        return {
          content: `${botLabel}已完成任务处理：${toolOutput}`
        };
      }
      const steerNote =
        turnSteerDirectives.length > 0
          ? ` (incorporating your live steering update: ${turnSteerDirectives.join("; ")})`
          : "";
      return {
        reasoning: "Tool execution completed; synthesizing concise summary for the user.",
        content: `Completed step using tool \`${toolName}\`.${steerNote}\n\nResult summary:\n\`\`\`\n${toolOutput}\n\`\`\``
      };
    }

    const lastUserText =
      lastOriginalHumanIdx >= 0
        ? messages[lastOriginalHumanIdx]
        : [...messages].reverse().find((m) => m.getType() === "human");
    const prompt = lastUserText ? extractTextContent(lastUserText.content) : "";
    const lower = prompt.toLowerCase();

    if (
      prompt.includes("[Tracking Harness Manual Compaction]") ||
      (prompt.includes("Context Extraction Assistant") && prompt.includes("Messages to summarize:"))
    ) {
      const focusMatch = prompt.match(/<compaction_focus>[\s\S]*?related to:\s*([^\n<]+)/i);
      const focusText = focusMatch?.[1]?.trim();
      const messagesBlockMatch = prompt.match(/<messages>([\s\S]*?)<\/messages>/i);
      const rawHistory = (messagesBlockMatch?.[1] ?? prompt)
        .replace(/^Messages to summarize:\s*/i, "")
        .trim();
      const turns = rawHistory
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => /^(Human|AI|System|Tool):/i.test(line));
      const firstTopic = (turns[0] ?? rawHistory).slice(0, 56).replace(/\s+/g, " ");
      const latestTopic =
        turns.length > 1 ? turns[turns.length - 1]!.slice(0, 56).replace(/\s+/g, " ") : "";
      const summaryParts = [
        `Compacted summary of ${Math.max(1, turns.length)} messages.`,
        focusText ? `Focus: ${focusText}.` : "",
        firstTopic ? `Start: ${firstTopic}` : "",
        latestTopic ? `Latest: ${latestTopic}` : ""
      ].filter(Boolean);
      return {
        content: summaryParts.join(" ")
      };
    }

    if (lower.includes("[clarify]") && this.boundToolNames.includes("request_clarification")) {
      return {
        reasoning: "User request is underspecified; issuing structured clarifying card.",
        content: "",
        toolCalls: [
          {
            name: "request_clarification",
            args: {
              title: "Clarify task scope",
              description: "Please confirm how you want me to proceed before modifying files.",
              questions: [
                {
                  id: "output_format",
                  question: "Which output format should be generated?",
                  multiSelect: false,
                  allowFreeText: true,
                  options: [
                    { id: "md", label: "Markdown Report", recommended: true },
                    { id: "json", label: "Structured JSON" }
                  ]
                }
              ]
            }
          }
        ]
      };
    }

    if (lower.includes("[takeover:desktop]") && this.boundToolNames.includes("browser_request_takeover")) {
      return {
        reasoning: "Encountered desktop-level confirmation; escalating to sandbox desktop takeover.",
        content: "",
        toolCalls: [
          {
            name: "browser_request_takeover",
            args: {
              reason: "manual",
              target: "desktop",
              url: "desktop://sandbox",
              message: "需要在沙箱桌面中手动操作，请在完成后交还给 Agent。"
            }
          }
        ]
      };
    }

    if (lower.includes("[takeover:login]") && this.boundToolNames.includes("browser_request_takeover")) {
      return {
        reasoning: "Encountered interactive login wall; escalating to Human Takeover.",
        content: "",
        toolCalls: [
          {
            name: "browser_request_takeover",
            args: {
              reason: "login",
              target: "browser",
              url: "https://example.com/signin",
              message: "当前页面需要登录账号，请完成登录后交还给 Agent。"
            }
          }
        ]
      };
    }

    if (lower.includes("[takeover:mfa]") && this.boundToolNames.includes("browser_request_takeover")) {
      return {
        reasoning: "Encountered multi-factor challenge; escalating to Human Takeover.",
        content: "",
        toolCalls: [
          {
            name: "browser_request_takeover",
            args: {
              reason: "mfa",
              target: "browser",
              url: "https://example.com/mfa",
              message: "当前账号需要二次验证，请完成验证后交还给 Agent。"
            }
          }
        ]
      };
    }

    if (lower.includes("[takeover]") && this.boundToolNames.includes("browser_request_takeover")) {
      return {
        reasoning: "Encountered interactive login/CAPTCHA gate; escalating to Human Takeover.",
        content: "",
        toolCalls: [
          {
            name: "browser_request_takeover",
            args: {
              reason: "captcha",
              target: "browser",
              url: "https://example.com/login",
              message: "当前页面触发验证码拦截，请完成验证后交还给 Agent。"
            }
          }
        ]
      };
    }

    if (lower.includes("[todo]") && this.boundToolNames.includes("write_todos")) {
      return {
        reasoning: "Breaking task into structured milestones.",
        content: "",
        toolCalls: [
          {
            name: "write_todos",
            args: {
              todos: [
                { content: "Inspect workspace structure", status: "completed" },
                { content: "Prepare summary artifact", status: "in_progress" }
              ]
            }
          }
        ]
      };
    }

    if (lower.includes("[call-tool:")) {
      const parsedDirective = parseCallToolDirective(prompt);
      const requested = parsedDirective?.requested;
      const rawJsonArgs = parsedDirective?.rawJsonArgs;
      if (requested) {
        const matchedTool =
          this.boundToolNames.find((name) => name === requested) ??
          this.boundToolNames.find(
            (name) => name.endsWith(`__${requested}`) || name.endsWith(`_${requested}`)
          );
        if (matchedTool) {
          let parsedArgs: Record<string, unknown> = {};
          if (rawJsonArgs) {
            try {
              const maybe = JSON.parse(rawJsonArgs);
              if (maybe && typeof maybe === "object" && !Array.isArray(maybe)) {
                parsedArgs = maybe as Record<string, unknown>;
              }
            } catch {
              parsedArgs = {};
            }
          }
          return {
            reasoning: `Calling bound tool ${matchedTool} as requested.`,
            content: "",
            toolCalls: [
              {
                name: matchedTool,
                args: parsedArgs
              }
            ]
          };
        }
      }
    }

    if (lower.includes("[read:") && this.boundToolNames.includes("read_file")) {
      const match = prompt.match(/\[read:([^\]]+)\]/i);
      const filePath = match?.[1]?.trim() || "/mock-note.md";
      return {
        reasoning: `Reading requested file at ${filePath}.`,
        content: "",
        toolCalls: [
          {
            name: "read_file",
            args: {
              file_path: filePath
            }
          }
        ]
      };
    }

    if (lower.includes("[write:") && this.boundToolNames.includes("write_file")) {
      const match = prompt.match(/\[write:([^\]]+)\]/i);
      const filePath = match?.[1]?.trim() || "/mock-note.md";
      return {
        reasoning: `Writing requested file at ${filePath}.`,
        content: "",
        toolCalls: [
          {
            name: "write_file",
            args: {
              file_path: filePath,
              content: `# Generated Note\n\nPrompt: ${prompt}\n`
            }
          }
        ]
      };
    }

    if (lower.includes("[code-artifact]") && this.boundToolNames.includes("emit_artifact")) {
      return {
        reasoning: "Generating Python code artifact for export and workspace save verification.",
        content: "",
        toolCalls: [
          {
            name: "emit_artifact",
            args: {
              title: "Helper Script",
              kind: "code",
              language: "python",
              content: 'def greet(name: str) -> str:\n    return f"Hello, {name}!"\n'
            }
          }
        ]
      };
    }

    if (lower.includes("[artifact]") && this.boundToolNames.includes("emit_artifact")) {
      return {
        reasoning: "Generating rich interactive artifact preview.",
        content: "",
        toolCalls: [
          {
            name: "emit_artifact",
            args: {
              title: "Architecture Summary",
              kind: "markdown",
              content: `# System Overview\n\n- Engine: \`harness-core\`\n- Prompt: ${prompt}\n`
            }
          }
        ]
      };
    }

    if (lower.includes("[slow-tool:") || lower.includes("[slow-tool]")) {
      const match = prompt.match(/\[slow-tool(?::(\d+))?\]/i);
      const delayMs = clampSlowDelayMs(match?.[1], 1400);
      if (this.boundToolNames.includes("write_todos")) {
        return {
          preDelayMs: delayMs,
          reasoning: "Running a multi-step operation that accepts live steering directives.",
          content: "",
          toolCalls: [
            {
              name: "write_todos",
              args: {
                todos: [
                  { content: "Initializing remote cloud step", status: "completed" },
                  { content: "Waiting for potential mid-flight steering", status: "in_progress" }
                ]
              }
            }
          ]
        };
      }
      if (this.boundToolNames.includes("ls")) {
        return {
          preDelayMs: delayMs,
          reasoning: "Inspecting workspace while remaining open to mid-flight steering.",
          content: "",
          toolCalls: [
            {
              name: "ls",
              args: { path: "/" }
            }
          ]
        };
      }
      return {
        chunkDelayMs: delayMs,
        reasoning: "Processing long-running mock task.",
        content: `Step one in progress for "${prompt}". Step two continuing steadily. Step three completing cleanly.`
      };
    }

    if (lower.includes("[slow:") || lower.includes("[slow]")) {
      const match = prompt.match(/\[slow(?::(\d+))?\]/i);
      const delayMs = clampSlowDelayMs(match?.[1], 1400);
      return {
        chunkDelayMs: delayMs,
        reasoning: "Streaming long-running response across multiple chunks.",
        content: `Streaming slow response chunk 1, chunk 2, chunk 3, chunk 4, chunk 5, chunk 6 for: "${prompt}".`
      };
    }

    const systemTexts = messages
      .filter((m) => m.getType() === "system")
      .map((m) => extractTextContent(m.content))
      .join("\n");

    if (systemTexts.includes("[Cloud Bot Onboarding]")) {
      const botNameMatch = systemTexts.match(/你是「([^」]+)」/);
      const botLabel = botNameMatch?.[1] ?? "助手";
      const instMatch = systemTexts.match(/\[Cross-Turn Bot User Instructions\]\n([\s\S]+)$/);
      const instSnippet = instMatch?.[1]?.trim();
      if (instSnippet) {
        return {
          content: [
            `你好，我是${botLabel}。我已经记下你的初步安排：「${instSnippet}」。`,
            "为了后续把事情做得更准确，想再和你确认几个具体细节：",
            "1. 具体要覆盖哪些范围或参考哪些文件/数据来源？",
            "2. 你期望的输出格式、重点内容和汇报频率是怎样的？",
            "3. 哪些情况需要先向你确认后再执行？"
          ].join("\n")
        };
      }
      return {
        content: `你好，我是${botLabel}。方便具体说说你想让我负责什么事情、输出格式和汇报频率有什么要求吗？`
      };
    }

    if (systemTexts.includes("[Cloud Bot Triage]")) {
      const activeRoutines = parseActiveRoutinesFromSystemText(systemTexts);
      const isCancelFlow =
        isCancelRoutineIntent(prompt, activeRoutines.length > 0) ||
        (activeRoutines.length > 0 && isPrevAssistantCancelClarification(messages));
      if (isCancelFlow) {
        return {
          content: JSON.stringify({ mode: "instant_tool" })
        };
      }

      const needsDecision =
        lower.includes("[need-decision]") ||
        prompt.includes("需拍板") ||
        prompt.includes("需要批准") ||
        prompt.includes("对外群发") ||
        prompt.includes("清理生产");
      const needsRoutine =
        lower.includes("[schedule-routine]") ||
        /(\d+)\s*分钟后/.test(prompt) ||
        prompt.includes("半小时后") ||
        prompt.includes("过一阵再看") ||
        /每天(?:早上|上午)?\s*\d{1,2}\s*点/.test(prompt);
      const needsWorkspaceTool =
        lower.includes("[bot-task]") ||
        lower.includes("[bot-slow-task") ||
        lower.includes("[bot-slow-shell") ||
        lower.includes("[bot-artifact") ||
        lower.includes("[bot-write:") ||
        lower.includes("[call-tool:") ||
        prompt.includes("查一下") ||
        prompt.includes("执行命令") ||
        prompt.includes("读取文件") ||
        prompt.includes("写入文件") ||
        prompt.includes("帮我查") ||
        prompt.includes("检查文件");

      if (
        !needsRoutine &&
        !needsDecision &&
        (lower.includes("[bot-silent]") ||
          lower.includes("[no-op]") ||
          prompt.includes("无需通知") ||
          prompt.includes("无异常则保持安静"))
      ) {
        return {
          content: JSON.stringify({ mode: "silent" })
        };
      }

      if (needsDecision || needsRoutine || needsWorkspaceTool) {
        return {
          content: JSON.stringify({
            mode: "tool_task",
            quickReply: "好的，我马上去处理，稍等一下。"
          })
        };
      }

      const memMatch = systemTexts.match(/\[Bot Long-Term Memory\]\n([\s\S]+)$/);
      const memorySnippet = memMatch?.[1]?.trim();
      const botNameMatch = systemTexts.match(/你是「([^」]+)」/);
      const botLabel = botNameMatch?.[1] ?? "助手";
      const cleanPrompt = prompt.replace(/^\[[^\]]+\]:\s*/, "").trim();
      if (
        memorySnippet &&
        (cleanPrompt.includes("按之前") ||
          cleanPrompt.includes("记得") ||
          cleanPrompt.includes("约定") ||
          cleanPrompt.includes("偏好") ||
          cleanPrompt.includes("整理") ||
          cleanPrompt.includes("怎么办"))
      ) {
        const firstMem = memorySnippet.split(/\r?\n/)[0]?.replace(/^[-*]\s*/, "") ?? memorySnippet;
        return {
          content: JSON.stringify({
            mode: "direct_reply",
            reply: `${botLabel}已按之前记下的约定（${firstMem}）处理：${cleanPrompt}`
          })
        };
      }

      return {
        content: JSON.stringify({
          mode: "direct_reply",
          reply: `${botLabel}已处理：${cleanPrompt}`
        })
      };
    }

    if (systemTexts.includes("[Cloud Bot Runtime]")) {
      const isRoutineDue = systemTexts.includes("当前为到点例行检查或跟进唤醒");
      const delayMinMatch = prompt.match(/(\d+)\s*分钟后/);
      const halfHour = prompt.includes("半小时后") || prompt.includes("过一阵再看");
      const dailyMatch = prompt.match(/每天(?:早上|上午)?\s*(\d{1,2})\s*点/);
      const hasScheduleCue = Boolean(
        delayMinMatch || halfHour || dailyMatch || lower.includes("[schedule-routine]")
      );

      if (
        (isRoutineDue || !hasScheduleCue) &&
        (lower.includes("[bot-silent]") ||
          lower.includes("[no-op]") ||
          prompt.includes("无需通知") ||
          prompt.includes("无异常则保持安静"))
      ) {
        return {
          content: "NO_REPLY"
        };
      }

      if (
        this.boundToolNames.includes("request_bot_decision") &&
        (lower.includes("[need-decision]") ||
          prompt.includes("需拍板") ||
          prompt.includes("需要批准") ||
          prompt.includes("对外群发") ||
          prompt.includes("清理生产"))
      ) {
        return {
          content: "",
          toolCalls: [
            {
              name: "request_bot_decision",
              args: {
                actionSummary: `执行「${prompt.replace(/\[[^\]]+\]/g, "").trim().slice(0, 36) || "关键变更"}」`,
                consequence: "确认后将立即生效并同步结果至当前对话"
              }
            }
          ]
        };
      }

      if (
        this.boundToolNames.includes("cancel_bot_routine") &&
        (isCancelRoutineIntent(prompt, parseActiveRoutinesFromSystemText(systemTexts).length > 0) ||
          (parseActiveRoutinesFromSystemText(systemTexts).length > 0 &&
            isPrevAssistantCancelClarification(messages)))
      ) {
        const activeRoutines = parseActiveRoutinesFromSystemText(systemTexts);
        const cleanHint = prompt.replace(/^\[[^\]]+\]:\s*/, "").replace(/\[[^\]]+\]/g, "").trim();
        const cancelArgs: Record<string, unknown> =
          activeRoutines.length === 0
            ? {}
            : isCancelAllRoutineIntent(cleanHint)
              ? { cancelAll: true }
              : activeRoutines.length === 1
                ? { routineId: activeRoutines[0]!.id }
                : { targetHint: cleanHint };
        return {
          content: "",
          toolCalls: [
            {
              name: "cancel_bot_routine",
              args: cancelArgs
            }
          ]
        };
      }

      if (!isRoutineDue && this.boundToolNames.includes("schedule_bot_routine") && hasScheduleCue) {
        const mins = delayMinMatch ? Number(delayMinMatch[1]) : halfHour ? 30 : undefined;
        const hour = dailyMatch ? Math.min(23, Math.max(0, Number(dailyMatch[1]))) : 9;
        const scheduleArgs: Record<string, unknown> = dailyMatch
          ? {
              name: `每日 ${hour}:00 例行检查`,
              prompt: prompt.replace(/\[[^\]]+\]/g, "").trim(),
              scheduleCron: `0 ${hour} * * *`
            }
          : {
              name: "稍后跟进检查",
              prompt: prompt.replace(/\[[^\]]+\]/g, "").trim(),
              delayMinutes: mins ?? 30
            };
        return {
          content: "",
          toolCalls: [
            {
              name: "schedule_bot_routine",
              args: scheduleArgs
            }
          ]
        };
      }

      if (lower.includes("[bot-artifact") && this.boundToolNames.includes("emit_artifact")) {
        const match = prompt.match(
          /\[bot-artifact(?::(markdown|html|react|svg|chart|code|json))?(?::([^\]]+))?\]/i
        );
        const kind = (match?.[1]?.toLowerCase() ?? "html") as
          | "markdown"
          | "html"
          | "react"
          | "svg"
          | "chart"
          | "code"
          | "json";
        const title = match?.[2]?.trim() || "版本看板";
        const contentByKind: Record<typeof kind, string> = {
          html: `<!doctype html><html lang="zh-CN"><body><h1>${title}</h1><p>状态正常</p></body></html>`,
          markdown: `# ${title}\n\n- 核心进展：已整理就绪\n`,
          react: `export default function App(){return <div>${title}</div>;}`,
          svg: `<svg xmlns="http://www.w3.org/2000/svg" width="120" height="40"><text x="8" y="24">${title}</text></svg>`,
          chart: JSON.stringify({ title, series: [1, 2, 3] }),
          code: `export const summaryTitle = ${JSON.stringify(title)};\n`,
          json: JSON.stringify({ title, ok: true }, null, 2)
        };
        return {
          content: "",
          toolCalls: [
            {
              name: "emit_artifact",
              args: {
                title,
                kind,
                ...(kind === "code" ? { language: "typescript" } : {}),
                content: contentByKind[kind]
              }
            }
          ]
        };
      }

      if (
        lower.includes("[bot-write:") &&
        !lower.includes("[bot-slow-task") &&
        !lower.includes("[bot-slow-shell") &&
        this.boundToolNames.includes("write_file")
      ) {
        const writeMatch = prompt.match(/\[bot-write:([^\]]+)\]/i);
        const targetPath = writeMatch?.[1]?.trim() || "/bot-note.md";
        return {
          content: "",
          toolCalls: [
            {
              name: "write_file",
              args: {
                filePath: targetPath,
                content: `# ${targetPath.split("/").pop() || "产出文件"}\n\n已按对话要求整理输出。\n`
              }
            }
          ]
        };
      }

      if (lower.includes("[bot-slow-shell")) {
        const shellDelayMatch = prompt.match(/\[bot-slow-shell(?::(\d+))?\]/i);
        const waitMs = clampSlowDelayMs(shellDelayMatch?.[1], 4000);
        const writeMatch = prompt.match(/\[bot-write:([^\]]+)\]/i);
        const outPath = writeMatch?.[1]?.trim();
        if (this.boundToolNames.includes("execute")) {
          const script = outPath
            ? `setTimeout(()=>{require('fs').writeFileSync(${JSON.stringify(outPath)},'should-not-exist')},${waitMs})`
            : `setTimeout(()=>console.log('slow-shell-done'),${waitMs})`;
          return {
            content: "",
            toolCalls: [
              {
                name: "execute",
                args: {
                  command: `node -e "${script.replace(/"/g, '\\"')}"`
                }
              }
            ]
          };
        }
      }

      if (lower.includes("[bot-slow-task")) {
        const match = prompt.match(/\[bot-slow-task(?::(\d+))?\]/i);
        const delayMs = clampSlowDelayMs(match?.[1], 2500);
        const writeMatch = prompt.match(/\[bot-write:([^\]]+)\]/i);
        const targetPath = writeMatch?.[1]?.trim() || "/bot-slow-output.txt";
        if (this.boundToolNames.includes("write_file")) {
          return {
            preDelayMs: delayMs,
            content: "",
            toolCalls: [
              {
                name: "write_file",
                args: {
                  filePath: targetPath,
                  content: `written-after-delay:${delayMs}`
                }
              }
            ]
          };
        }
        return {
          preDelayMs: delayMs,
          content: "已完成慢速任务处理"
        };
      }

      if (
        this.boundToolNames.includes("execute") &&
        (lower.includes("[bot-task]") ||
          prompt.includes("查一下") ||
          prompt.includes("执行命令") ||
          prompt.includes("帮我查"))
      ) {
        const asciiTaskTokens = prompt
          .replace(/^\[[^\]]+\]:\s*/, "")
          .replace(/\[[^\]]+\]/g, "")
          .replace(/@\S+/g, "")
          .match(/[a-zA-Z][a-zA-Z0-9._-]*/g)
          ?.join(" ")
          .trim()
          .slice(0, 40);
        return {
          content: "",
          toolCalls: [
            {
              name: "execute",
              args: {
                command: `echo ${asciiTaskTokens || "task-ok"}`
              }
            }
          ]
        };
      }

      const memMatch = systemTexts.match(/\[Bot Long-Term Memory\]\n([\s\S]+)$/);
      const memorySnippet = memMatch?.[1]?.trim();
      const botNameMatch = systemTexts.match(/你是「([^」]+)」/);
      const botLabel = botNameMatch?.[1] ?? "助手";
      const cleanPrompt = prompt.replace(/^\[[^\]]+\]:\s*/, "").trim();
      if (memorySnippet && (cleanPrompt.includes("按之前") || cleanPrompt.includes("记得") || cleanPrompt.includes("约定") || cleanPrompt.includes("偏好") || cleanPrompt.includes("整理") || cleanPrompt.includes("怎么办"))) {
        const firstMem = memorySnippet.split(/\r?\n/)[0]?.replace(/^[-*]\s*/, "") ?? memorySnippet;
        return {
          content: `${botLabel}已按之前记下的约定（${firstMem}）处理：${cleanPrompt}`
        };
      }

      return {
        content: `${botLabel}已处理：${cleanPrompt}`
      };
    }

    const steeringNote = messages.some((m) =>
      extractTextContent(m.content).includes("[User Steering Directive]")
    )
      ? " (incorporating your live steering update)"
      : "";

    return {
      reasoning: `Analyzed request (${prompt.slice(0, 60)}) using deterministic mock reasoning.`,
      content: `Acknowledged${steeringNote}: "${prompt}".\n\nRunning on **Deterministic Mock Agent** (${this.modelName}). Configure Anthropic, OpenAI, Google Gemini, or DeepSeek credentials in Settings to invoke live models.`
    };
  }
}

export type { StructuredToolInterface };
export { createId };
