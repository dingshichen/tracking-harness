import { describe, expect, it, vi } from "vitest";
import { AIMessage, HumanMessage, ToolMessage } from "@langchain/core/messages";
import type { BaseChatModel } from "@langchain/core/language_models/chat_models";
import type { HarnessEvent } from "@tracking-harness/protocol";
import {
  compactConversationMessages,
  createAutoCompactionMiddleware
} from "../middleware/context-compaction.js";

describe("上下文自动与手动压缩归约管理 (#754)", () => {
  it("手动压缩支持固定消息保留、排除低价值工具输出、注入固定资产焦点并生成压缩前摘要清单", async () => {
    const promptsReceived: string[] = [];
    const fakeModel = {
      invoke: vi.fn(async (msgs: Array<{ content: unknown }>) => {
        promptsReceived.push(String(msgs[0]?.content ?? ""));
        return new AIMessage("结构化摘要：已完成需求拆解并保留核心约束。");
      })
    } as unknown as BaseChatModel;

    const pinnedMsg = new HumanMessage({
      id: "msg_pinned_rule",
      content: "重要架构约束：禁止在沙箱中暴露中心数据库凭据。"
    });
    const normalUser = new HumanMessage({
      id: "msg_u1",
      content: "先列出工作区文件。"
    });
    const noisyTool = new ToolMessage({
      id: "msg_tool_1",
      tool_call_id: "tc_noisy_ls",
      name: "execute",
      content: "NOISY_TOOL_LOG_TOKEN_XYZ ".repeat(40)
    });
    const assistantReply = new AIMessage({
      id: "msg_a1",
      content: "目录扫描完毕，发现 3 个核心包。"
    });

    const result = await compactConversationMessages({
      messages: [pinnedMsg, normalUser, noisyTool, assistantReply],
      model: fakeModel,
      pinnedMessageIds: ["msg_pinned_rule"],
      excludedToolCallIds: ["tc_noisy_ls"],
      pinnedAssets: ["AGENTS.md"]
    });

    expect(result.compacted).toBe(true);
    expect(result.preservedMessages).toBe(1);
    expect(result.summarizedMessages).toBe(2); // normalUser + assistantReply (noisyTool 被排除, pinnedMsg 保留)
    // 被排除的工具日志不应出现在摘要提示词中
    expect(promptsReceived[0]).not.toContain("NOISY_TOOL_LOG_TOKEN_XYZ");
    expect(promptsReceived[0]).toContain("AGENTS.md");
    // 固定消息保留在结果消息列表中
    expect(result.messages.some((m) => m.id === "msg_pinned_rule")).toBe(true);
    expect(result.preCompactionItems?.length).toBeGreaterThanOrEqual(2);
    expect(result.summaryPreview).toContain("结构化摘要");
  });

  it("自动压缩中间件触发归约后发射包含 summaryPreview 与 preCompactionItems 的 context.compacted 事件", async () => {
    const emitted: HarnessEvent[] = [];
    const fakeModel = {
      invoke: vi.fn(async () => new AIMessage("自动压缩摘要：保留最近目标与关键结论。"))
    } as unknown as BaseChatModel;

    const middleware = createAutoCompactionMiddleware({
      model: fakeModel,
      totalTokens: 1200,
      autocompactThresholdRatio: 0.5,
      staticOverheadTokens: 100,
      emit: (ev) => emitted.push(ev)
    });

    const longMessages = Array.from({ length: 10 }, (_, idx) =>
      idx % 2 === 0
        ? new HumanMessage({
            id: `h_${idx}`,
            content: `第 ${idx + 1} 轮需求：${"需要排查长上下文归约逻辑 ".repeat(20)}`
          })
        : new AIMessage({
            id: `a_${idx}`,
            content: `第 ${idx + 1} 轮分析结果：${"已完成模块检查与指标采集 ".repeat(20)}`
          })
    );

    const beforeModel =
      typeof middleware.beforeModel === "function"
        ? middleware.beforeModel
        : middleware.beforeModel?.hook;
    await beforeModel?.({ messages: longMessages } as never, { context: {} } as never);

    const compactEvent = emitted.find((e) => e.type === "context.compacted");
    expect(compactEvent).toBeDefined();
    if (compactEvent && compactEvent.type === "context.compacted") {
      expect(compactEvent.trigger).toBe("auto");
      expect(compactEvent.afterTokens).toBeLessThan(compactEvent.beforeTokens);
      expect(compactEvent.summaryPreview).toContain("自动压缩摘要");
      expect(compactEvent.preCompactionItems?.length).toBeGreaterThan(0);
    }
  });
});
