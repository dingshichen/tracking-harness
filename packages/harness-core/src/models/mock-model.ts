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

function tryParseJsonRecord(raw: string): Record<string, unknown> | null {
  const trimmed = raw.trim();
  if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) return null;
  try {
    const parsed = JSON.parse(trimmed);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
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
      const sysForTool = messages
        .filter((m) => m.getType() === "system")
        .map((m) => extractTextContent(m.content))
        .join("\n");
      if (sysForTool.includes("[Super-agent Router]")) {
        return { content: "已完成路由与对外交付。" };
      }
      if (sysForTool.includes("[Super-agent Worker]")) {
        if (toolName === "sa_report" || toolName === "sa_handback") {
          return { content: "已向 Router 汇报。" };
        }
        if (toolName === "bg_start") {
          return { content: "后台任务已启动，等待完成后继续。" };
        }
        if (toolName === "sa_ack" && this.boundToolNames.includes("sa_report")) {
          return {
            content: "",
            toolCalls: [
              {
                name: "sa_report",
                args: {
                  state: "ready",
                  summary: "已采纳话题跟进并完成处理。"
                }
              }
            ]
          };
        }
        if (this.boundToolNames.includes("sa_report")) {
          return {
            content: "",
            toolCalls: [
              {
                name: "sa_report",
                args: {
                  state: "ready",
                  summary: `已完成操作（${toolName}）：${toolOutput.slice(0, 120)}`
                }
              }
            ]
          };
        }
        return { content: `已完成：${toolOutput.slice(0, 120)}` };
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

    if (systemTexts.includes("[Super-agent Router]")) {
      // 收集最后一个 AI/Tool 消息之后的全部连续 HumanMessage（支持 steer 批处理多张候选卡）
      const trailingHumans: BaseMessage[] = [];
      for (let i = messages.length - 1; i >= 0; i -= 1) {
        if (messages[i]?.getType() === "human") {
          trailingHumans.unshift(messages[i]!);
        } else {
          break;
        }
      }
      const cards = trailingHumans
        .map((m) => tryParseJsonRecord(extractTextContent(m.content)))
        .filter((c): c is Record<string, unknown> => Boolean(c));

      const routeDecisions: Array<Record<string, unknown>> = [];
      const extraToolCalls: Array<{ name: string; args: Record<string, unknown> }> = [];

      for (const card of cards) {
        const kind = typeof card.kind === "string" ? card.kind : "";
        if (kind === "candidate") {
          const triggerId = String(card.trigger_id ?? "");
          const txt = String(card.text ?? "");
          const lowerTxt = txt.toLowerCase();
          const cleanTxt = txt.replace(/@\S+/g, "").replace(/\[[^\]]+\]/g, "").trim() || "处理事项";
          const related = Array.isArray(card.related_tickets)
            ? (card.related_tickets as Array<{ ticket_id?: string }>)
            : [];

          if (lowerTxt.includes("[sa-ignore]")) {
            routeDecisions.push({ kind: "ignore", trigger_id: triggerId, reason: "无需介入" });
            continue;
          }
          const stopMatch = txt.match(/\[sa-stop:([^\]]+)\]/i);
          if (stopMatch?.[1] || ((txt.includes("停下") || txt.includes("停止")) && related[0]?.ticket_id)) {
            routeDecisions.push({
              kind: "stop",
              trigger_id: triggerId,
              ticket_id: stopMatch?.[1]?.trim() || related[0]!.ticket_id!,
              reason: "用户要求停止"
            });
            continue;
          }
          const attachMatch = txt.match(/\[sa-attach:([^\]]+)\]/i);
          if (attachMatch?.[1]) {
            routeDecisions.push({
              kind: "attach",
              trigger_id: triggerId,
              ticket_id: attachMatch[1].trim()
            });
            continue;
          }
          if (lowerTxt.includes("[sa-routine]") && this.boundToolNames.includes("sa_routine_schedule")) {
            extraToolCalls.push({
              name: "sa_routine_schedule",
              args: {
                trigger_id: triggerId,
                name: "稍后跟进提醒",
                prompt: cleanTxt,
                delay_minutes: 30
              }
            });
            routeDecisions.push({
              kind: "answer",
              trigger_id: triggerId,
              text: "好的，已记下 30 分钟后跟进。"
            });
            continue;
          }
          const wantsWorker =
            card.source === "routine" ||
            lowerTxt.includes("[sa-task]") ||
            lowerTxt.includes("[sa-attention]") ||
            lowerTxt.includes("[sa-bg]") ||
            lowerTxt.includes("[sa-slow") ||
            lowerTxt.includes("[sa-handback]") ||
            lowerTxt.includes("[sa-write:") ||
            lowerTxt.includes("[sa-artifact") ||
            txt.includes("帮我") ||
            txt.includes("执行") ||
            txt.includes("排查") ||
            txt.includes("修复") ||
            txt.includes("检查") ||
            txt.includes("写入") ||
            txt.includes("整理");
          if (lowerTxt.includes("[sa-answer]") || !wantsWorker) {
            routeDecisions.push({
              kind: "answer",
              trigger_id: triggerId,
              text: `收到：${cleanTxt.slice(0, 60)}`
            });
          } else {
            routeDecisions.push({
              kind: "accept",
              trigger_id: triggerId,
              title: cleanTxt.slice(0, 48),
              short_name: `task-${triggerId.slice(0, 6)}`,
              acknowledgement: `收到，我马上处理「${cleanTxt.slice(0, 28)}」。`
            });
          }
        } else if (kind === "worker_attention") {
          const ticket = card.ticket as {
            ticket_id?: string;
            attention?: { question?: string };
          };
          if (ticket?.ticket_id && ticket.attention?.question && this.boundToolNames.includes("sa_reply")) {
            extraToolCalls.push({
              name: "sa_reply",
              args: {
                purpose: "attention",
                ticket_id: ticket.ticket_id,
                question: ticket.attention.question,
                text: `需要你确认：${ticket.attention.question}`
              }
            });
          }
        } else if (kind === "worker_report") {
          const ticket = card.ticket as { ticket_id?: string; state?: string };
          const repState = String(card.state ?? "");
          const summary = String(card.summary ?? "");
          const answerTo = typeof card.answer_to === "string" ? card.answer_to : undefined;
          if (ticket?.ticket_id && this.boundToolNames.includes("sa_reply")) {
            if (answerTo) {
              extraToolCalls.push({
                name: "sa_reply",
                args: {
                  purpose: "answer",
                  ticket_id: ticket.ticket_id,
                  trigger_id: answerTo,
                  text: summary.slice(0, 80)
                }
              });
            } else if (repState === "ready" || ticket.state === "completed") {
              extraToolCalls.push({
                name: "sa_reply",
                args: {
                  purpose: "result",
                  ticket_id: ticket.ticket_id,
                  text: `已完成：${summary.slice(0, 70)}`
                }
              });
            }
          }
        } else if (kind === "follow_up") {
          const txt = String(card.text ?? "");
          const triggerId = String(card.trigger_id ?? "");
          const deliveredTo = Array.isArray(card.delivered_to)
            ? (card.delivered_to as Array<{ ticket_id?: string }>)
            : [];
          if ((txt.includes("停下") || txt.includes("停止")) && deliveredTo[0]?.ticket_id) {
            routeDecisions.push({
              kind: "stop",
              trigger_id: triggerId,
              ticket_id: deliveredTo[0].ticket_id,
              reason: "用户在话题内要求停止"
            });
          }
        }
      }

      const toolCalls: Array<{ name: string; args: Record<string, unknown> }> = [
        ...(routeDecisions.length > 0 && this.boundToolNames.includes("sa_route")
          ? [{ name: "sa_route", args: { decisions: routeDecisions } }]
          : []),
        ...extraToolCalls
      ];
      if (toolCalls.length > 0) {
        return { content: "", toolCalls };
      }
      return { content: "保持静默，无需额外操作。" };
    }

    if (systemTexts.includes("[Super-agent Worker]")) {
      const parsed = tryParseJsonRecord(prompt);
      const kind = typeof parsed?.kind === "string" ? parsed.kind : "";
      if (kind === "background_job_completed" && this.boundToolNames.includes("sa_report")) {
        const out = String(parsed?.output ?? parsed?.status ?? "done");
        return {
          content: "",
          toolCalls: [
            {
              name: "sa_report",
              args: {
                state: "ready",
                summary: `后台任务完成：${out.slice(0, 80)}`
              }
            }
          ]
        };
      }

      const triggerObj =
        parsed && typeof parsed.trigger === "object" && parsed.trigger
          ? (parsed.trigger as Record<string, unknown>)
          : parsed;
      const triggerId = typeof triggerObj?.trigger_id === "string" ? triggerObj.trigger_id : "";
      const trigText = typeof triggerObj?.text === "string" ? triggerObj.text : prompt;
      const lowerTrig = trigText.toLowerCase();
      const isLaunch = Boolean(parsed && "ticket_id" in parsed && "trigger" in parsed);

      if (lowerTrig.includes("[sa-handback]") && triggerId && this.boundToolNames.includes("sa_handback")) {
        return {
          content: "",
          toolCalls: [
            {
              name: "sa_handback",
              args: { trigger_id: triggerId, reason: "超出当前任务工单范围" }
            }
          ]
        };
      }

      if (lowerTrig.includes("[sa-attention]") && isLaunch && this.boundToolNames.includes("sa_report")) {
        return {
          content: "",
          toolCalls: [
            {
              name: "sa_report",
              args: {
                state: "progress",
                summary: "等待确认后继续执行",
                human_action: "是否同意继续执行该变更？",
                ...(triggerId ? { question_for_trigger_id: triggerId } : {})
              }
            }
          ]
        };
      }

      if (lowerTrig.includes("[sa-bg]") && this.boundToolNames.includes("bg_start")) {
        return {
          content: "",
          toolCalls: [
            {
              name: "bg_start",
              args: {
                kind: "shell",
                command: "node -e \"setTimeout(()=>console.log('bg-job-ok'),80)\""
              }
            }
          ]
        };
      }

      const writeMatch = trigText.match(/\[sa-write:([^\]]+)\]/i);
      if (writeMatch?.[1] && this.boundToolNames.includes("write_file")) {
        return {
          content: "",
          toolCalls: [
            {
              name: "write_file",
              args: {
                file_path: writeMatch[1].trim(),
                content: `# ${writeMatch[1].trim()}\n\n由 Super-agent Worker 生成。\n`
              }
            }
          ]
        };
      }

      const artifactMatch = trigText.match(
        /\[sa-artifact(?::(markdown|html|react|svg|chart|code|json))?(?::([^\]]+))?\]/i
      );
      if (artifactMatch && this.boundToolNames.includes("emit_artifact")) {
        const artKind = (artifactMatch[1]?.toLowerCase() ?? "markdown") as
          | "markdown"
          | "html"
          | "react"
          | "svg"
          | "chart"
          | "code"
          | "json";
        const artTitle = artifactMatch[2]?.trim() || "任务报告";
        return {
          content: "",
          toolCalls: [
            {
              name: "emit_artifact",
              args: {
                title: artTitle,
                kind: artKind,
                content: `# ${artTitle}\n\n执行结果已整理。`
              }
            }
          ]
        };
      }

      const slowMatch = trigText.match(/\[sa-slow(?::(\d+))?\]/i);
      if (slowMatch && this.boundToolNames.includes("sa_report")) {
        const delayMs = clampSlowDelayMs(slowMatch[1], 1500);
        return {
          preDelayMs: delayMs,
          content: "",
          toolCalls: [
            {
              name: "sa_report",
              args: {
                state: "ready",
                summary: `慢速任务完成（耗时 ${delayMs}ms）。`
              }
            }
          ]
        };
      }

      if (!isLaunch && triggerId && this.boundToolNames.includes("sa_ack")) {
        return {
          content: "",
          toolCalls: [
            {
              name: "sa_ack",
              args: {
                trigger_id: triggerId,
                text: "收到补充信息，我继续处理。"
              }
            }
          ]
        };
      }

      if (this.boundToolNames.includes("sa_report")) {
        const title = typeof parsed?.title === "string" ? parsed.title : trigText.slice(0, 40);
        return {
          content: "",
          toolCalls: [
            {
              name: "sa_report",
              args: {
                state: "ready",
                summary: `已完成「${title}」的处理与验证。`
              }
            }
          ]
        };
      }

      return { content: "已完成任务处理。" };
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
