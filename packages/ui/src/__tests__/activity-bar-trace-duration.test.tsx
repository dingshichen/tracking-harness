// @vitest-environment happy-dom
import React from "react";
import { describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type {
  HarnessSettings,
  SessionSummary,
  TraceRunSummary
} from "@tracking-harness/protocol";
import { createBrowserPlatformBridge } from "../bridge/platform-bridge.js";
import { WorkbenchLayout } from "../components/WorkbenchLayout.js";
import { resolveRunTraceDisplayTarget } from "../components/chat-thread/AssistantMessageRow.js";
import { useHarnessStore, type UiChatMessage } from "../store/useHarnessStore.js";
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
    id: "sess-482",
    title: "Issue 482 会话",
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

function makeTraceRun(overrides: Partial<TraceRunSummary> = {}): TraceRunSummary {
  return {
    runId: "run-482",
    sessionId: "sess-482",
    traceLevel: "summary",
    status: "completed",
    userPromptPreview: "排查构建问题",
    startedAt: "2026-12-09T10:00:00.000Z",
    completedAt: "2026-12-09T10:00:37.700Z",
    totalDurationMs: 37_700,
    activeDurationMs: 37_700,
    waitDurationMs: 0,
    llmCallCount: 2,
    llmDurationMs: 25_000,
    toolCallCount: 1,
    toolDurationMs: 12_700,
    payloadBytes: 0,
    ...overrides
  };
}

function renderWorkbenchWithState(params: {
  session?: SessionSummary;
  messages: UiChatMessage[];
  traceRuns: TraceRunSummary[];
  activeSessionStatus?: SessionSummary["status"];
  viewDensity?: "summary" | "normal" | "verbose";
}) {
  const session = params.session ?? makeSession();
  const call = vi.fn(async (method: string, rpcParams?: Record<string, unknown>) => {
    if (method === "trace.listRuns") {
      return { runs: params.traceRuns };
    }
    if (method === "trace.getRun") {
      const target =
        params.traceRuns.find((r) => r.runId === rpcParams?.runId) ?? params.traceRuns[0];
      return target ? { run: target, spans: [] } : null;
    }
    return {};
  });

  useHarnessStore.setState({
    client: {
      call,
      subscribe: vi.fn(() => () => {}),
      uploadFile: vi.fn(),
      getBaseUrl: () => "http://127.0.0.1:14310"
    } as never,
    init: vi.fn(async () => {}),
    connected: true,
    sessions: [session],
    activeSessionId: session.id,
    activeSessionStatus: params.activeSessionStatus ?? session.status,
    viewDensity: params.viewDensity ?? "normal",
    settings: makeSettings(),
    messages: params.messages,
    traceRuns: params.traceRuns,
    openPanels: []
  });

  const bridge = createBrowserPlatformBridge({ isDesktop: false, platform: "web" });
  const rendered = render(<WorkbenchLayout platformBridge={bridge} />);
  return { ...rendered, call, session };
}

describe("过程行与追踪用时合一展示 (#482)", () => {
  it("进行中子任务回合只渲染一行 loading：左边单转圈 + 当前动作 + 行尾已用时间，下方不出现独立 MessageTraceSummary", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
    try {
      const nowIso = new Date().toISOString();
      const run = makeTraceRun({
        status: "running",
        startedAt: nowIso,
        completedAt: undefined,
        totalDurationMs: 0
      });
      const messages: UiChatMessage[] = [
        makeMsg({
          id: "u-1",
          role: "user",
          text: "请用子任务探索代码结构",
          createdAt: nowIso
        }),
        makeMsg({
          id: "ast-1",
          role: "assistant",
          runId: run.runId,
          text: "",
          isStreaming: true,
          toolCalls: [
            {
              toolCallId: "tc-sub-1",
              toolName: "task",
              args: { description: "探索代码结构" },
              category: "system",
              status: "running"
            }
          ],
          segments: [
            {
              id: "seg-act-1",
              kind: "activity",
              reasoning: "",
              toolCallIds: ["tc-sub-1"],
              startedAt: nowIso
            }
          ],
          createdAt: nowIso
        })
      ];

      const { container, call } = renderWorkbenchWithState({
        session: makeSession({ status: "running" }),
        activeSessionStatus: "running",
        messages,
        traceRuns: [run]
      });

      const bar = screen.getByTestId("agent-activity-bar");
      expect(bar.getAttribute("data-activity-state")).toBe("running");
      expect(within(bar).getByTestId("agent-activity-label").textContent).toBe(
        "正在运行子任务 · 探索代码结构"
      );

      // 同一回合仅一个 loading 转圈，且下方不出现独立的 MessageTraceSummary
      expect(container.querySelectorAll('[class*="animate-spin"]')).toHaveLength(1);
      expect(container.querySelectorAll('[data-trace-placement="standalone"]')).toHaveLength(0);

      const inlineDuration = within(bar).getByTestId("msg-trace-summary");
      expect(inlineDuration.getAttribute("data-trace-placement")).toBe("inline");
      expect(inlineDuration.textContent).toBe("0ms");
      expect(inlineDuration.getAttribute("title")).toBeNull();
      expect(inlineDuration.className).not.toContain("border");
      expect(inlineDuration.textContent).not.toMatch(/推理|工具|点击查看详情/);
      expect(inlineDuration.querySelector("svg")).toBeNull();

      act(() => vi.advanceTimersByTime(1000));
      expect(inlineDuration.textContent).toBe("1.00s");

      // 点击行尾时间打开深度追踪，不展开过程抽屉，也不弹 toast
      fireEvent.click(inlineDuration);
      expect(screen.queryByTestId("agent-activity-drawer")).toBeNull();
      expect(screen.queryByTestId("workbench-toast")).toBeNull();
      expect(call).toHaveBeenCalledWith("trace.getRun", {
        sessionId: "sess-482",
        runId: run.runId
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("回合结束后若过程行仍在，用时并入过程行且不再转圈；纯思考行不重复拼两份时长", async () => {
    const startIso = "2026-12-09T10:00:00.000Z";
    const endIso = "2026-12-09T10:00:02.400Z";
    const run = makeTraceRun({
      status: "completed",
      startedAt: startIso,
      completedAt: endIso,
      totalDurationMs: 2_400
    });
    const messages: UiChatMessage[] = [
      makeMsg({
        id: "u-2",
        role: "user",
        text: "总结一下方案",
        createdAt: startIso
      }),
      makeMsg({
        id: "ast-2",
        role: "assistant",
        runId: run.runId,
        text: "已完成总结。",
        isStreaming: false,
        reasoning: "先梳理核心约束，再给出结论。",
        segments: [
          {
            id: "seg-think",
            kind: "activity",
            reasoning: "先梳理核心约束，再给出结论。",
            toolCallIds: [],
            startedAt: startIso,
            completedAt: endIso
          },
          {
            id: "seg-text",
            kind: "text",
            text: "已完成总结。"
          }
        ],
        createdAt: startIso
      })
    ];

    const { container, call } = renderWorkbenchWithState({
      messages,
      traceRuns: [run]
    });

    const bar = screen.getByTestId("agent-activity-bar");
    expect(bar.getAttribute("data-activity-state")).toBe("complete");
    // 纯思考行并入追踪用时后只保留「已思考」，不重复拼接第二份秒数
    expect(within(bar).getByTestId("agent-activity-label").textContent).toBe("已思考");
    expect(container.querySelectorAll('[class*="animate-spin"]')).toHaveLength(0);
    expect(container.querySelectorAll('[data-trace-placement="standalone"]')).toHaveLength(0);

    const inlineDuration = within(bar).getByTestId("msg-trace-summary");
    expect(inlineDuration.getAttribute("data-trace-placement")).toBe("inline");
    expect(inlineDuration.textContent).toBe("2.40s");
    expect(inlineDuration.getAttribute("title")).toBeNull();

    // 点击行尾时间打开深度追踪且不触发展开过程抽屉
    fireEvent.click(inlineDuration);
    await waitFor(() => {
      expect(call).toHaveBeenCalledWith("trace.getRun", {
        sessionId: "sess-482",
        runId: run.runId
      });
      expect(screen.getByTestId("trace-inspector-pane")).toBeTruthy();
    });
    expect(screen.queryByTestId("agent-activity-drawer")).toBeNull();
    expect(screen.queryByTestId("workbench-toast")).toBeNull();

    // 点击过程行左侧按钮仍可独立展开/收起思考抽屉
    fireEvent.click(within(bar).getByTestId("agent-activity-toggle"));
    expect(screen.getByTestId("agent-activity-drawer")).toBeTruthy();
  });

  it("无过程行时：进行中不渲染独立 MessageTraceSummary；结束后才单独留一行安静用时且不转圈", async () => {
    const startIso = "2026-12-09T10:00:00.000Z";
    const runningRun = makeTraceRun({
      status: "running",
      startedAt: startIso,
      completedAt: undefined,
      totalDurationMs: 800
    });
    const streamingMsg: UiChatMessage = makeMsg({
      id: "ast-plain",
      role: "assistant",
      runId: runningRun.runId,
      text: "正在直接输出回答……",
      isStreaming: true,
      segments: [
        {
          id: "seg-plain-txt",
          kind: "text",
          text: "正在直接输出回答……"
        }
      ],
      createdAt: startIso
    });

    const { container, call } = renderWorkbenchWithState({
      session: makeSession({ status: "running" }),
      activeSessionStatus: "running",
      messages: [
        makeMsg({
          id: "u-plain",
          role: "user",
          text: "你好",
          createdAt: startIso
        }),
        streamingMsg
      ],
      traceRuns: [runningRun]
    });

    // 进行中无过程行：不展示独立的 MessageTraceSummary，也不转圈
    expect(screen.queryByTestId("agent-activity-bar")).toBeNull();
    expect(screen.queryByTestId("msg-trace-summary")).toBeNull();
    expect(container.querySelectorAll('[class*="animate-spin"]')).toHaveLength(0);

    // 回合结束后：无过程行时单独留一行安静用时，且不转圈
    const completedRun = makeTraceRun({
      status: "completed",
      startedAt: startIso,
      completedAt: "2026-12-09T10:00:01.350Z",
      totalDurationMs: 1_350
    });
    act(() => {
      useHarnessStore.setState({
        activeSessionStatus: "idle",
        messages: [
          makeMsg({
            id: "u-plain",
            role: "user",
            text: "你好",
            createdAt: startIso
          }),
          {
            ...streamingMsg,
            text: "你好，有什么可以帮你？",
            isStreaming: false,
            segments: [
              {
                id: "seg-plain-txt",
                kind: "text",
                text: "你好，有什么可以帮你？"
              }
            ]
          }
        ],
        traceRuns: [completedRun]
      });
    });

    const standalone = screen.getByTestId("msg-trace-summary");
    expect(standalone.getAttribute("data-trace-placement")).toBe("standalone");
    expect(standalone.textContent).toBe("1.35s");
    expect(standalone.getAttribute("title")).toBeNull();
    expect(standalone.className).not.toContain("border");
    expect(standalone.className).toContain("shrink-0");
    expect(standalone.className).not.toContain("mt-1.5");
    expect(standalone.querySelector("svg")?.getAttribute("class") ?? "").not.toContain(
      "animate-spin"
    );

    // 与复制等操作按钮同一行，且排在最前面常显（不受操作栏 hover 显隐影响）
    const footer = screen.getByTestId("assistant-message-footer");
    const actionsBar = within(footer).getByTestId("assistant-message-actions");
    expect(footer.contains(standalone)).toBe(true);
    expect(actionsBar.contains(standalone)).toBe(false);
    expect(actionsBar.className).toContain("opacity-0");
    expect(actionsBar.className).toContain("pointer-events-none");
    expect(actionsBar.className).toContain("group-hover:opacity-100");
    const footerButtons = Array.from(footer.querySelectorAll("button")).map((b) =>
      b.getAttribute("data-testid")
    );
    expect(footerButtons[0]).toBe("msg-trace-summary");
    expect(footerButtons[1]).toBe("msg-action-copy");

    fireEvent.click(standalone);
    await waitFor(() => {
      expect(call).toHaveBeenCalledWith("trace.getRun", {
        sessionId: "sess-482",
        runId: completedRun.runId
      });
      expect(screen.getByTestId("trace-inspector-pane")).toBeTruthy();
    });
    expect(screen.queryByTestId("workbench-toast")).toBeNull();
  });

  it("summary 视图密度下：隐藏过程行后结束态回落为独立安静用时；存在失败工具保留过程行时则并入过程行", () => {
    const startIso = "2026-12-09T10:00:00.000Z";
    const endIso = "2026-12-09T10:00:03.200Z";
    const run = makeTraceRun({
      status: "completed",
      startedAt: startIso,
      completedAt: endIso,
      totalDurationMs: 3_200
    });

    const okMsg: UiChatMessage = makeMsg({
      id: "ast-sum",
      role: "assistant",
      runId: run.runId,
      text: "已完成读取。",
      isStreaming: false,
      toolCalls: [
        {
          toolCallId: "tc-ok",
          toolName: "read_file",
          args: { file_path: "README.md" },
          category: "file",
          status: "complete",
          result: "ok"
        }
      ],
      segments: [
        {
          id: "seg-ok",
          kind: "activity",
          reasoning: "",
          toolCallIds: ["tc-ok"],
          startedAt: startIso,
          completedAt: endIso
        },
        { id: "seg-ok-txt", kind: "text", text: "已完成读取。" }
      ],
      createdAt: startIso
    });

    renderWorkbenchWithState({
      viewDensity: "summary",
      messages: [
        makeMsg({ id: "u-sum", role: "user", text: "读一下 README", createdAt: startIso }),
        okMsg
      ],
      traceRuns: [run]
    });

    // 正常工具在 summary 密度下过程行隐藏 -> 结束后单独留一行安静用时
    expect(screen.queryByTestId("agent-activity-bar")).toBeNull();
    const standalone = screen.getByTestId("msg-trace-summary");
    expect(standalone.getAttribute("data-trace-placement")).toBe("standalone");
    expect(standalone.textContent).toBe("3.20s");

    // 存在失败工具时过程行在 summary 密度下仍保留 -> 用时并入过程行
    act(() => {
      useHarnessStore.setState({
        messages: [
          makeMsg({ id: "u-sum", role: "user", text: "读一下 README", createdAt: startIso }),
          {
            ...okMsg,
            toolCalls: [
              {
                toolCallId: "tc-ok",
                toolName: "read_file",
                args: { file_path: "README.md" },
                category: "file",
                status: "complete",
                isError: true,
                result: "ENOENT"
              }
            ]
          }
        ]
      });
    });

    const bar = screen.getByTestId("agent-activity-bar");
    const inline = within(bar).getByTestId("msg-trace-summary");
    expect(inline.getAttribute("data-trace-placement")).toBe("inline");
    expect(inline.textContent).toBe("3.20s");
    expect(screen.getAllByTestId("msg-trace-summary")).toHaveLength(1);
  });

  it("同一消息含多段过程行时仅并入最后一段，且 IM 会话始终不展示追踪入口", () => {
    const startIso = "2026-12-09T10:00:00.000Z";
    const endIso = "2026-12-09T10:00:05.000Z";
    const run = makeTraceRun({
      status: "completed",
      startedAt: startIso,
      completedAt: endIso,
      totalDurationMs: 5_000
    });

    const multiSegMsg: UiChatMessage = makeMsg({
      id: "ast-multi",
      role: "assistant",
      runId: run.runId,
      text: "第一段\n第二段",
      isStreaming: false,
      toolCalls: [
        {
          toolCallId: "tc-1",
          toolName: "read_file",
          args: { file_path: "a.ts" },
          category: "file",
          status: "complete",
          result: "a"
        },
        {
          toolCallId: "tc-2",
          toolName: "execute",
          args: { command: "pnpm test" },
          category: "shell",
          status: "complete",
          result: "pass"
        }
      ],
      segments: [
        {
          id: "seg-act-first",
          kind: "activity",
          reasoning: "",
          toolCallIds: ["tc-1"],
          startedAt: startIso,
          completedAt: endIso
        },
        { id: "seg-txt-1", kind: "text", text: "第一段" },
        {
          id: "seg-act-last",
          kind: "activity",
          reasoning: "",
          toolCallIds: ["tc-2"],
          startedAt: startIso,
          completedAt: endIso
        },
        { id: "seg-txt-2", kind: "text", text: "第二段" }
      ],
      createdAt: startIso
    });

    const { session } = renderWorkbenchWithState({
      messages: [
        makeMsg({ id: "u-multi", role: "user", text: "检查并测试", createdAt: startIso }),
        multiSegMsg
      ],
      traceRuns: [run]
    });

    const bars = screen.getAllByTestId("agent-activity-bar");
    expect(bars).toHaveLength(2);
    expect(within(bars[0]!).queryByTestId("msg-trace-summary")).toBeNull();
    const lastInline = within(bars[1]!).getByTestId("msg-trace-summary");
    expect(lastInline.getAttribute("data-trace-placement")).toBe("inline");
    expect(lastInline.textContent).toBe("5.00s");
    expect(screen.getAllByTestId("msg-trace-summary")).toHaveLength(1);

    // 切换为 IM Bot 私聊后不展示任何追踪入口
    act(() => {
      useHarnessStore.setState({
        sessions: [{ ...session, kind: "bot_dm", botId: "bot-1" }]
      });
    });
    expect(screen.queryByTestId("msg-trace-summary")).toBeNull();
  });

  it("resolveRunTraceDisplayTarget 正确处理中断未结束与结束态边界", () => {
    const startIso = "2026-12-09T10:00:00.000Z";
    const plainMsg: UiChatMessage = makeMsg({
      id: "ast-int",
      role: "assistant",
      runId: "run-int",
      text: "等待处理",
      isStreaming: false,
      segments: [{ id: "seg-t", kind: "text", text: "等待处理" }],
      createdAt: startIso
    });

    // 无过程行 + interrupted 未结束 -> 不渲染独立行
    expect(
      resolveRunTraceDisplayTarget({
        messages: [plainMsg],
        runId: "run-int",
        traceRun: makeTraceRun({
          runId: "run-int",
          status: "interrupted",
          completedAt: undefined
        }),
        viewDensity: "normal",
        awaitingMessageId: null,
        isImSession: false
      })
    ).toBeNull();

    // 无过程行 + interrupted 已结束 -> 渲染独立安静用时
    expect(
      resolveRunTraceDisplayTarget({
        messages: [plainMsg],
        runId: "run-int",
        traceRun: makeTraceRun({
          runId: "run-int",
          status: "interrupted",
          completedAt: "2026-12-09T10:00:04.000Z",
          totalDurationMs: 4_000
        }),
        viewDensity: "normal",
        awaitingMessageId: null,
        isImSession: false
      })
    ).toEqual({ placement: "standalone", messageId: "ast-int" });
  });
});
