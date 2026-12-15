import { describe, expect, it } from "vitest";
import { BaseChatModel } from "@langchain/core/language_models/chat_models";
import { AIMessage, AIMessageChunk, type BaseMessage } from "@langchain/core/messages";
import { ChatGenerationChunk, type ChatResult } from "@langchain/core/outputs";
import type { CallbackManagerForLLMRun } from "@langchain/core/callbacks/manager";
import { extractTextContent, HarnessEngine } from "../index.js";
import { createInMemoryDriver, enableMockProviderAndModel } from "./helpers/harness-core-helpers.js";

async function waitForSessionIdle(engine: HarnessEngine, sessionId: string, timeoutMs = 8_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const detail = await engine.getSessionDetail(sessionId);
    if (
      detail.session.status === "idle" ||
      detail.session.status === "error" ||
      detail.session.status === "paused"
    ) {
      return detail;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`Timed out waiting for session ${sessionId} to settle`);
}

class StreamingSubagentMockModel extends BaseChatModel {
  _llmType(): string {
    return "streaming-subagent-mock";
  }

  bindTools(_tools: unknown[]): this {
    return this;
  }

  private buildNextMessage(messages: BaseMessage[]): AIMessage {
    const sysText = messages
      .filter((m) => m.getType() === "system")
      .map((m) => extractTextContent(m.content))
      .join("\n");
    const isExplore = sysText.includes("strictly read-only codebase exploration subagent");
    const toolMsgs = messages.filter((m) => m.getType() === "tool");

    if (isExplore) {
      const humanText = messages
        .filter((m) => m.getType() === "human")
        .map((m) => extractTextContent(m.content))
        .join("\n");
      const isAlpha = humanText.includes("ALPHA");
      if (toolMsgs.length === 0) {
        return new AIMessage({
          id: isAlpha ? "sub_alpha_step1" : "sub_beta_step1",
          content: isAlpha
            ? "<think>先列出目录定位前端文件</think>准备列出目录。"
            : "<think>先读取 README 了解结构</think>准备读取文档。",
          tool_calls: [
            isAlpha
              ? { id: "sub_tc_ls_alpha", name: "ls", args: { path: "/" } }
              : { id: "sub_tc_read_beta", name: "read_file", args: { file_path: "/README.md" } }
          ]
        });
      }
      return new AIMessage({
        id: isAlpha ? "sub_alpha_step2" : "sub_beta_step2",
        content: isAlpha
          ? "<think>汇总前端探索发现</think>ALPHA 探索结论：找到 /README.md。"
          : "<think>汇总文档读取结论</think>BETA 探索结论：README 已读取完成。"
      });
    }

    if (toolMsgs.length === 0) {
      return new AIMessage({
        id: "root_step1",
        content: "<think>主代理并行派发两个只读探索子代理</think>",
        tool_calls: [
          {
            id: "task_call_alpha",
            name: "task",
            args: {
              subagent_type: "explore",
              description: "探索 ALPHA 目录",
              prompt: "ALPHA 请列出工作区根目录文件"
            }
          },
          {
            id: "task_call_beta",
            name: "task",
            args: {
              subagent_type: "explore",
              description: "读取 BETA 说明",
              prompt: "BETA 请读取 /README.md"
            }
          }
        ]
      });
    }

    return new AIMessage({
      id: "root_step2",
      content: "主代理已收到两个子代理的汇总结论。"
    });
  }

  async _generate(messages: BaseMessage[]): Promise<ChatResult> {
    const msg = this.buildNextMessage(messages);
    return { generations: [{ text: extractTextContent(msg.content), message: msg }] };
  }

  async *_streamResponseChunks(
    messages: BaseMessage[],
    _options: this["ParsedCallOptions"],
    runManager?: CallbackManagerForLLMRun
  ): AsyncGenerator<ChatGenerationChunk> {
    const msg = this.buildNextMessage(messages);
    const fullText = typeof msg.content === "string" ? msg.content : "";
    const toolCalls = Array.isArray(msg.tool_calls) ? msg.tool_calls : [];

    // 拆分成两片流式输出，验证 ThinkTagStreamParser 在并行子图间互不串流
    if (fullText.length > 0) {
      const splitAt = Math.max(1, Math.floor(fullText.length / 2));
      const parts = [fullText.slice(0, splitAt), fullText.slice(splitAt)].filter(Boolean);
      for (const part of parts) {
        const chunk = new AIMessageChunk({ id: msg.id, content: part });
        yield new ChatGenerationChunk({ text: part, message: chunk });
      }
    }

    if (toolCalls.length > 0) {
      const tcChunk = new AIMessageChunk({
        id: msg.id,
        content: "",
        tool_call_chunks: toolCalls.map((tc, index) => ({
          id: tc.id,
          name: tc.name,
          args: JSON.stringify(tc.args ?? {}),
          index
        }))
      });
      yield new ChatGenerationChunk({ text: "", message: tcChunk });
    }
  }
}

describe("HarnessEngine subagent.delta streaming & isolation", () => {
  it("emits subagent.delta reasoning & text attributed by parentToolCallId without polluting root message", async () => {
    const driver = createInMemoryDriver();
    const engine = new HarnessEngine({
      driver,
      modelFactoryOptions: {
        mockModelFactory: () => new StreamingSubagentMockModel({})
      }
    });
    await enableMockProviderAndModel(engine);

    const session = await engine.createSession({ title: "Subagent Stream Test" });
    await engine.sendMessage({ sessionId: session.id, content: "并行探索仓库" });
    const detail = await waitForSessionIdle(engine, session.id);

    expect(detail.session.status).toBe("idle");

    const subagentDeltas = detail.events
      .map((env) => env.event)
      .filter((ev): ev is Extract<typeof ev, { type: "subagent.delta" }> => ev.type === "subagent.delta");

    const alphaReasoning = subagentDeltas
      .filter((e) => e.parentToolCallId === "task_call_alpha" && e.channel === "reasoning")
      .map((e) => e.delta)
      .join("");
    const alphaText = subagentDeltas
      .filter((e) => e.parentToolCallId === "task_call_alpha" && e.channel === "text")
      .map((e) => e.delta)
      .join("");
    const betaReasoning = subagentDeltas
      .filter((e) => e.parentToolCallId === "task_call_beta" && e.channel === "reasoning")
      .map((e) => e.delta)
      .join("");
    const betaText = subagentDeltas
      .filter((e) => e.parentToolCallId === "task_call_beta" && e.channel === "text")
      .map((e) => e.delta)
      .join("");

    expect(alphaReasoning).toContain("先列出目录定位前端文件");
    expect(alphaReasoning).toContain("汇总前端探索发现");
    expect(alphaText).toContain("ALPHA 探索结论");
    expect(alphaReasoning).not.toContain("README");

    expect(betaReasoning).toContain("先读取 README 了解结构");
    expect(betaReasoning).toContain("汇总文档读取结论");
    expect(betaText).toContain("BETA 探索结论");
    expect(betaReasoning).not.toContain("列出目录");

    // 确认子代理的思考和文本绝对不会污染主代理的 reasoning.delta / token.delta / message.completed
    const rootTokens = detail.events
      .map((env) => env.event)
      .filter((ev): ev is Extract<typeof ev, { type: "token.delta" }> => ev.type === "token.delta")
      .map((e) => e.delta)
      .join("");
    const rootReasonings = detail.events
      .map((env) => env.event)
      .filter((ev): ev is Extract<typeof ev, { type: "reasoning.delta" }> => ev.type === "reasoning.delta")
      .map((e) => e.delta)
      .join("");
    const completed = detail.events
      .map((env) => env.event)
      .find((ev): ev is Extract<typeof ev, { type: "message.completed" }> => ev.type === "message.completed");

    expect(rootTokens).toBe("主代理已收到两个子代理的汇总结论。");
    expect(rootReasonings).toContain("主代理并行派发两个只读探索子代理");
    expect(rootReasonings).not.toContain("先列出目录定位前端文件");
    expect(rootReasonings).not.toContain("先读取 README 了解结构");
    expect(completed?.content).toBe("主代理已收到两个子代理的汇总结论。");
  });
});
