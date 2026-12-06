import fs from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { AIMessage } from "@langchain/core/messages";
import { MemorySaver } from "@langchain/langgraph";
import { HarnessEventEnvelope, IHarnessDriver } from "@tracking-harness/protocol";
import { DeterministicMockChatModel, HarnessEngine } from "../index.js";
import { enableMockProviderAndModel, createInMemoryDriver, waitForStatus } from "./helpers/harness-core-helpers.js";

describe("HarnessEngine compaction, search, checkpoints, streaming & deliverables", () => {
  it("triggers auto-compaction at autocompactThresholdRatio and executes manual session.compact (#95)", async () => {
    const driver = createInMemoryDriver();
    const engine = new HarnessEngine({ driver });
    await engine.updateSettings({
      activeModelId: "prov-mock::mock-compact",
      providers: [{ id: "prov-mock", name: "Mock Offline", type: "mock", enabled: true }],
      models: [
        {
          id: "prov-mock::mock-compact",
          providerId: "prov-mock",
          provider: "mock",
          model: "mock-echo-agent",
          label: "Mock Compact Window",
          enabled: true,
          supportsVision: true,
          reasoningEffort: "low",
          contextWindowTokens: 1_800,
          maxOutputTokens: 256,
          temperature: 0.2,
          fallbackModels: []
        }
      ],
      autocompactThresholdRatio: 0.45,
      autocompactBufferRatio: 0.15
    });

    // 1. 新空会话调用 compactSession 应返回 compacted: false
    const sess = await engine.createSession({ title: "Compaction Lifecycle #95" });
    const emptyCompact = await engine.compactSession({ sessionId: sess.id });
    expect(emptyCompact.compacted).toBe(false);
    expect(emptyCompact.summarizedMessages).toBe(0);

    // 2. 连续多轮大负载对话越过 autocompactThresholdRatio，应触发自动压缩事件
    const padA = "AlphaArchitectureDecision ".repeat(48);
    await engine.sendMessage({ sessionId: sess.id, content: `Turn 1: ${padA}` });
    await waitForStatus(engine, sess.id, "idle", 10_000);

    const padB = "BetaDatabaseMigrationContract ".repeat(48);
    await engine.sendMessage({ sessionId: sess.id, content: `Turn 2: ${padB}` });
    await waitForStatus(engine, sess.id, "idle", 10_000);

    const padC = "GammaVerificationFollowUp ".repeat(48);
    await engine.sendMessage({ sessionId: sess.id, content: `Turn 3: ${padC}` });
    await waitForStatus(engine, sess.id, "idle", 10_000);

    const detailAfterAuto = await engine.getSessionDetail(sess.id);
    const autoCompacted = detailAfterAuto.events.find(
      (e) => e.event.type === "context.compacted" && e.event.trigger === "auto"
    );
    expect(autoCompacted).toBeDefined();
    if (autoCompacted?.event.type === "context.compacted") {
      expect(autoCompacted.event.afterTokens).toBeLessThan(autoCompacted.event.beforeTokens);
      expect(autoCompacted.event.summarizedCount).toBeGreaterThanOrEqual(1);
    }
    expect(detailAfterAuto.context?.autocompactThresholdRatio).toBe(0.45);
    expect(detailAfterAuto.context?.thresholdTokens).toBe(810);

    // 3. 手动触发 compactSession({ focus }) 应替换为单一摘要并保留焦点、且后序回合可继续对话
    const manualRes = await engine.compactSession({
      sessionId: sess.id,
      focus: "Keep GammaVerificationContract"
    });
    expect(manualRes.compacted).toBe(true);
    expect(manualRes.afterTokens).toBeLessThan(manualRes.beforeTokens);
    expect(manualRes.summarizedMessages).toBeGreaterThanOrEqual(2);
    expect(manualRes.snapshot.autocompactThresholdRatio).toBe(0.45);

    const detailAfterManual = await engine.getSessionDetail(sess.id);
    const manualEvt = [...detailAfterManual.events]
      .reverse()
      .find((e) => e.event.type === "context.compacted" && e.event.trigger === "manual");
    expect(manualEvt).toBeDefined();
    if (manualEvt?.event.type === "context.compacted") {
      expect(manualEvt.event.focus).toBe("Keep GammaVerificationContract");
      expect(manualEvt.event.summaryPreview).toContain("Keep GammaVerificationContract");
    }

    // 压缩后仍可继续多轮对话
    await engine.sendMessage({
      sessionId: sess.id,
      content: "Turn 4 after compaction: confirm focus retained."
    });
    await waitForStatus(engine, sess.id, "idle", 10_000);
    const finalDetail = await engine.getSessionDetail(sess.id);
    const completedMsgs = finalDetail.events.filter((e) => e.event.type === "message.completed");
    expect(completedMsgs).toHaveLength(4);

    // 4. 修改 autocompactThresholdRatio / autocompactBufferRatio 后应立即同步活跃会话 context
    await engine.updateSettings({
      autocompactThresholdRatio: 0.7,
      autocompactBufferRatio: 0.25
    });
    const detailAfterSettingsUpdate = await engine.getSessionDetail(sess.id);
    expect(detailAfterSettingsUpdate.context?.autocompactThresholdRatio).toBe(0.7);
    expect(detailAfterSettingsUpdate.context?.thresholdTokens).toBe(1_260);
    const bufCat = detailAfterSettingsUpdate.context?.categories.find(
      (c) => c.key === "autocompact_buffer"
    );
    expect(bufCat?.percent).toBeCloseTo(25, 0);

    // 5. 等待用户澄清中断期间拒绝手动压缩
    const clarifySess = await engine.createSession({ title: "Compaction Mutex Session" });
    await engine.sendMessage({ sessionId: clarifySess.id, content: "[clarify] check compact guard" });
    await waitForStatus(engine, clarifySess.id, "awaiting_clarification", 8_000);
    await expect(engine.compactSession({ sessionId: clarifySess.id })).rejects.toThrow(
      /正在等待用户澄清/
    );
  }, 20_000);

  it("#99 HarnessEngine.searchSessions 支持内存驱动回退全文检索与范围过滤", async () => {
    const driver = createInMemoryDriver();
    const engine = new HarnessEngine({ driver });
    await enableMockProviderAndModel(engine);

    const s1 = await engine.createSession({ title: "Memory Fallback Alpha" });
    await engine.sendMessage({
      sessionId: s1.id,
      content: "[artifact] Verify InMemoryArtifactToken99"
    });
    await waitForStatus(engine, s1.id, "idle");

    const s2 = await engine.createSession({ title: "Memory Fallback Beta" });
    await engine.sendMessage({
      sessionId: s2.id,
      content: "Discuss regular workspace topic"
    });
    await waitForStatus(engine, s2.id, "idle");

    const allHits = await engine.searchSessions({ query: "InMemoryArtifactToken99" });
    expect(allHits.total).toBe(1);
    expect(allHits.items[0]?.sessionId).toBe(s1.id);
    expect(allHits.items[0]?.hitKind).toBe("artifact");

    const msgHits = await engine.searchSessions({
      query: "InMemoryArtifactToken99",
      scope: "messages"
    });
    expect(msgHits.total).toBe(1);
    expect(msgHits.items[0]?.hitKind).toBe("user_message");
  });

  it("#101 记录回合 LangGraph checkpoint_id，并支持 editAndResend、regenerate、forkSession 与两种模式 rewindSession", async () => {
    const { MemorySaver } = await import("@langchain/langgraph");
    const checkpointer = new MemorySaver();
    const baseDriver = createInMemoryDriver();
    const driver: IHarnessDriver = {
      ...baseDriver,
      persistence: {
        ...baseDriver.persistence,
        checkpointer
      }
    };

    // 预置一个既有工作区文件，验证修改已有文件后还原能恢复原始内容，而新建文件会被删除
    await driver.fs.write("/base-file.txt", "BASE_V0\n");

    const engine = new HarnessEngine({ driver });
    await enableMockProviderAndModel(engine);

    const session = await engine.createSession({ title: "Checkpoint & Rewind Core" });

    // 第 1 回合：修改既有文件 /base-file.txt
    await engine.sendMessage({
      sessionId: session.id,
      content: "[write:/base-file.txt] turn one initial"
    });
    await waitForStatus(engine, session.id, "idle");

    // 第 2 回合：创建新文件 /turn2-created.txt
    await engine.sendMessage({
      sessionId: session.id,
      content: "[write:/turn2-created.txt] turn two created"
    });
    await waitForStatus(engine, session.id, "idle");

    const afterTwoTurns = await engine.getSessionDetail(session.id);
    expect(afterTwoTurns.checkpoints).toHaveLength(2);
    const cp1 = afterTwoTurns.checkpoints![0]!;
    const cp2 = afterTwoTurns.checkpoints![1]!;
    expect(cp1.userMessageId).toBeTruthy();
    expect(cp1.assistantMessageId).toBeTruthy();
    expect(cp2.parentCheckpointId).toBeTruthy();
    expect(await driver.fs.exists("/turn2-created.txt")).toBe(true);

    // 验证 LangGraph Checkpointer 已真实持久化两回合历史
    const tupleAfterTwo = await checkpointer.getTuple({
      configurable: { thread_id: session.id, checkpoint_ns: "" }
    });
    expect(tupleAfterTwo).toBeTruthy();
    const lcMsgsTwo = Array.isArray(tupleAfterTwo?.checkpoint.channel_values?.messages)
      ? tupleAfterTwo!.checkpoint.channel_values.messages
      : [];
    expect(lcMsgsTwo.some((m) => String((m as { content?: unknown }).content).includes("turn two created"))).toBe(true);

    // 1. 回退到 cp1 并选择「仅回退对话」(restoreFiles: false)：保留 /turn2-created.txt
    const chatOnlyRewind = await engine.rewindSession({
      sessionId: session.id,
      checkpointId: cp1.checkpointId,
      restoreFiles: false
    });
    expect(chatOnlyRewind.rewound).toBe(true);
    expect(chatOnlyRewind.restoredFiles).toEqual([]);
    expect(await driver.fs.exists("/turn2-created.txt")).toBe(true);
    expect(chatOnlyRewind.detail.checkpoints).toHaveLength(1);
    expect(
      chatOnlyRewind.detail.events.some(
        (e) => e.event.type === "message.user" && e.event.content.includes("turn two created")
      )
    ).toBe(false);

    // 验证 Checkpointer 已同步回退到第 1 回合
    const tupleAfterChatOnlyRewind = await checkpointer.getTuple({
      configurable: { thread_id: session.id, checkpoint_ns: "" }
    });
    const lcMsgsAfterRewind1 = Array.isArray(tupleAfterChatOnlyRewind?.checkpoint.channel_values?.messages)
      ? tupleAfterChatOnlyRewind!.checkpoint.channel_values.messages
      : [];
    expect(
      lcMsgsAfterRewind1.some((m) => String((m as { content?: unknown }).content).includes("turn two created"))
    ).toBe(false);
    expect(
      lcMsgsAfterRewind1.some((m) => String((m as { content?: unknown }).content).includes("turn one initial"))
    ).toBe(true);

    // 2. 分叉第 1 回合（forkSession）：生成独立新会话并克隆 Checkpointer 状态
    const forked = await engine.forkSession({
      sessionId: session.id,
      checkpointId: cp1.checkpointId,
      title: "Forked Branch"
    });
    expect(forked.session.title).toBe("Forked Branch");
    expect(forked.detail.checkpoints).toHaveLength(1);
    const forkedTuple = await checkpointer.getTuple({
      configurable: { thread_id: forked.session.id, checkpoint_ns: "" }
    });
    expect(forkedTuple).toBeTruthy();

    await engine.sendMessage({ sessionId: forked.session.id, content: "fork branch follow-up" });
    await waitForStatus(engine, forked.session.id, "idle");
    const forkedAfter = await engine.getSessionDetail(forked.session.id);
    expect(forkedAfter.checkpoints).toHaveLength(2);
    // 主会话不应受分叉新回合污染
    expect((await engine.getSessionDetail(session.id)).checkpoints).toHaveLength(1);

    // 3. 在主会话再次写入 /turn2-restore.txt，并测试「回退并还原该回合文件变更」(restoreFiles: true)
    await engine.sendMessage({
      sessionId: session.id,
      content: "[write:/turn2-restore.txt] turn two revertible"
    });
    await waitForStatus(engine, session.id, "idle");
    expect(await driver.fs.exists("/turn2-restore.txt")).toBe(true);

    const rewindWithFiles = await engine.rewindSession({
      sessionId: session.id,
      checkpointId: cp1.checkpointId,
      restoreFiles: true
    });
    expect(rewindWithFiles.restoredFiles).toContain("/turn2-restore.txt");
    expect(await driver.fs.exists("/turn2-restore.txt")).toBe(false);

    // 4. 测试 editAndResendMessage（带 restoreFiles: true 还原既有 /base-file.txt 后以新提示词重跑）
    await engine.editAndResendMessage({
      sessionId: session.id,
      messageId: cp1.userMessageId!,
      content: "edited turn one plain question",
      restoreFiles: true
    });
    await waitForStatus(engine, session.id, "idle");

    expect(await driver.fs.read("/base-file.txt")).toBe("BASE_V0\n");
    const afterEdit = await engine.getSessionDetail(session.id);
    expect(afterEdit.checkpoints).toHaveLength(1);
    const editedUserEvents = afterEdit.events.filter((e) => e.event.type === "message.user");
    expect(editedUserEvents).toHaveLength(1);
    expect(editedUserEvents[0]?.event.type === "message.user" && editedUserEvents[0].event.content).toBe(
      "edited turn one plain question"
    );

    // 验证 Checkpointer 严格反映编辑后的消息历史
    const tupleAfterEdit = await checkpointer.getTuple({
      configurable: { thread_id: session.id, checkpoint_ns: "" }
    });
    const lcMsgsAfterEdit = Array.isArray(tupleAfterEdit?.checkpoint.channel_values?.messages)
      ? tupleAfterEdit!.checkpoint.channel_values.messages
      : [];
    expect(
      lcMsgsAfterEdit.some((m) =>
        String((m as { content?: unknown }).content).includes("edited turn one plain question")
      )
    ).toBe(true);
    expect(
      lcMsgsAfterEdit.some((m) => String((m as { content?: unknown }).content).includes("turn one initial"))
    ).toBe(false);

    // 5. 测试 regenerateMessage：保持用户消息不变，生成新检查点
    const prevCpId = afterEdit.checkpoints![0]!.checkpointId;
    const prevAstMsgId = afterEdit.checkpoints![0]!.assistantMessageId!;
    await engine.regenerateMessage({
      sessionId: session.id,
      messageId: prevAstMsgId,
      userMessageId: cp1.userMessageId!
    });
    await waitForStatus(engine, session.id, "idle");

    const afterRegen = await engine.getSessionDetail(session.id);
    expect(afterRegen.checkpoints).toHaveLength(1);
    expect(afterRegen.checkpoints![0]!.checkpointId).not.toBe(prevCpId);
  }, 20_000);

  it("injects group project instructions in org->group->user order, includes group references in context telemetry, and isolates across sessions (#106)", async () => {
    const baseDriver = createInMemoryDriver();
    const refContent = "# Architecture Reference\nAlways validate tenant boundaries.";
    const driver: IHarnessDriver = {
      ...baseDriver,
      fs: {
        ...baseDriver.fs,
        readRaw: async (filePath) => {
          if (filePath.replace(/^\/+/, "") === "docs/arch.md") {
            return {
              content: refContent.split("\n"),
              createdAt: "2026-11-27T00:00:00.000Z",
              modifiedAt: "2026-11-27T00:00:00.000Z"
            };
          }
          throw new Error(`File not found: ${filePath}`);
        }
      }
    };

    const capturedPrompts: string[] = [];
    class GroupPromptProbeModel extends DeterministicMockChatModel {
      override bindTools(...args: Parameters<DeterministicMockChatModel["bindTools"]>) {
        const baseBound = super.bindTools(...args);
        const clone = new GroupPromptProbeModel({ modelName: this.modelName });
        Object.assign(clone, baseBound);
        return clone;
      }

      override async _generate(
        messages: Parameters<DeterministicMockChatModel["_generate"]>[0],
        options: Parameters<DeterministicMockChatModel["_generate"]>[1],
        runManager?: Parameters<DeterministicMockChatModel["_generate"]>[2]
      ) {
        const sys = messages
          .filter((m) => m.getType() === "system")
          .map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content)))
          .join("\n");
        capturedPrompts.push(sys);
        return super._generate(messages, options, runManager);
      }

      override async *_streamResponseChunks(
        messages: Parameters<DeterministicMockChatModel["_streamResponseChunks"]>[0],
        options: Parameters<DeterministicMockChatModel["_streamResponseChunks"]>[1],
        runManager?: Parameters<DeterministicMockChatModel["_streamResponseChunks"]>[2]
      ) {
        const sys = messages
          .filter((m) => m.getType() === "system")
          .map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content)))
          .join("\n");
        capturedPrompts.push(sys);
        yield* super._streamResponseChunks(messages, options, runManager);
      }
    }

    const engine = new HarnessEngine({
      driver,
      modelFactoryOptions: {
        mockModelFactory: (cfg) => new GroupPromptProbeModel({ modelName: cfg.model })
      }
    });
    await enableMockProviderAndModel(engine);
    await engine.updateSettings({
      systemInstructions: "USER_GLOBAL_DIRECTIVE_777"
    });
    engine.setManagedContext({
      managed: true,
      allowLocalCustomProviders: true,
      models: [
        {
          id: "mock-model-1",
          providerId: "mock-prov-1",
          providerName: "Mock",
          providerType: "mock",
          scope: "org",
          modelKey: "mock-chat",
          label: "Mock Chat",
          enabled: true,
          supportsVision: false,
          supportsReasoning: false,
          supportedReasoningEfforts: [],
          reasoningEffort: "high",
          contextWindowTokens: 128000,
          maxOutputTokens: 4096,
          temperature: 0.2,
          fallbackModelIds: []
        }
      ],
      defaultModelId: "mock-model-1",
      policy: {
        defaultPermissionMode: "auto",
        allowedPermissionModes: ["auto"],
        systemInstructionsPrefix: "ORG_POLICY_DIRECTIVE_111"
      }
    });

    const grpA = await engine.createSessionGroup({
      name: "研究项目A",
      description: "专注租户隔离研究",
      systemInstructions: "GROUP_A_DIRECTIVE_555",
      references: [{ id: "ref-arch", path: "docs/arch.md", label: "架构文档" }]
    });
    const grpB = await engine.createSessionGroup({
      name: "其他项目B",
      systemInstructions: "GROUP_B_SECRET_999"
    });

    const sessionA = await engine.createSession({ title: "A会话", groupId: grpA.id });
    const sessionB = await engine.createSession({ title: "B会话", groupId: grpB.id });

    // 1. 会话 A 应按 组织策略 -> 分组指令 -> 用户全局指令 顺序注入，且包含参考资料与上下文遥测
    await engine.sendMessage({ sessionId: sessionA.id, content: "Check A" });
    await waitForStatus(engine, sessionA.id, "idle");

    const promptA = capturedPrompts[capturedPrompts.length - 1] ?? "";
    const orgIdx = promptA.indexOf("ORG_POLICY_DIRECTIVE_111");
    const grpIdx = promptA.indexOf("GROUP_A_DIRECTIVE_555");
    const userIdx = promptA.indexOf("USER_GLOBAL_DIRECTIVE_777");
    expect(orgIdx).toBeGreaterThan(-1);
    expect(grpIdx).toBeGreaterThan(orgIdx);
    expect(userIdx).toBeGreaterThan(grpIdx);
    expect(promptA).toContain("Always validate tenant boundaries.");
    expect(promptA).not.toContain("GROUP_B_SECRET_999");

    const detailA = await engine.getSessionDetail(sessionA.id);
    expect(detailA.context?.groupReferencesList).toEqual([
      expect.objectContaining({ id: "ref-arch", name: "架构文档", source: "docs/arch.md" })
    ]);
    const memoryCat = detailA.context?.categories.find((c) => c.key === "memory_files");
    expect(memoryCat?.tokens ?? 0).toBeGreaterThan(0);

    // 2. 会话 B 不受分组 A 污染
    await engine.sendMessage({ sessionId: sessionB.id, content: "Check B" });
    await waitForStatus(engine, sessionB.id, "idle");
    const promptB = capturedPrompts[capturedPrompts.length - 1] ?? "";
    expect(promptB).toContain("GROUP_B_SECRET_999");
    expect(promptB).not.toContain("GROUP_A_DIRECTIVE_555");
    expect(promptB).not.toContain("Always validate tenant boundaries.");

    // 3. 将会话 A 移出分组后，下一轮自动失效且上下文快照不再保留分组参考资料
    await engine.updateSession({ sessionId: sessionA.id, groupId: null });
    await engine.sendMessage({ sessionId: sessionA.id, content: "Check A ungrouped" });
    await waitForStatus(engine, sessionA.id, "idle");
    const promptAUngrouped = capturedPrompts[capturedPrompts.length - 1] ?? "";
    expect(promptAUngrouped).not.toContain("GROUP_A_DIRECTIVE_555");
    expect(promptAUngrouped).not.toContain("Always validate tenant boundaries.");

    const detailAAfter = await engine.getSessionDetail(sessionA.id);
    expect(detailAAfter.context?.groupReferencesList ?? []).toEqual([]);
  });

  it("extracts multi-provider reasoning, partial tool args, <think> tags, and interleaved segmentIndex in HarnessEngine", async () => {
    const {
      AIMessage,
      AIMessageChunk
    } = await import("@langchain/core/messages");
    const {
      extractPartialJsonPreviewArgs,
      extractReasoningAndTextFromMessage,
      ThinkTagStreamParser,
      ToolCallStreamAssembler
    } = await import("../index.js");

    // 1. 跨 chunk 分片的 <think>...</think> 解析且不误伤正文内代码标签
    const thinkParser = new ThinkTagStreamParser();
    const c1 = thinkParser.feed("<th");
    const c2 = thinkParser.feed("ink>先分析目录结构");
    const c3 = thinkParser.feed("再定位入口</th");
    const c4 = thinkParser.feed("ink>\n正式回复：示例 `<think>` 标签保留。");
    const c5 = thinkParser.flush();
    expect(c1.reasoningDelta + c2.reasoningDelta + c3.reasoningDelta + c4.reasoningDelta + c5.reasoningDelta).toBe(
      "先分析目录结构再定位入口"
    );
    expect(c1.textDelta + c2.textDelta + c3.textDelta + c4.textDelta + c5.textDelta).toBe(
      "正式回复：示例 `<think>` 标签保留。"
    );

    // 2. Anthropic / OpenAI Responses / Gemini / DeepSeek 跨供应商思考块提取且不重复拼接
    const anthropicChunk = new AIMessageChunk({
      content: [
        { type: "thinking", thinking: "Anthropic 扩展思考分片" },
        { type: "text", text: "Anthropic 正文" }
      ]
    });
    expect(extractReasoningAndTextFromMessage(anthropicChunk)).toEqual({
      reasoningDelta: "Anthropic 扩展思考分片",
      textDelta: "Anthropic 正文"
    });

    const openAiResponsesChunk = new AIMessageChunk({
      content: [{ type: "reasoning", reasoning: "OpenAI 推理摘要" }],
      additional_kwargs: {
        reasoning: { summary: [{ type: "summary_text", text: "OpenAI 推理摘要" }] }
      }
    });
    expect(extractReasoningAndTextFromMessage(openAiResponsesChunk)).toEqual({
      reasoningDelta: "OpenAI 推理摘要",
      textDelta: ""
    });

    const geminiThoughtChunk = new AIMessageChunk({
      content: [
        { type: "text", text: "Gemini 思考内容", thought: true } as never,
        { type: "text", text: "Gemini 回复正文" }
      ]
    });
    expect(extractReasoningAndTextFromMessage(geminiThoughtChunk)).toEqual({
      reasoningDelta: "Gemini 思考内容",
      textDelta: "Gemini 回复正文"
    });

    // 3. 流式未闭合 JSON 增量参数嗅探与完整 AIMessage 参数补齐
    expect(
      extractPartialJsonPreviewArgs('{"file_path":"/src/App.tsx","content":"import React from ')
    ).toEqual({ file_path: "/src/App.tsx" });

    const assembler = new ToolCallStreamAssembler();
    const a1 = assembler.ingestStreamChunk(
      new AIMessageChunk({
        content: "",
        tool_call_chunks: [{ id: "tc_1", name: "write_file", args: '{"file_pa', index: 0 }]
      }),
      "step-1"
    );
    expect(a1).toEqual([
      { kind: "started", toolCallId: "tc_1", toolName: "write_file", args: {} }
    ]);

    const a2 = assembler.ingestStreamChunk(
      new AIMessageChunk({
        content: "",
        tool_call_chunks: [{ args: 'th":"/src/App.tsx","content":"const x = 1;', index: 0 }]
      }),
      "step-1"
    );
    expect(a2).toEqual([
      {
        kind: "updated",
        toolCallId: "tc_1",
        toolName: "write_file",
        args: { file_path: "/src/App.tsx" }
      }
    ]);

    const a3 = assembler.ingestStreamChunk(
      new AIMessage({
        content: "",
        tool_calls: [
          {
            id: "tc_1",
            name: "write_file",
            args: { file_path: "/src/App.tsx", content: "const x = 1;" }
          }
        ]
      }),
      "update:step-1"
    );
    expect(a3).toEqual([
      {
        kind: "updated",
        toolCallId: "tc_1",
        toolName: "write_file",
        args: { file_path: "/src/App.tsx", content: "const x = 1;" }
      }
    ]);

    // 4. HarnessEngine 多步交错回合（思考+工具 -> 过渡正文 -> 思考+工具 -> 最终正文）产生递增 segmentIndex
    const driver = createInMemoryDriver();
    const scriptedModel = new DeterministicMockChatModel({
      scriptedResponses: [
        {
          reasoning: "先读取 README 确认上下文",
          content: "已发起读取操作，稍后继续写入。",
          toolCalls: [{ id: "tc_interleave_1", name: "read_file", args: { file_path: "/README.md" } }]
        },
        {
          reasoning: "根据读取结果写入新文件",
          content: "",
          toolCalls: [
            {
              id: "tc_interleave_2",
              name: "write_file",
              args: { file_path: "/summary.md", content: "# Done\n" }
            }
          ]
        },
        {
          reasoning: "核对写入状态",
          content: "全部步骤已执行完毕。"
        }
      ]
    });
    const engine = new HarnessEngine({
      driver,
      modelFactoryOptions: {
        mockModelFactory: () => scriptedModel
      }
    });
    await enableMockProviderAndModel(engine);
    const session = await engine.createSession({ title: "交错流式分段验证" });
    await engine.sendMessage({ sessionId: session.id, content: "请读取并生成摘要" });
    await waitForStatus(engine, session.id, "idle");

    const detail = await engine.getSessionDetail(session.id, 0);
    const segmentTrace = detail.events
      .map((env) => env.event)
      .filter(
        (ev) =>
          ev.type === "reasoning.delta" ||
          ev.type === "token.delta" ||
          ev.type === "tool.started"
      )
      .map((ev) => `${ev.type}:${ev.segmentIndex ?? -1}`);

    expect(segmentTrace.some((item) => item === "reasoning.delta:0")).toBe(true);
    expect(segmentTrace.some((item) => item === "token.delta:1")).toBe(true);
    expect(segmentTrace.some((item) => item === "tool.started:2")).toBe(true);
    expect(segmentTrace.some((item) => item.startsWith("token.delta:") && Number(item.split(":")[1]) >= 3)).toBe(
      true
    );

    const completedMsg = detail.events.find((e) => e.event.type === "message.completed");
    expect(completedMsg?.event.type === "message.completed" && completedMsg.event.content).toContain(
      "已发起读取操作，稍后继续写入。\n\n全部步骤已执行完毕。"
    );
  });

  it("distinguishes intermediate and final deliverables via explicit markers and deliver_file (#388)", async () => {
    const driver = createInMemoryDriver();
    const engine = new HarnessEngine({ driver });
    await enableMockProviderAndModel(engine);

    const session = await engine.createSession({ title: "Deliverable Marker Test" });

    // 1. 同回合先写名为 /final-lookalike.md 的 intermediate 与 intermediate artifact，再修订同 deliverableId 的终稿与看板
    await engine.sendMessage({
      sessionId: session.id,
      content: "[demo-deliverables-388]"
    });
    await waitForStatus(engine, session.id, "idle");

    const detail = await engine.getSessionDetail(session.id);
    type FileProducedEnvelope = HarnessEventEnvelope & {
      event: Extract<HarnessEventEnvelope["event"], { type: "file.produced" }>;
    };
    const fileProducedEvents = detail.events.filter(
      (e): e is FileProducedEnvelope => e.event.type === "file.produced"
    );

    const intermediateEv = fileProducedEvents.find(
      (e) => e.event.file.path === "/final-lookalike.md"
    );
    expect(intermediateEv?.event.file.deliveryRole).toBe("intermediate");

    const v1ReportEv = fileProducedEvents.find((e) => e.event.file.path === "/tmp-v1.md");
    const v2ReportEv = fileProducedEvents.find((e) => e.event.file.path === "/q4-summary.md");
    expect(v1ReportEv?.event.file.deliveryRole).toBe("final");
    expect(v1ReportEv?.event.file.deliverableId).toBe("deliv_388_report");
    expect(v2ReportEv?.event.file.deliveryRole).toBe("final");
    expect(v2ReportEv?.event.file.deliverableId).toBe("deliv_388_report");

    // 过程草稿虽有 artifact.emitted 事件留痕，但 detail.artifacts 仅返回终稿且同 deliverableId 跨标题保持版本递增
    expect(detail.artifacts.some((a) => a.title === "过程草稿")).toBe(false);
    const boardArtifacts = detail.artifacts.filter(
      (a) => a.deliverableId === "deliv_388_board"
    );
    expect(boardArtifacts.map((a) => `${a.title}:v${a.version}`)).toEqual([
      "项目看板 v1:v1",
      "项目总览看板:v2"
    ]);

    // 2. 通过 deliver_file 将既有文件标记为 final 交付物
    const rawDeliver = await engine.sendMessage({
      sessionId: session.id,
      content:
        '[call-tool:deliver_file:{"file_path":"/final-lookalike.md","deliverable_id":"deliv_promoted","title":"转正交付报告"}]'
    });
    expect(rawDeliver.runId).toBeTruthy();
    await waitForStatus(engine, session.id, "idle");

    const afterPromote = await engine.getSessionDetail(session.id);
    const promotedEv = afterPromote.events.find(
      (e) =>
        e.event.type === "file.produced" &&
        e.event.file.deliverableId === "deliv_promoted"
    );
    expect(promotedEv?.event.type).toBe("file.produced");
    if (promotedEv?.event.type === "file.produced") {
      expect(promotedEv.event.file.deliveryRole).toBe("final");
      expect(promotedEv.event.file.name).toBe("转正交付报告");
      expect(promotedEv.event.file.path).toBe("/final-lookalike.md");
    }
  });
});
