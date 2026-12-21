// @vitest-environment happy-dom
import React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import type {
  HarnessEventEnvelope,
  HarnessSettings,
  SessionSummary,
  TraceRunSummary
} from "@tracking-harness/protocol";
import { createBrowserPlatformBridge } from "../bridge/platform-bridge.js";
import {
  AgentActivityBar,
  extractLatestThinkingPreview,
  normalizeReasoningMarkdown
} from "../components/AgentActivityBar.js";
import { WorkbenchLayout } from "../components/WorkbenchLayout.js";
import { buildMessagesFromEvents } from "../store/helpers/history-event-replay.js";
import {
  appendReasoningToSegments,
  appendToolToSegments,
  joinReasoningDelta
} from "../store/helpers/message-segment-reducers.js";
import {
  useHarnessStore,
  type UiChatMessage,
  type UiTimelineSegment,
  type UiToolCallRecord
} from "../store/useHarnessStore.js";
import { registerUiWorkbenchHooks } from "./helpers/ui-test-helpers.js";

registerUiWorkbenchHooks();

function makeSettings(): HarnessSettings {
  return {
    activeModelId: "mock-model",
    providers: [],
    models: [
      {
        id: "mock-model",
        provider: "mock",
        model: "mock-agent",
        label: "Mock Agent",
        enabled: true,
        reasoningEffort: "medium",
        contextWindowTokens: 128_000,
        maxOutputTokens: 4_096,
        temperature: 0.2,
        fallbackModels: []
      }
    ],
    systemInstructions: "",
    permissionMode: "auto",
    toolPermissionRules: { allow: [], ask: [], deny: [] },
    autocompactThresholdRatio: 0.82,
    autocompactBufferRatio: 0.15,
    mcpServers: [],
    plugins: [],
    disabledSkillIds: [],
    disabledMemoryPaths: [],
    activeGatewayId: "local-daemon",
    gateways: [],
    tracePolicy: {
      enabled: false,
      autoResetHours: 24,
      maxStorageMb: 100,
      maxPayloadChars: 131_072,
      echoDetailToStdout: false
    }
  };
}

function makeSession(overrides: Partial<SessionSummary> = {}): SessionSummary {
  const ts = "2026-12-09T10:00:00.000Z";
  return {
    id: "sess-489",
    title: "Issue 489 会话",
    kind: "direct",
    workspaceRoot: "/workspace",
    status: "idle",
    modelId: "mock-model",
    permissionMode: "auto",
    createdAt: ts,
    updatedAt: ts,
    lastSeq: 0,
    ...overrides
  };
}

function makeMsg(
  partial: Omit<UiChatMessage, "toolCalls" | "diffs" | "artifacts"> &
    Partial<Pick<UiChatMessage, "toolCalls" | "diffs" | "artifacts">>
): UiChatMessage {
  return {
    toolCalls: [],
    diffs: [],
    artifacts: [],
    ...partial
  };
}

describe("思考原文 Markdown 规范化与分段归约 (#489)", () => {
  afterEach(() => {
    useHarnessStore.setState({
      viewDensity: "normal",
      messages: [],
      traceRuns: [],
      activeSessionId: null,
      activeSessionStatus: "idle"
    });
  });

  it("normalizeReasoningMarkdown 拆开相邻粘连小节 **** 与紧贴句末的加粗标题，同时保护代码块与路径 glob", () => {
    const glued =
      "**检查协议层定义**\n确认 `reasoning.delta` 逻辑。**定位渲染入口****核对抽屉样式**\n展开后可读。";
    expect(normalizeReasoningMarkdown(glued)).toBe(
      "**检查协议层定义**\n确认 `reasoning.delta` 逻辑。\n\n**定位渲染入口**\n\n**核对抽屉样式**\n展开后可读。"
    );

    // 三连及以上小节粘连全部拆开
    expect(normalizeReasoningMarkdown("**小节一****小节二****小节三**")).toBe(
      "**小节一**\n\n**小节二**\n\n**小节三**"
    );

    // 句中行内加粗不误拆段
    const inlineBold = "我先核对 **核心逻辑** 再处理。**独立小节**";
    expect(normalizeReasoningMarkdown(inlineBold)).toBe(
      "我先核对 **核心逻辑** 再处理。\n\n**独立小节**"
    );
    const midSentence = "先看结论。**核心结论**在这里，不应被拆断。";
    expect(normalizeReasoningMarkdown(midSentence)).toBe(midSentence);

    // 行内代码与围栏代码块中的 **** 原样保留
    const withCode = [
      "查看 `**a****b**` 以及 `packages/**/*.ts`。",
      "```md",
      "**围栏内部****保持原样**",
      "```",
      "**外部一****外部二**"
    ].join("\n");
    expect(normalizeReasoningMarkdown(withCode)).toBe(
      [
        "查看 `**a****b**` 以及 `packages/**/*.ts`。",
        "```md",
        "**围栏内部****保持原样**",
        "```",
        "**外部一**\n\n**外部二**"
      ].join("\n")
    );
  });

  it("appendReasoningToSegments 与 joinReasoningDelta 在普通分片、跨工具思考与粘连边界上表现一致", () => {
    const ts = "2026-12-09T10:00:00.000Z";
    // 1. 普通逐词流式分片不断裂
    let segs: UiTimelineSegment[] = appendReasoningToSegments(undefined, "**正在", ts, 0);
    segs = appendReasoningToSegments(segs, "检查", ts, 0);
    segs = appendReasoningToSegments(segs, "协议**", ts, 0);
    // 紧接着流式收到新小节的独立 `**` 与内容时自动换段
    segs = appendReasoningToSegments(segs, "**", ts, 0);
    segs = appendReasoningToSegments(segs, "下一步**", ts, 0);
    expect((segs[0] as Extract<UiTimelineSegment, { kind: "activity" }>).reasoning).toBe(
      "**正在检查协议**\n\n**下一步**"
    );

    // 2. 工具调用前后的多轮思考自动换段；工具先于思考时不加多余前导空行
    let toolSegs: UiTimelineSegment[] = appendReasoningToSegments(
      undefined,
      "Writing requested file at /a.md.",
      ts,
      0
    );
    toolSegs = appendToolToSegments(toolSegs, "tc-1", ts, 0);
    toolSegs = appendReasoningToSegments(toolSegs, "   ", ts, 0);
    toolSegs = appendReasoningToSegments(
      toolSegs,
      "Tool execution completed; synthesizing concise summary.",
      ts,
      0
    );
    expect((toolSegs[0] as Extract<UiTimelineSegment, { kind: "activity" }>).reasoning).toBe(
      "Writing requested file at /a.md.   \n\nTool execution completed; synthesizing concise summary."
    );

    let toolFirstSegs = appendToolToSegments(undefined, "tc-2", ts, 0);
    toolFirstSegs = appendReasoningToSegments(toolFirstSegs, "**仅工具后思考**", ts, 0);
    expect((toolFirstSegs[0] as Extract<UiTimelineSegment, { kind: "activity" }>).reasoning).toBe(
      "**仅工具后思考**"
    );

    // 3. 路径 glob 流式分片不误插换行
    expect(joinReasoningDelta("检查 packages/**", "/*.ts")).toBe("检查 packages/**/*.ts");

    // 4. 实时流与历史回放对粘连小节和跨工具思考产出完全一致的片段
    const events: HarnessEventEnvelope[] = [
      {
        seq: 1,
        sessionId: "sess-489",
        runId: "run-489",
        timestamp: ts,
        event: { type: "message.user", messageId: "u-1", content: "hi", attachments: [] }
      },
      {
        seq: 2,
        sessionId: "sess-489",
        runId: "run-489",
        timestamp: ts,
        event: { type: "reasoning.delta", messageId: "ast-1", delta: "**小节一**", segmentIndex: 0 }
      },
      {
        seq: 3,
        sessionId: "sess-489",
        runId: "run-489",
        timestamp: ts,
        event: {
          type: "tool.started",
          toolCallId: "tc-read",
          toolName: "read_file",
          args: { file_path: "/README.md" },
          category: "filesystem",
          messageId: "ast-1",
          segmentIndex: 0
        }
      },
      {
        seq: 4,
        sessionId: "sess-489",
        runId: "run-489",
        timestamp: ts,
        event: {
          type: "tool.completed",
          toolCallId: "tc-read",
          toolName: "read_file",
          result: "ok",
          durationMs: 20,
          isError: false,
          messageId: "ast-1"
        }
      },
      {
        seq: 5,
        sessionId: "sess-489",
        runId: "run-489",
        timestamp: ts,
        event: {
          type: "reasoning.delta",
          messageId: "ast-1",
          delta: "**小节二****小节三**",
          segmentIndex: 0
        }
      },
      {
        seq: 6,
        sessionId: "sess-489",
        runId: "run-489",
        timestamp: ts,
        event: {
          type: "message.completed",
          messageId: "ast-1",
          content: "完成",
          reasoning: "**小节一****小节二****小节三**"
        }
      }
    ];
    const replayed = buildMessagesFromEvents(events, "idle");
    const replayedAst = replayed.messages.find((m) => m.id === "ast-1");
    const replayedAct = replayedAst?.segments?.find(
      (s): s is Extract<UiTimelineSegment, { kind: "activity" }> => s.kind === "activity"
    );
    expect(replayedAct?.reasoning).toBe("**小节一**\n\n**小节二****小节三**");
  });

  it("展开过程抽屉后渲染 Markdown 分段、加粗小节、列表与行内代码，不露出 ** 或 ****，且保留技术术语与折叠摘要", () => {
    const rawReasoning = [
      "### **总览排查**",
      "**第一小节**",
      "确认 `reasoning.delta`、browser_* 与 packages/**/*.ts、src/*.ts、foo_bar_baz，计算 2 * 3 = 6 与 2 ** 8 = 256。**第二小节****第三小节**",
      "- 检查 *重点* 开关与 ~~旧方案~~",
      "- [x] 已覆盖单测",
      "```ts",
      "const glob = 'packages/**/*.ts';",
      "```",
      "**正在流式输出的小节"
    ].join("\n");

    render(
      <AgentActivityBar
        segmentId="seg_act_0"
        reasoning={rawReasoning}
        toolCalls={[]}
        startedAt="2026-12-09T10:00:00.000Z"
        completedAt="2026-12-09T10:00:02.000Z"
        isSegmentActive={false}
        isAwaitingMessage={false}
        pendingInterrupt={null}
        sessionStatus="idle"
        renderToolCapsule={() => null}
      />
    );

    // 折叠态仍干净，展开抽屉尚未挂载
    expect(screen.getByTestId("agent-activity-label").textContent).toBe("已思考 2.0s");
    expect(screen.queryByTestId("agent-activity-drawer")).toBeNull();

    // 折叠态单行思考摘要辅助函数原逻辑不受影响
    expect(extractLatestThinkingPreview("**定位渲染入口**")).toBe("定位渲染入口");

    // 展开抽屉
    fireEvent.click(screen.getByTestId("agent-activity-toggle"));
    const drawer = screen.getByTestId("agent-activity-drawer");
    const reasoningBox = within(drawer).getByTestId("agent-reasoning-content");

    // 绝不出现 `<pre>`（满足过程抽屉不铺原始 JSON 块的约定）
    expect(drawer.querySelector("pre")).toBeNull();

    // 不露出 `****` 或用于排版格式的 `**`（除了合法算术 `2 ** 8` 与路径 glob `packages/**/*.ts`）
    const renderedText = reasoningBox.textContent ?? "";
    expect(renderedText).not.toContain("****");
    expect(renderedText).not.toContain("###");
    expect(renderedText).not.toContain("正在流式输出的小节**");
    expect(renderedText).not.toContain("**第一小节**");
    expect(renderedText).not.toContain("**第二小节**");
    expect(renderedText).not.toContain("**第三小节**");
    expect(renderedText).not.toContain("**正在流式输出的小节");

    // 独立加粗小节标题与流式未闭合小节都渲染为 `<strong>`
    const strongTexts = Array.from(reasoningBox.querySelectorAll("strong")).map(
      (el) => el.textContent
    );
    expect(strongTexts).toContain("总览排查");
    expect(strongTexts).toContain("第一小节");
    expect(strongTexts).toContain("第二小节");
    expect(strongTexts).toContain("第三小节");
    expect(strongTexts).toContain("正在流式输出的小节");

    // 技术术语原样保留，不被误解析成斜体/粗体
    expect(renderedText).toContain("browser_*");
    expect(renderedText).toContain("packages/**/*.ts");
    expect(renderedText).toContain("src/*.ts");
    expect(renderedText).toContain("foo_bar_baz");
    expect(renderedText).toContain("2 * 3 = 6");
    expect(renderedText).toContain("2 ** 8 = 256");

    // 列表、任务勾选框、斜体、删除线与行内代码正确渲染
    expect(reasoningBox.querySelectorAll("li")).toHaveLength(2);
    expect(reasoningBox.querySelector("em")?.textContent).toBe("重点");
    expect(reasoningBox.querySelector("del")?.textContent).toBe("旧方案");
    expect(reasoningBox.querySelector("code")?.textContent).toBe("reasoning.delta");
  });

  it("在工作台完整上下文中保留工具步骤、失败态与行尾追踪用时，并支持密度切换", () => {
    const toolFailed: UiToolCallRecord = {
      toolCallId: "tc-fail-1",
      toolName: "execute",
      args: { command: "pnpm build" },
      category: "shell",
      result: "Build failed",
      durationMs: 320,
      isError: true,
      status: "complete"
    };
    const session = makeSession();
    const traceRun: TraceRunSummary = {
      runId: "run-489",
      sessionId: session.id,
      traceLevel: "summary",
      status: "completed",
      userPromptPreview: "测试过程行",
      startedAt: "2026-12-09T10:00:00.000Z",
      completedAt: "2026-12-09T10:00:05.000Z",
      totalDurationMs: 5_000,
      activeDurationMs: 5_000,
      waitDurationMs: 0,
      llmCallCount: 1,
      llmDurationMs: 4_500,
      toolCallCount: 1,
      toolDurationMs: 500,
      payloadBytes: 0
    };

    useHarnessStore.setState({
      client: {
        call: vi.fn(async () => ({ runs: [traceRun] })),
        subscribe: vi.fn(() => () => {}),
        uploadFile: vi.fn(),
        getBaseUrl: () => "http://127.0.0.1:14310"
      } as never,
      init: vi.fn(async () => {}),
      connected: true,
      sessions: [session],
      activeSessionId: session.id,
      activeSessionStatus: "idle",
      viewDensity: "normal",
      settings: makeSettings(),
      traceRuns: [traceRun],
      openPanels: [],
      messages: [
        makeMsg({
          id: "u-489",
          role: "user",
          text: "测试过程行",
          createdAt: "2026-12-09T10:00:00.000Z"
        }),
        makeMsg({
          id: "ast-489",
          role: "assistant",
          runId: "run-489",
          text: "完成。",
          reasoning: "**检查步骤****核对日志**",
          toolCalls: [toolFailed],
          segments: [
            {
              id: "seg_act_0",
              kind: "activity",
              reasoning: "**检查步骤****核对日志**",
              toolCallIds: ["tc-fail-1"],
              startedAt: "2026-12-09T10:00:00.000Z",
              completedAt: "2026-12-09T10:00:05.000Z"
            },
            {
              id: "seg_txt_1",
              kind: "text",
              text: "完成。"
            }
          ],
          createdAt: "2026-12-09T10:00:00.000Z",
          isStreaming: false
        })
      ]
    });

    const bridge = createBrowserPlatformBridge({ isDesktop: false, platform: "web" });
    render(<WorkbenchLayout platformBridge={bridge} />);

    // 1. 失败过程行摘要与行尾追踪用时不受影响
    const bar = screen.getByTestId("agent-activity-bar");
    expect(bar.getAttribute("data-activity-error")).toBe("true");
    expect(within(bar).getByTestId("msg-trace-summary").textContent).toBe("5.00s");

    // 2. 展开后思考小节无 ****，且失败工具步骤仍在抽屉内
    fireEvent.click(within(bar).getByTestId("agent-activity-toggle"));
    const reasoningBox = within(bar).getByTestId("agent-reasoning-content");
    expect(reasoningBox.textContent).not.toContain("****");
    expect(Array.from(reasoningBox.querySelectorAll("strong")).map((el) => el.textContent)).toEqual([
      "检查步骤",
      "核对日志"
    ]);
    expect(bar.querySelector('[data-tool-call-id="tc-fail-1"]')).toBeTruthy();

    // 3. 切换至 summary 密度时保留异常工具步骤但隐藏思考正文，切回 verbose 自动展开并恢复展示
    act(() => {
      useHarnessStore.getState().setViewDensity("summary");
    });
    expect(within(screen.getByTestId("agent-activity-bar")).queryByTestId("agent-reasoning-content")).toBeNull();

    act(() => {
      useHarnessStore.getState().setViewDensity("verbose");
    });
    expect(within(screen.getByTestId("agent-activity-bar")).getByTestId("agent-reasoning-content")).toBeTruthy();
  });

  it("buildMessagesFromEvents 回放数万条 reasoning.delta 保持线性耗时且正确保护未闭合代码块", () => {
    const ts = "2026-12-21T10:00:00.000Z";
    // 1. 围栏代码块内部的相邻 ** 不被误拆段，闭合后恢复正常拆段
    expect(joinReasoningDelta("```md\n**围栏内**", "**不换段**")).toBe(
      "```md\n**围栏内****不换段**"
    );
    expect(joinReasoningDelta("```md\n**围栏内**\n```\n**围栏外**", "**应换段**")).toBe(
      "```md\n**围栏内**\n```\n**围栏外**\n\n**应换段**"
    );

    // 2. 50,000 条细碎 reasoning.delta 在毫秒级内完成回放（防止 O(N²) 回退）
    const events: HarnessEventEnvelope[] = [
      {
        seq: 1,
        sessionId: "sess-perf",
        runId: "run-perf",
        timestamp: ts,
        event: { type: "message.user", messageId: "u-perf", content: "审查问卷", attachments: [] }
      }
    ];
    for (let i = 0; i < 50_000; i += 1) {
      events.push({
        seq: i + 2,
        sessionId: "sess-perf",
        runId: "run-perf",
        timestamp: ts,
        event: {
          type: "reasoning.delta",
          messageId: "ast-perf",
          delta: i % 50 === 0 ? "核对字段\n" : "abcd",
          segmentIndex: 0
        }
      });
    }
    const t0 = performance.now();
    const built = buildMessagesFromEvents(events, "idle");
    const elapsedMs = performance.now() - t0;

    expect(elapsedMs).toBeLessThan(2000);
    const ast = built.messages.find((m) => m.role === "assistant");
    expect(ast?.reasoning?.length).toBeGreaterThan(200_000);
    const actSeg = ast?.segments?.find((s) => s.kind === "activity");
    expect(actSeg?.kind === "activity" ? actSeg.reasoning.length : 0).toBe(ast?.reasoning?.length);
  });
});
