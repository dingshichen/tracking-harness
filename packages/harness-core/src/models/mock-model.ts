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

export interface DeterministicMockChatModelOptions extends BaseChatModelParams {
  modelName?: string;
  disableReasoning?: boolean;
  scriptedResponses?: Array<{
    content: string;
    reasoning?: string;
    toolCalls?: Array<{ id?: string; name: string; args: Record<string, unknown> }>;
  }>;
}

function extractSlowDelayMs(messages: BaseMessage[]): number {
  const lastMsg = messages[messages.length - 1];
  if (lastMsg instanceof ToolMessage || lastMsg?.getType() === "tool") {
    return 0;
  }
  const lastUserText = [...messages].reverse().find((m) => m.getType() === "human");
  const prompt = lastUserText ? extractTextContent(lastUserText.content) : "";
  const match = prompt.match(/\[slow:(\d{2,5})\]/i);
  if (!match) return 0;
  const parsed = Number.parseInt(match[1] ?? "0", 10);
  if (!Number.isFinite(parsed) || parsed <= 0) return 0;
  return Math.min(15_000, Math.max(100, parsed));
}

async function waitWithAbortSignal(delayMs: number, signal?: AbortSignal): Promise<void> {
  if (delayMs <= 0) return;
  if (signal?.aborted) {
    throw new Error("Mock model generation aborted");
  }
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      resolve();
    }, delayMs);
    const onAbort = () => {
      clearTimeout(timer);
      cleanup();
      reject(new Error("Mock model generation aborted"));
    };
    const cleanup = () => {
      signal?.removeEventListener("abort", onAbort);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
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
    const slowMs = extractSlowDelayMs(messages);
    if (slowMs > 0) {
      await waitWithAbortSignal(slowMs, options?.signal);
    }
    const next = this.resolveNextResponse(messages);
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
    const slowMs = extractSlowDelayMs(messages);
    const next = this.resolveNextResponse(messages);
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

    if (slowMs > 0) {
      await waitWithAbortSignal(slowMs, options?.signal);
    }

    const words = next.content ? next.content.split(/(\s+)/) : [""];
    for (let i = 0; i < words.length; i++) {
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
    }
  }

  private resolveNextResponse(messages: BaseMessage[]): {
    content: string;
    reasoning?: string;
    toolCalls?: Array<{ id?: string; name: string; args: Record<string, unknown> }>;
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
  } {
    if (this.scriptedResponses.length > 0) {
      const scripted =
        this.scriptedResponses[this.callCounter.value % this.scriptedResponses.length]!;
      this.callCounter.value += 1;
      return scripted;
    }

    const lastMsg = messages[messages.length - 1];
    // 如果上一条消息已经是工具结果，则简洁地总结完成状态
    if (lastMsg instanceof ToolMessage || lastMsg?.getType() === "tool") {
      const toolOutput = extractTextContent(lastMsg.content).slice(0, 280);
      return {
        reasoning: "Tool execution completed; synthesizing concise summary for the user.",
        content: `Completed step using tool \`${lastMsg.name ?? "tool"}\`.\n\nResult summary:\n\`\`\`\n${toolOutput}\n\`\`\``
      };
    }

    const lastUserText = [...messages]
      .reverse()
      .find((m) => m.getType() === "human");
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
