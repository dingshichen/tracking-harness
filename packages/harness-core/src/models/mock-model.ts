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
import { extractTextContent } from "../utils/tokens.js";
import type { StructuredToolInterface } from "@langchain/core/tools";

export interface DeterministicMockChatModelOptions extends BaseChatModelParams {
  modelName?: string;
  scriptedResponses?: Array<{
    content: string;
    reasoning?: string;
    toolCalls?: Array<{ id?: string; name: string; args: Record<string, unknown> }>;
  }>;
}

/**
 * Deterministic mock ChatModel supporting LangChain tool binding, streaming chunks,
 * reasoning traces, and scripted or prompt-driven behaviors (clarifying cards, todos,
 * file edits, browser takeover) for zero-API-key testing and offline demos.
 */
export class DeterministicMockChatModel extends BaseChatModel {
  readonly modelName: string;
  private readonly scriptedResponses: NonNullable<
    DeterministicMockChatModelOptions["scriptedResponses"]
  >;
  private callIndex = 0;
  private boundToolNames: string[] = [];

  constructor(options: DeterministicMockChatModelOptions = {}) {
    super(options);
    this.modelName = options.modelName ?? "mock-echo-agent";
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
      scriptedResponses: this.scriptedResponses
    });
    clone.boundToolNames = names;
    clone.callIndex = this.callIndex;
    return clone;
  }

  async _generate(
    messages: BaseMessage[],
    _options: this["ParsedCallOptions"],
    runManager?: CallbackManagerForLLMRun
  ): Promise<ChatResult> {
    const next = this.resolveNextResponse(messages);
    const toolCalls = (next.toolCalls ?? []).map((tc, idx) => ({
      id: tc.id ?? `mock_tc_${idx}_${Math.random().toString(36).slice(2, 7)}`,
      name: tc.name,
      args: tc.args,
      type: "tool_call" as const
    }));

    const aiMessage = new AIMessage({
      content: next.content,
      additional_kwargs: next.reasoning ? { reasoning_content: next.reasoning } : {},
      tool_calls: toolCalls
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
          promptTokens: 120,
          completionTokens: Math.max(8, Math.ceil(next.content.length / 4)),
          totalTokens: 128 + Math.ceil(next.content.length / 4)
        }
      }
    };
  }

  override async *_streamResponseChunks(
    messages: BaseMessage[],
    _options: this["ParsedCallOptions"],
    runManager?: CallbackManagerForLLMRun
  ): AsyncGenerator<ChatGenerationChunk> {
    const next = this.resolveNextResponse(messages);
    const toolCalls = (next.toolCalls ?? []).map((tc, idx) => ({
      id: tc.id ?? `mock_tc_${idx}_${Math.random().toString(36).slice(2, 7)}`,
      name: tc.name,
      args: tc.args,
      type: "tool_call" as const
    }));

    if (next.reasoning) {
      yield new ChatGenerationChunk({
        text: "",
        message: new AIMessageChunk({
          content: "",
          additional_kwargs: { reasoning_content: next.reasoning }
        })
      });
    }

    const words = next.content ? next.content.split(/(\s+)/) : [""];
    for (let i = 0; i < words.length; i++) {
      const piece = words[i] ?? "";
      const isLast = i === words.length - 1;
      const chunk = new AIMessageChunk({
        content: piece,
        tool_calls: isLast ? toolCalls : []
      });
      if (runManager && piece) {
        await runManager.handleLLMNewToken(piece);
      }
      yield new ChatGenerationChunk({
        text: piece,
        message: chunk
      });
    }
  }

  private resolveNextResponse(messages: BaseMessage[]): {
    content: string;
    reasoning?: string;
    toolCalls?: Array<{ id?: string; name: string; args: Record<string, unknown> }>;
  } {
    if (this.scriptedResponses.length > 0) {
      const scripted = this.scriptedResponses[this.callIndex % this.scriptedResponses.length]!;
      this.callIndex += 1;
      return scripted;
    }

    const lastMsg = messages[messages.length - 1];
    // If the previous message is already a tool result, summarize completion cleanly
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

    if (lower.includes("[takeover]") && this.boundToolNames.includes("browser_request_takeover")) {
      return {
        reasoning: "Encountered interactive login/CAPTCHA gate; escalating to Human Takeover.",
        content: "",
        toolCalls: [
          {
            name: "browser_request_takeover",
            args: {
              reason: "captcha",
              url: "https://example.com/login",
              message: "Please solve the verification challenge in the remote browser viewport."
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
