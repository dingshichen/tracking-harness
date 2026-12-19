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

/** 测试用假模型的脚本回复；不给脚本时按输入稳定生成可重复结果。 */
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

  /** 记住当前可用工具名，后续脚本或默认回复可以按这些名字发起调用。 */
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

  /** 生成一条确定性回复；调用被取消时立刻以中止错误结束。 */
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

  /** 取出下一条脚本回复，并按配置决定要不要带上推理文本。 */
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

  /** 有脚本时按顺序循环使用；没有脚本时根据用户输入生成稳定的占位回复。 */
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
      const fullToolOutput = extractTextContent(targetToolMsg.content);
      let toolOutput = fullToolOutput.slice(0, 280);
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
        if (toolName === "sa_read") {
          const lastCandidate = [...messages]
            .reverse()
            .filter((m) => m.getType() === "human")
            .map((m) => tryParseJsonRecord(extractTextContent(m.content)))
            .find((rec) => rec?.kind === "candidate" && typeof rec.trigger_id === "string");
          const candidateText = String(lastCandidate?.text ?? "");
          const candidateTriggerId =
            typeof lastCandidate?.trigger_id === "string" ? lastCandidate.trigger_id : "";
          const parsedRead = tryParseJsonRecord(fullToolOutput || toolOutput);
          const readResource = typeof parsedRead?.resource === "string" ? parsedRead.resource : "";
          const items = Array.isArray(parsedRead?.items)
            ? (parsedRead.items as Array<Record<string, unknown>>)
            : [];

          if (readResource === "routines") {
            const targetRoutineId =
              typeof items[0]?.routine_id === "string" ? items[0].routine_id : "";
            const routerCalls: Array<{ name: string; args: Record<string, unknown> }> = [];
            if (targetRoutineId && this.boundToolNames.includes("sa_routine_cancel")) {
              routerCalls.push({
                name: "sa_routine_cancel",
                args: { routine_id: targetRoutineId }
              });
            }
            if (candidateTriggerId && this.boundToolNames.includes("sa_route")) {
              routerCalls.push({
                name: "sa_route",
                args: {
                  decisions: [
                    {
                      kind: "answer",
                      trigger_id: candidateTriggerId,
                      text: targetRoutineId
                        ? candidateText.includes("取消")
                          ? "好的，已取消该定期检查任务。"
                          : "好的，已处理该例行任务。"
                        : "当前没有找到可取消的例行检查任务。"
                    }
                  ]
                }
              });
            }
            if (routerCalls.length > 0) {
              return { content: "", toolCalls: routerCalls };
            }
          }

          if (readResource === "tickets" && candidateTriggerId && this.boundToolNames.includes("sa_route")) {
            const activeTicket = items.find(
              (it) =>
                !it.ended &&
                (it.state === "working" || it.state === "working/queued" || it.state === "idle") &&
                typeof it.ticket_id === "string"
            );
            if (activeTicket) {
              return {
                content: "",
                toolCalls: [
                  {
                    name: "sa_route",
                    args: {
                      decisions: [
                        {
                          kind: "stop",
                          trigger_id: candidateTriggerId,
                          ticket_id: String(activeTicket.ticket_id),
                          reason: "用户口头要求停止"
                        }
                      ]
                    }
                  }
                ]
              };
            }
            return {
              content: "",
              toolCalls: [
                {
                  name: "sa_route",
                  args: {
                    decisions: [
                      {
                        kind: "answer",
                        trigger_id: candidateTriggerId,
                        text: "当前没有进行中的任务。"
                      }
                    ]
                  }
                }
              ]
            };
          }
        }
        return { content: "已完成路由与对外交付。" };
      }
      if (sysForTool.includes("[Super-agent Worker]")) {
        if (toolName === "sa_report" || toolName === "sa_handback") {
          return { content: "已向 Router 汇报。" };
        }
        if (toolName === "bg_start") {
          return { content: "后台任务已启动，等待完成后继续。" };
        }
        const workerUserTrig = [...messages]
          .reverse()
          .find((m) => m.getType() === "human");
        const workerTrigRaw = workerUserTrig ? extractTextContent(workerUserTrig.content) : "";
        const lowerWorkerTrig = workerTrigRaw.toLowerCase();
        if (
          (lowerWorkerTrig.includes("[sa-deliver-multi-388]") ||
            lowerWorkerTrig.includes("[bot-deliver-multi-388]")) &&
          this.boundToolNames.includes("write_file") &&
          this.boundToolNames.includes("emit_artifact")
        ) {
          const turnToolCount = messages
            .slice(Math.max(0, lastOriginalHumanIdx + 1))
            .filter((m) => m.getType() === "tool").length;
          if (turnToolCount === 2) {
            return {
              content: "",
              toolCalls: [
                {
                  name: "write_file",
                  args: {
                    file_path: "/tmp-v1.md",
                    content: "# 交付报告初版\n\n第一版正式交付内容。",
                    delivery_role: "final",
                    deliverable_id: "bot_deliv_report"
                  }
                },
                {
                  name: "emit_artifact",
                  args: {
                    title: "方案看板 v1",
                    kind: "html",
                    content: "<h1>方案看板 v1</h1>",
                    delivery_role: "final",
                    deliverable_id: "bot_deliv_board"
                  }
                }
              ]
            };
          }
          if (turnToolCount === 4) {
            return {
              content: "",
              toolCalls: [
                {
                  name: "write_file",
                  args: {
                    file_path: "/q4-final-report.md",
                    content: "# 第四季度终稿\n\n已修订并确认。",
                    delivery_role: "final",
                    deliverable_id: "bot_deliv_report"
                  }
                },
                {
                  name: "emit_artifact",
                  args: {
                    title: "第四季度总览看板",
                    kind: "html",
                    content: "<h1>第四季度总览看板终稿</h1>",
                    delivery_role: "final",
                    deliverable_id: "bot_deliv_board"
                  }
                }
              ]
            };
          }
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
          const cleanReadOutput =
            toolName === "read_file"
              ? fullToolOutput
                  .replace(/^@@[^\n]*@@\n?/, "")
                  .replace(/^\d+\t/gm, "")
                  .trim()
                  .slice(0, 120)
              : "";
          const workerSummary =
            toolName === "read_file"
              ? `读取附件：${cleanReadOutput}`
              : summarizeMockWorkerToolResult(toolName, toolOutput, fullToolOutput);
          return {
            content: "",
            toolCalls: [
              {
                name: "sa_report",
                args: {
                  state: "ready",
                  summary: workerSummary
                }
              }
            ]
          };
        }
        return { content: summarizeMockWorkerToolResult(toolName, toolOutput, fullToolOutput) };
      }
      const steerNote =
        turnSteerDirectives.length > 0
          ? ` (incorporating your live steering update: ${turnSteerDirectives.join("; ")})`
          : "";
      const workbenchHumanText =
        lastOriginalHumanIdx >= 0 ? extractTextContent(messages[lastOriginalHumanIdx]!.content) : "";
      if (
        workbenchHumanText.toLowerCase().includes("[demo-deliverables-388]") &&
        this.boundToolNames.includes("write_file") &&
        this.boundToolNames.includes("emit_artifact")
      ) {
        const turnToolCount = messages
          .slice(Math.max(0, lastOriginalHumanIdx + 1))
          .filter((m) => m.getType() === "tool").length;
        if (turnToolCount === 2) {
          return {
            reasoning: "Publishing initial deliverable revision.",
            content: "",
            toolCalls: [
              {
                name: "write_file",
                args: {
                  file_path: "/tmp-v1.md",
                  content: "# 季度总结 v1\n\n待定稿。",
                  delivery_role: "final",
                  deliverable_id: "deliv_388_report"
                }
              },
              {
                name: "emit_artifact",
                args: {
                  title: "项目看板 v1",
                  kind: "html",
                  content: "<h1>项目看板 v1</h1>",
                  delivery_role: "final",
                  deliverable_id: "deliv_388_board"
                }
              }
            ]
          };
        }
        if (turnToolCount === 4) {
          return {
            reasoning: "Updating deliverables in-place to final versions.",
            content: "",
            toolCalls: [
              {
                name: "write_file",
                args: {
                  file_path: "/q4-summary.md",
                  content: "# 第四季度总结终稿\n\n最终结论。",
                  delivery_role: "final",
                  deliverable_id: "deliv_388_report"
                }
              },
              {
                name: "emit_artifact",
                args: {
                  title: "项目总览看板",
                  kind: "html",
                  content: "<h1>项目总览看板终稿</h1>",
                  delivery_role: "final",
                  deliverable_id: "deliv_388_board"
                }
              }
            ]
          };
        }
        return {
          reasoning: "All final deliverables published.",
          content: "已完成整理并生成终稿。"
        };
      }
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
                    { id: "json", label: "Structured JSON" },
                    { id: "md", label: "Markdown Report", recommended: true }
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
              message: "需要在远程桌面中手动操作，请在完成后交还继续。"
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
              message: "当前页面需要登录账号，请完成登录后交还继续。"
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
              message: "当前账号需要二次验证，请完成验证后交还继续。"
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
              message: "当前页面触发验证码拦截，请完成验证后交还继续。"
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

    if (lower.includes("[demo-deliverables-388]") && this.boundToolNames.includes("write_file") && this.boundToolNames.includes("emit_artifact")) {
      return {
        reasoning: "Creating intermediate scratch files first before finalizing deliverables.",
        content: "",
        toolCalls: [
          {
            name: "write_file",
            args: {
              file_path: "/final-lookalike.md",
              content: "# 中间草稿\n\n内部暂存，不应成卡片。",
              delivery_role: "intermediate"
            }
          },
          {
            name: "emit_artifact",
            args: {
              title: "过程草稿",
              kind: "markdown",
              content: "内部草稿内容",
              delivery_role: "intermediate",
              deliverable_id: "deliv_388_scratch"
            }
          }
        ]
      };
    }

    if (lower.includes("[write-final:") && this.boundToolNames.includes("write_file")) {
      const match = prompt.match(/\[write-final:(?:([^:\]]+):)?([^\]]+)\]/i);
      const deliverableId = match?.[1]?.trim();
      const filePath = match?.[2]?.trim() || "/final-deliverable.md";
      return {
        reasoning: `Writing final deliverable file at ${filePath}.`,
        content: "",
        toolCalls: [
          {
            name: "write_file",
            args: {
              file_path: filePath,
              content: `# Final Deliverable\n\nPrompt: ${prompt}\n`,
              delivery_role: "final",
              ...(deliverableId ? { deliverable_id: deliverableId } : {})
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

      const memHeader = "[Bot 长期记忆]\n";
      const memStartIdx = systemTexts.indexOf(memHeader);
      let botMemoryBlock = "";
      if (memStartIdx >= 0) {
        const tail = systemTexts.slice(memStartIdx + memHeader.length);
        const nextHeader = tail.search(/\n\n\[/);
        botMemoryBlock = (nextHeader >= 0 ? tail.slice(0, nextHeader) : tail).trim();
      }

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
          const wantsStop = /(?:停下|停一下|先停|停止)/.test(txt);
          const stopMatch = txt.match(/\[sa-stop:([^\]]+)\]/i);
          if (stopMatch?.[1] || (wantsStop && related[0]?.ticket_id)) {
            routeDecisions.push({
              kind: "stop",
              trigger_id: triggerId,
              ticket_id: stopMatch?.[1]?.trim() || related[0]!.ticket_id!,
              reason: "用户要求停止"
            });
            continue;
          }
          if (wantsStop && this.boundToolNames.includes("sa_read")) {
            extraToolCalls.push({
              name: "sa_read",
              args: { resource: "tickets" }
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
          if (
            card.source === "routine" &&
            txt.includes("无异常") &&
            (txt.includes("保持安静") || txt.includes("静默") || lowerTxt.includes("[sa-quiet]"))
          ) {
            routeDecisions.push({
              kind: "ignore",
              trigger_id: triggerId,
              reason: "巡检无异常，保持静默"
            });
            continue;
          }
          if (
            txt.includes("取消") &&
            (txt.includes("检查") || txt.includes("例行")) &&
            this.boundToolNames.includes("sa_read")
          ) {
            extraToolCalls.push({
              name: "sa_read",
              args: { resource: "routines" }
            });
            continue;
          }
          const delayMatch = txt.match(/(\d+)\s*分钟后/);
          if (
            card.source !== "routine" &&
            (lowerTxt.includes("[sa-routine]") || txt.includes("每天") || Boolean(delayMatch)) &&
            this.boundToolNames.includes("sa_routine_schedule")
          ) {
            const isDaily = txt.includes("每天");
            const delayMinutes = delayMatch ? Math.max(1, Number(delayMatch[1])) : 30;
            extraToolCalls.push({
              name: "sa_routine_schedule",
              args: {
                trigger_id: triggerId,
                name: txt.includes("发布状态")
                  ? "每日发布状态检查"
                  : txt.includes("生产指标")
                    ? "每日生产指标检查"
                    : txt.includes("服务状态")
                      ? "服务状态巡检"
                      : "稍后跟进提醒",
                prompt: cleanTxt,
                ...(isDaily ? { schedule_cron: "0 9 * * *" } : { delay_minutes: delayMinutes })
              }
            });
            routeDecisions.push({
              kind: "answer",
              trigger_id: triggerId,
              text: isDaily
                ? "好的，已记下每天定时检查任务，如有异常我会第一时间告知你。"
                : `好的，已记下 ${delayMinutes} 分钟后跟进处理。`
            });
            continue;
          }
          if (
            (cleanTxt.startsWith("记住") || txt.includes("记住以后") || lowerTxt.includes("[sa-memory]")) &&
            this.boundToolNames.includes("sa_memory_update")
          ) {
            const fact =
              cleanTxt
                .replace(/^(请)?记住(以后)?[：:，,\s]*/, "")
                .replace(/[。！!]+$/, "")
                .trim() || cleanTxt;
            const updatedMem = botMemoryBlock ? `${botMemoryBlock}\n- ${fact}` : `- ${fact}`;
            extraToolCalls.push({
              name: "sa_memory_update",
              args: { content: updatedMem }
            });
            routeDecisions.push({
              kind: "answer",
              trigger_id: triggerId,
              text: `好的，已记住约定「${fact.slice(0, 60)}」，后续会严格按此处理。`
            });
            continue;
          }
          if (txt.includes("按之前约定") || txt.includes("之前的约定")) {
            const applied = botMemoryBlock
              ? `已按之前记下的约定整理：\n${botMemoryBlock}`
              : "已按之前记下的约定完成整理。";
            routeDecisions.push({
              kind: "answer",
              trigger_id: triggerId,
              text: applied
            });
            continue;
          }
          const wantsWorker =
            card.source === "routine" ||
            lowerTxt.includes("[sa-task]") ||
            lowerTxt.includes("[sa-fail]") ||
            lowerTxt.includes("[sa-attention]") ||
            lowerTxt.includes("[sa-bg]") ||
            lowerTxt.includes("[sa-slow") ||
            lowerTxt.includes("[bot-slow-task") ||
            lowerTxt.includes("[sa-handback]") ||
            lowerTxt.includes("[sa-write:") ||
            lowerTxt.includes("[bot-write:") ||
            lowerTxt.includes("[sa-write-draft:") ||
            lowerTxt.includes("[bot-write-draft:") ||
            lowerTxt.includes("[sa-deliver-multi-388]") ||
            lowerTxt.includes("[bot-deliver-multi-388]") ||
            lowerTxt.includes("[sa-read-attachment]") ||
            lowerTxt.includes("[sa-artifact") ||
            lowerTxt.includes("[bot-artifact") ||
            txt.includes("帮我") ||
            txt.includes("执行") ||
            txt.includes("排查") ||
            txt.includes("修复") ||
            txt.includes("检查") ||
            txt.includes("写入") ||
            txt.includes("整理") ||
            txt.includes("审核");
          const addressed = typeof card.addressed === "string" ? card.addressed : undefined;
          const hasExplicitAnswerIntent =
            lowerTxt.includes("[sa-answer]") || /[?？]/.test(txt);
          if (addressed === "open" && !wantsWorker && !hasExplicitAnswerIntent) {
            routeDecisions.push({
              kind: "ignore",
              trigger_id: triggerId,
              reason: "群内普通闲聊，无需介入"
            });
            continue;
          }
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
              const trimmedSummary = summary.trim();
              const replyText = /^(?:已(?:完成|生成|写入|更新|处理|采纳|提交|交付|发送|创建|删除|修改))/.test(
                trimmedSummary
              )
                ? trimmedSummary
                : `已完成：${trimmedSummary.slice(0, 70)}`;
              extraToolCalls.push({
                name: "sa_reply",
                args: {
                  purpose: "result",
                  ticket_id: ticket.ticket_id,
                  text: replyText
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
          if (/(?:停下|停一下|先停|停止)/.test(txt) && deliveredTo[0]?.ticket_id) {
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
      const isRetryLaunch = Boolean(
        parsed && "ticket_id" in parsed && typeof parsed.assignment === "number" && parsed.assignment > 1
      );

      if (isRetryLaunch && this.boundToolNames.includes("sa_report")) {
        return {
          content: "",
          toolCalls: [
            {
              name: "sa_report",
              args: {
                state: "ready",
                summary: "重试后已完成任务处理与验证。"
              }
            }
          ]
        };
      }

      if (
        trigText.includes("无异常") &&
        (trigText.includes("保持安静") || trigText.includes("静默") || lowerTrig.includes("[sa-quiet]")) &&
        this.boundToolNames.includes("sa_report")
      ) {
        return {
          content: "",
          toolCalls: [
            {
              name: "sa_report",
              args: {
                state: "dropped",
                summary: "巡检无异常，保持静默不打扰。"
              }
            }
          ]
        };
      }

      if (lowerTrig.includes("[sa-fail]") && isLaunch && this.boundToolNames.includes("sa_report")) {
        return {
          content: "",
          toolCalls: [
            {
              name: "sa_report",
              args: {
                state: "failed",
                summary: "模拟执行失败，请重试。"
              }
            }
          ]
        };
      }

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

      const slowMatch = trigText.match(/\[(?:sa-slow|bot-slow-task)(?::(\d+))?\]/i);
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

      if (
        (lowerTrig.includes("[sa-deliver-multi-388]") ||
          lowerTrig.includes("[bot-deliver-multi-388]")) &&
        this.boundToolNames.includes("write_file") &&
        this.boundToolNames.includes("emit_artifact")
      ) {
        return {
          content: "",
          toolCalls: [
            {
              name: "write_file",
              args: {
                file_path: "/final-note.md",
                content: "# 中间草稿\n\n过程记录，不应成卡片。",
                delivery_role: "intermediate"
              }
            },
            {
              name: "emit_artifact",
              args: {
                title: "过程草稿",
                kind: "markdown",
                content: "过程产物草稿",
                delivery_role: "intermediate",
                deliverable_id: "bot_deliv_scratch"
              }
            }
          ]
        };
      }

      const draftWriteMatch = trigText.match(/\[(?:sa|bot)-write-draft:([^\]]+)\]/i);
      if (draftWriteMatch?.[1] && this.boundToolNames.includes("write_file")) {
        return {
          content: "",
          toolCalls: [
            {
              name: "write_file",
              args: {
                file_path: draftWriteMatch[1].trim(),
                content: `# ${draftWriteMatch[1].trim()}\n\n中间过程草稿。\n`,
                delivery_role: "intermediate"
              }
            }
          ]
        };
      }

      const writeMatch = trigText.match(/\[(?:sa|bot)-write:([^\]]+)\]/i);
      if (writeMatch?.[1] && this.boundToolNames.includes("write_file")) {
        return {
          content: "",
          toolCalls: [
            {
              name: "write_file",
              args: {
                file_path: writeMatch[1].trim(),
                content: `# ${writeMatch[1].trim()}\n\n由 Super-agent Worker 生成。\n`,
                delivery_role: "final"
              }
            }
          ]
        };
      }

      if (lowerTrig.includes("[sa-read-attachment]") && this.boundToolNames.includes("read_file")) {
        const rawAttachments = Array.isArray(triggerObj?.attachments)
          ? (triggerObj.attachments as Array<{ path?: unknown }>)
          : [];
        const firstPath = rawAttachments.find(
          (item) => typeof item?.path === "string" && item.path.trim().length > 0
        )?.path;
        if (typeof firstPath === "string") {
          return {
            content: "",
            toolCalls: [
              {
                name: "read_file",
                args: {
                  file_path: firstPath.trim()
                }
              }
            ]
          };
        }
      }

      const artifactMatch = trigText.match(
        /\[(?:sa|bot)-artifact(?::(markdown|html|react|svg|chart|code|json))?(?::([^\]]+))?\]/i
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

    if (lower.includes("[reasoning-markdown]")) {
      return {
        reasoning:
          "**检查协议层定义**\n确认 `reasoning.delta` 与分段归约逻辑。**定位渲染入口****核对抽屉样式**\n展开抽屉后以可读分段与加粗展示，保留 `browser_*` 与 `packages/**/*.ts` 等技术词。",
        content: "已完成思考内容 Markdown 渲染核对。"
      };
    }

    if (prompt.includes("<background-task-notification>")) {
      const m = prompt.match(/"task_id"\s*:\s*"([^"]+)"/);
      const statusM = prompt.match(/"status"\s*:\s*"([^"]+)"/);
      const labelM = prompt.match(/"label"\s*:\s*"([^"]+)"/);
      const taskId = m?.[1] ?? "unknown";
      const status = statusM?.[1] ?? "completed";
      const label = labelM?.[1] ?? "后台任务";
      return {
        reasoning: `Received background task notification for ${taskId} (${status}).`,
        content: `后台任务「${label}」（${taskId}）已更新为 ${status}，结果已汇总。`
      };
    }

    const bgShellMatch = prompt.match(/\[bg-shell(?::([^\]]+))?\]/i);
    if (bgShellMatch && this.boundToolNames.includes("execute")) {
      const cmd =
        bgShellMatch[1]?.trim() ||
        `node -e "console.log('bg-step-1'); setTimeout(() => { console.log('bg-step-2'); }, 150);"`;
      return {
        reasoning: "Starting requested shell command in background.",
        content: "",
        toolCalls: [
          {
            name: "execute",
            args: {
              command: cmd,
              run_in_background: true,
              label: "后台测试命令"
            }
          }
        ]
      };
    }

    const bgWaitMatch = prompt.match(/\[bg-wait(?::(\d+))?(?::([^\]]+))?\]/i);
    if (bgWaitMatch && this.boundToolNames.includes("execute")) {
      const waitMs = bgWaitMatch[1] ? Number(bgWaitMatch[1]) : 300;
      const cmd =
        bgWaitMatch[2]?.trim() ||
        `node -e "console.log('wait-start'); setTimeout(() => { console.log('wait-done'); }, 700);"`;
      return {
        reasoning: "Running command with wait_ms auto-background promotion.",
        content: "",
        toolCalls: [
          {
            name: "execute",
            args: {
              command: cmd,
              wait_ms: waitMs,
              label: "混合等待命令"
            }
          }
        ]
      };
    }

    const bgSubagentMatch = prompt.match(/\[bg-subagent(?::(explore|code-reviewer|general-purpose))?(?::([^\]]+))?\]/i);
    if (bgSubagentMatch && this.boundToolNames.includes("bg_subagent")) {
      const subagentType = bgSubagentMatch[1] || "explore";
      const desc = bgSubagentMatch[2]?.trim() || "后台调研任务";
      return {
        reasoning: "Launching background subagent task.",
        content: "",
        toolCalls: [
          {
            name: "bg_subagent",
            args: {
              description: desc,
              prompt: `请执行后台调研：${desc}`,
              subagent_type: subagentType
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

/**
 * 将 Mock Worker 工具执行输出归纳为面向用户的中文一句话摘要，避免向云端 Bot 对话暴露内部工具名或截断 JSON。
 *
 * @author ding.shichen
 */
function summarizeMockWorkerToolResult(
  toolName: string,
  toolOutput: string,
  fullToolOutput: string
): string {
  const normalizedTool = toolName.trim().toLowerCase();
  const source = (fullToolOutput || toolOutput || "").trim();

  if (normalizedTool === "emit_artifact") {
    let title = "";
    try {
      const parsed = JSON.parse(source) as { title?: unknown };
      if (typeof parsed?.title === "string") {
        title = parsed.title.trim();
      }
    } catch {
      const m = source.match(/"title"\s*:\s*"([^"]+)"/);
      if (m?.[1]) title = m[1].trim();
    }
    return title ? `已生成「${title}」` : "已生成产物";
  }

  if (
    normalizedTool === "write_file" ||
    normalizedTool === "edit_file" ||
    normalizedTool === "deliver_file"
  ) {
    const pathMatch =
      source.match(/['"`]([^'"`\n]+)['"`]/) ??
      source.match(/(?:\/[^\s，。；,;]+)+/);
    const rawPath = pathMatch?.[1] ?? pathMatch?.[0] ?? "";
    const cleanPath = rawPath
      .replace(/\\/g, "/")
      .replace(/^\/work\/task-[^/]+(?:\/|$)/i, "/")
      .replace(/^\/+/, "")
      .trim();
    const fileName = cleanPath.split("/").filter(Boolean).pop() ?? "";
    return fileName ? `已写入 ${fileName}` : "已更新文件";
  }

  if (!source || source.startsWith("{") || source.startsWith("[")) {
    return "已处理完成";
  }
  return source.slice(0, 120);
}

/** 继续导出工具类型，避免测试和调用方再从 LangChain 深层路径引入。 */
export type { StructuredToolInterface };
export { createId };
