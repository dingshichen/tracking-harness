import { describe, expect, it, vi } from "vitest";
import { AIMessage, HumanMessage, ToolMessage } from "@langchain/core/messages";
import { MemorySaver } from "@langchain/langgraph";
import type { HarnessEvent, IHarnessDriver } from "@tracking-harness/protocol";
import {
  compactConversationMessages,
  createAutoCompactionMiddleware,
  DeterministicMockChatModel,
  formatMessagesForCompactionSummary,
  HarnessEngine
} from "../index.js";
import {
  createInMemoryDriver,
  enableMockProviderAndModel,
  waitForStatus
} from "./helpers/harness-core-helpers.js";

async function invokeBeforeModel(
  middleware: ReturnType<typeof createAutoCompactionMiddleware>,
  messages: unknown[]
) {
  const hook = middleware.beforeModel;
  const fn = typeof hook === "function" ? hook : hook?.hook;
  if (!fn) throw new Error("beforeModel hook not found");
  return fn({ messages } as never, { context: {} } as never);
}

describe("context compaction resilience & concurrency guards (#674)", () => {
  it("intercepts summary LLM errors in createAutoCompactionMiddleware without wiping checkpoint or emitting context.compacted", async () => {
    const emitted: HarnessEvent[] = [];
    const failingModel = {
      invoke: vi.fn(async () => {
        throw new Error("429 Too Many Requests");
      })
    };

    const middleware = createAutoCompactionMiddleware({
      model: failingModel as never,
      totalTokens: 1_200,
      autocompactThresholdRatio: 0.45,
      staticOverheadTokens: 50,
      emit: (ev) => emitted.push(ev)
    });

    const longHistory = [
      new HumanMessage({ id: "h1", content: "Old decision alpha ".repeat(40) }),
      new AIMessage({ id: "a1", content: "Recorded alpha ".repeat(40) }),
      new HumanMessage({ id: "h2", content: "Old decision beta ".repeat(40) }),
      new AIMessage({ id: "a2", content: "Recorded beta ".repeat(40) }),
      new HumanMessage({ id: "h3", content: "Recent question" })
    ];

    const resOnThrow = await invokeBeforeModel(middleware, longHistory);
    expect(failingModel.invoke).toHaveBeenCalledTimes(1);
    expect(resOnThrow).toBeUndefined();
    expect(emitted).toEqual([]);

    // 上游直接返回 "Error generating summary: ..." 文案时也必须被拦截
    const errorTextModel = {
      invoke: vi.fn(async () => new AIMessage("Error generating summary: 502 Bad Gateway"))
    };
    const middleware2 = createAutoCompactionMiddleware({
      model: errorTextModel as never,
      totalTokens: 1_200,
      autocompactThresholdRatio: 0.45,
      staticOverheadTokens: 50,
      emit: (ev) => emitted.push(ev)
    });
    const resOnErrorText = await invokeBeforeModel(middleware2, longHistory);
    expect(errorTextModel.invoke).toHaveBeenCalledTimes(1);
    expect(resOnErrorText).toBeUndefined();
    expect(emitted).toEqual([]);
  });

  it("skips no-gain compaction and backs off on oversized ToolMessage or summary-only prefix to prevent per-step loops", async () => {
    const emitted: HarnessEvent[] = [];
    const verboseSummaryModel = {
      invoke: vi.fn(
        async () =>
          new AIMessage(
            "A verbose summary that is longer than the short user message being summarized."
          )
      )
    };

    const middleware = createAutoCompactionMiddleware({
      model: verboseSummaryModel as never,
      totalTokens: 1_200,
      autocompactThresholdRatio: 0.45,
      staticOverheadTokens: 50,
      emit: (ev) => emitted.push(ev)
    });

    const hugeToolPayload = "BIG_TOOL_OUTPUT_LINE ".repeat(300);
    const messagesWithHugeTool = [
      new HumanMessage({ id: "h_short", content: "hi" }),
      new AIMessage({
        id: "a_tc",
        content: "",
        tool_calls: [{ id: "tc_huge", name: "execute", args: { command: "cat huge.log" } }]
      }),
      new ToolMessage({
        id: "t_huge",
        tool_call_id: "tc_huge",
        name: "execute",
        content: hugeToolPayload
      })
    ];

    // 第 1 步：尝试压缩短消息但摘要更长（afterTokens >= beforeTokens），必须跳过覆盖且不发事件
    const step1 = await invokeBeforeModel(middleware, messagesWithHugeTool);
    expect(step1).toBeUndefined();
    expect(verboseSummaryModel.invoke).toHaveBeenCalledTimes(1);
    expect(emitted).toEqual([]);

    // 第 2 步：相同不可压缩前缀再次进入 beforeModel，应直接命中退避不再调用摘要模型
    const step2 = await invokeBeforeModel(middleware, messagesWithHugeTool);
    expect(step2).toBeUndefined();
    expect(verboseSummaryModel.invoke).toHaveBeenCalledTimes(1);
    expect(emitted).toEqual([]);

    // 切点前仅剩旧摘要消息时，应直接跳过且零次调用摘要模型
    const summaryOnlyModel = {
      invoke: vi.fn(async () => new AIMessage("re-summarized"))
    };
    const middlewareSummaryOnly = createAutoCompactionMiddleware({
      model: summaryOnlyModel as never,
      totalTokens: 1_200,
      autocompactThresholdRatio: 0.45,
      staticOverheadTokens: 50,
      emit: (ev) => emitted.push(ev)
    });
    const messagesWithOldSummary = [
      new HumanMessage({
        id: "sum_1",
        content: "Here is a summary of the conversation to date:\n\nPrior summary.",
        additional_kwargs: { lc_source: "summarization" }
      }),
      new AIMessage({
        id: "a_tc2",
        content: "",
        tool_calls: [{ id: "tc_huge_2", name: "read_file", args: { file_path: "/big.txt" } }]
      }),
      new ToolMessage({
        id: "t_huge_2",
        tool_call_id: "tc_huge_2",
        name: "read_file",
        content: hugeToolPayload
      })
    ];
    const stepSummaryOnly = await invokeBeforeModel(
      middlewareSummaryOnly,
      messagesWithOldSummary
    );
    expect(stepSummaryOnly).toBeUndefined();
    expect(summaryOnlyModel.invoke).not.toHaveBeenCalled();
    expect(emitted).toEqual([]);
  });

  it("preserves AIMessage.tool_calls names and key args when serializing manual compaction input", async () => {
    const msgs = [
      new HumanMessage("请修改 src/app.ts 并运行单测"),
      new AIMessage({
        content: "",
        tool_calls: [
          {
            id: "tc_edit",
            name: "edit_file",
            args: { file_path: "/src/app.ts", old_string: "foo", new_string: "bar" }
          },
          {
            id: "tc_exec",
            name: "execute",
            args: { command: "pnpm test src/app.test.ts" }
          }
        ]
      }),
      new ToolMessage({
        tool_call_id: "tc_edit",
        name: "edit_file",
        content: "Updated /src/app.ts"
      })
    ];

    const formatted = formatMessagesForCompactionSummary(msgs);
    expect(formatted).toContain("edit_file");
    expect(formatted).toContain("/src/app.ts");
    expect(formatted).toContain("execute");
    expect(formatted).toContain("pnpm test src/app.test.ts");
    expect(formatted).toContain("Tool(edit_file): Updated /src/app.ts");

    let capturedPrompt = "";
    const fakeModel = {
      invoke: vi.fn(async (input: HumanMessage[]) => {
        capturedPrompt = String(input[0]?.content ?? "");
        return new AIMessage("Concise summary with edit_file on /src/app.ts");
      })
    };
    const compacted = await compactConversationMessages({
      messages: msgs,
      model: fakeModel as never
    });
    expect(compacted.compacted).toBe(true);
    expect(capturedPrompt).toContain("edit_file");
    expect(capturedPrompt).toContain("/src/app.ts");
    expect(capturedPrompt).toContain("pnpm test src/app.test.ts");
  });

  it("enforces mutex lock, clientId control, workspaceRoot settings, activeAgents isolation, and checkpoint.recorded in compactSession", async () => {
    const checkpointer = new MemorySaver();
    const baseDriver = createInMemoryDriver();
    const loadedMcpRoots: string[] = [];
    const driver: IHarnessDriver = {
      ...baseDriver,
      persistence: {
        ...baseDriver.persistence,
        checkpointer
      },
      env: {
        ...baseDriver.env,
        loadWorkspaceMcpConfig: async (rootPath) => {
          loadedMcpRoots.push(rootPath);
          return {
            exists: false,
            sourcePath: ".tracking-harness/mcp.json",
            servers: [],
            issues: []
          };
        }
      }
    };

    let pauseNextCompact = false;
    let enteredCompactInvoke!: () => void;
    let releaseCompactInvoke!: () => void;
    let compactEnteredPromise = new Promise<void>((r) => {
      enteredCompactInvoke = r;
    });
    let compactGatePromise = new Promise<void>((r) => {
      releaseCompactInvoke = r;
    });

    class SlowCompactionMockModel extends DeterministicMockChatModel {
      override bindTools(...args: Parameters<DeterministicMockChatModel["bindTools"]>) {
        const bound = super.bindTools(...args);
        const clone = new SlowCompactionMockModel({ modelName: this.modelName });
        Object.assign(clone, bound);
        return clone;
      }

      override async _generate(
        messages: Parameters<DeterministicMockChatModel["_generate"]>[0],
        options: Parameters<DeterministicMockChatModel["_generate"]>[1],
        runManager?: Parameters<DeterministicMockChatModel["_generate"]>[2]
      ) {
        const text = messages.map((m) => String(m.content)).join("\n");
        if (pauseNextCompact && text.includes("[Tracking Harness Manual Compaction]")) {
          pauseNextCompact = false;
          enteredCompactInvoke();
          await compactGatePromise;
        }
        return super._generate(messages, options, runManager);
      }
    }

    const engine = new HarnessEngine({
      driver,
      modelFactoryOptions: {
        mockModelFactory: (cfg) => new SlowCompactionMockModel({ modelName: cfg.model })
      }
    });
    await enableMockProviderAndModel(engine);
    await engine.updateSettings({
      worktreePreferences: { defaultAllowRemoteControl: false }
    });

    const customRoot = "/custom-worktree-root-674";
    const session = await engine.createSession({
      title: "Compact Guard Session",
      workspaceRoot: customRoot
    });

    // 首轮由 client-a 发送，锁定控制权且 allowRemoteControl=false
    await engine.sendMessage({
      sessionId: session.id,
      content: "Turn 1 context payload ".repeat(20),
      clientId: "client-a",
      deviceLabel: "Desktop A"
    });
    await waitForStatus(engine, session.id, "idle", 10_000);

    // 1. 非控权客户端调用 compactSession 必须被拒绝
    await expect(
      engine.compactSession({
        sessionId: session.id,
        clientId: "client-b",
        deviceLabel: "Browser B"
      })
    ).rejects.toThrow(/未开启远程接管|正由其他设备控制/);

    // 记录当前缓存的 activeAgents 实例，验证 compactSession 不会覆写它
    const activeAgentsMap = (engine as unknown as { activeAgents: Map<string, unknown> }).activeAgents;
    const prevActiveAgent = activeAgentsMap.get(session.id);
    expect(prevActiveAgent).toBeDefined();

    // 2. 启动耗时手动压缩，验证期间互斥锁生效（拦截并发 sendMessage 与重复 compactSession）
    loadedMcpRoots.length = 0;
    pauseNextCompact = true;
    const compactPromise = engine.compactSession({
      sessionId: session.id,
      clientId: "client-a",
      focus: "KeepTurn1Decision"
    });

    await compactEnteredPromise;
    expect(engine.hasInFlightExecution()).toBe(true);

    // 并发 sendMessage 必须被互斥锁拦截
    await expect(
      engine.sendMessage({
        sessionId: session.id,
        content: "Concurrent turn during compact",
        clientId: "client-a"
      })
    ).rejects.toThrow(/仍在运行/);

    // 并发第二次 compactSession 必须被互斥锁拦截
    await expect(
      engine.compactSession({
        sessionId: session.id,
        clientId: "client-a"
      })
    ).rejects.toThrow(/Cannot compact session while a turn is in progress/);

    releaseCompactInvoke();
    const compactRes = await compactPromise;
    expect(compactRes.compacted).toBe(true);
    expect(engine.hasInFlightExecution()).toBe(false);

    // 3. 验证 getRawSettings 传入了 session.workspaceRoot
    expect(loadedMcpRoots).toContain(customRoot);

    // 4. 验证 activeAgents 未被临时压缩 agent 覆写
    expect(activeAgentsMap.get(session.id)).toBe(prevActiveAgent);

    // 5. 验证写回检查点后同步发射了 checkpoint.recorded 事件
    const detail = await engine.getSessionDetail(session.id);
    const compactEvents = detail.events.filter(
      (e) => e.event.type === "context.compacted" && e.event.trigger === "manual"
    );
    expect(compactEvents).toHaveLength(1);
    const compactSeq = compactEvents[0]!.seq;
    const postCompactCheckpoint = detail.events.find(
      (e) => e.seq > compactSeq && e.event.type === "checkpoint.recorded"
    );
    expect(postCompactCheckpoint).toBeDefined();
    if (postCompactCheckpoint?.event.type === "checkpoint.recorded") {
      expect(postCompactCheckpoint.event.checkpointId).toBeTruthy();
      expect(postCompactCheckpoint.event.messageCount).toBe(1);
    }

    // 6. 验证写回前复核 deletedSessionIds：若压缩期间会话被删除，不得落盘或广播事件
    const doomedSession = await engine.createSession({ title: "Doomed Compact Session" });
    await engine.sendMessage({
      sessionId: doomedSession.id,
      content: "Doomed turn message ".repeat(15)
    });
    await waitForStatus(engine, doomedSession.id, "idle", 10_000);

    compactEnteredPromise = new Promise<void>((r) => {
      enteredCompactInvoke = r;
    });
    compactGatePromise = new Promise<void>((r) => {
      releaseCompactInvoke = r;
    });
    pauseNextCompact = true;
    const doomedCompactPromise = engine.compactSession({ sessionId: doomedSession.id });
    await compactEnteredPromise;

    await engine.deleteSession(doomedSession.id);
    releaseCompactInvoke();

    await expect(doomedCompactPromise).rejects.toThrow(/Session not found/);
    expect(engine.hasInFlightExecution()).toBe(false);

    // 7. 验证写回前复核状态版本：若压缩等待期间检查点或历史推进，拒绝覆盖较新的检查点
    const raceSession = await engine.createSession({ title: "Checkpoint Race Session" });
    await engine.sendMessage({
      sessionId: raceSession.id,
      content: "Initial turn before compact race ".repeat(15)
    });
    await waitForStatus(engine, raceSession.id, "idle", 10_000);

    compactEnteredPromise = new Promise<void>((r) => {
      enteredCompactInvoke = r;
    });
    compactGatePromise = new Promise<void>((r) => {
      releaseCompactInvoke = r;
    });
    pauseNextCompact = true;
    const raceCompactPromise = engine.compactSession({ sessionId: raceSession.id });
    await compactEnteredPromise;

    // 模拟压缩耗时期间出现了新的对话事件（状态版本推进）
    await driver.persistence.events.append(raceSession.id, "run_concurrent", {
      type: "message.user",
      messageId: "msg_concurrent_race",
      content: "Brand new concurrent user turn",
      attachments: []
    });
    releaseCompactInvoke();

    await expect(raceCompactPromise).rejects.toThrow(/状态变更|过期/);
    const afterRaceTuple = await checkpointer.getTuple({
      configurable: { thread_id: raceSession.id, checkpoint_ns: "" }
    });
    const afterRaceMsgs = Array.isArray(afterRaceTuple?.checkpoint.channel_values?.messages)
      ? (afterRaceTuple!.checkpoint.channel_values.messages as Array<{ content?: unknown }>)
      : [];
    expect(
      afterRaceMsgs.some((m) => String(m.content).includes("Initial turn before compact race"))
    ).toBe(true);
    expect(engine.hasInFlightExecution()).toBe(false);
  }, 20_000);
});
