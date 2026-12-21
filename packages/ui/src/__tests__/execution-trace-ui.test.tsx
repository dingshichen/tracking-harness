// @vitest-environment happy-dom
import React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type {
  HarnessSettings,
  TraceRunSummary,
  TraceSpanPayload,
  TraceSpanSummary
} from "@tracking-harness/protocol";
import { TraceInspectorPane } from "../components/TraceInspectorPane.js";
import { TraceSettingsSection } from "../components/TraceSettingsSection.js";
import { useHarnessStore } from "../store/useHarnessStore.js";
import { formatDurationCompact } from "../utils/labels.js";

it.each([
  [59_949, "59.9s"],
  [59_950, "1m 0s"],
  [119_499, "1m 59s"],
  [119_500, "2m 0s"]
])("正确进位追踪耗时 %i 毫秒", (ms, label) => {
  expect(formatDurationCompact(ms)).toBe(label);
});

function makeTestSettings(traceEnabled = false): HarnessSettings {
  return {
    activeModelId: "m1",
    providers: [],
    models: [],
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
      enabled: traceEnabled,
      autoResetHours: 24,
      maxStorageMb: 100,
      maxPayloadChars: 131_072,
      echoDetailToStdout: false
    }
  };
}

describe("TraceSettingsSection and TraceInspectorPane UI", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("toggles deep trace switch and clears stored trace payloads in TraceSettingsSection", async () => {
    const updateSettings = vi.fn().mockResolvedValue(undefined);
    const loadTraceStorageStats = vi.fn().mockResolvedValue(undefined);
    const clearTracePayloads = vi.fn().mockResolvedValue(undefined);

    useHarnessStore.setState({
      settingsModalOpen: true,
      settings: makeTestSettings(false),
      traceStorageStats: {
        runCount: 4,
        spanCount: 12,
        fullSpanCount: 3,
        payloadBytes: 2 * 1024 * 1024,
        maxStorageBytes: 100 * 1024 * 1024,
        traceLogPath: "/tmp/logs/agent-trace.jsonl"
      },
      updateSettings,
      loadTraceStorageStats,
      clearTracePayloads
    });

    render(<TraceSettingsSection />);
    const traceSection = screen.getByTestId("settings-trace-section");
    expect(screen.getByTestId("trace-mode-badge").textContent).toBe("轻量摘要");
    expect(screen.getByTestId("trace-storage-usage-text").textContent).toContain("2.0 MB");
    // #498: 正文不堆叠模式说明书、开关说明或清理规则旁白
    expect(traceSection.textContent).not.toContain("默认常驻「轻量摘要」");
    expect(traceSection.textContent).not.toContain("记录完整系统提示词");
    expect(traceSection.textContent).not.toContain("同步将完整载荷打印到服务端标准输出");
    expect(traceSection.textContent).not.toContain("超出上限时自动");
    expect(traceSection.textContent).toContain("累计 4 轮执行记录");

    fireEvent.click(screen.getByTestId("trace-full-toggle"));
    await waitFor(() => {
      expect(updateSettings).toHaveBeenCalledWith(
        expect.objectContaining({
          tracePolicy: expect.objectContaining({
            enabled: true
          })
        })
      );
    });

    fireEvent.click(screen.getByTestId("clear-trace-payloads-btn"));
    fireEvent.click(screen.getByTestId("clear-trace-payloads-confirm-btn"));
    await waitFor(() => {
      expect(clearTracePayloads).toHaveBeenCalledTimes(1);
    });
  });

  it("leaves an empty trace body quiet and keeps the trace settings shortcut", () => {
    const openSettings = vi.fn();
    useHarnessStore.setState({ activeSessionId: null, traceRuns: [], openSettings });

    render(<TraceInspectorPane />);

    expect(screen.getByLabelText("执行分析").textContent).not.toMatch(/暂无执行轨迹|发送指令后/);
    fireEvent.click(screen.getByTestId("trace-pane-mode-btn"));
    expect(openSettings).toHaveBeenCalledWith("trace");
  });

  it("omits the span click hint when active run has no spans or is still loading (#511)", () => {
    const emptyRun: TraceRunSummary = {
      runId: "run_empty_511",
      sessionId: "sess_511",
      traceLevel: "summary",
      status: "completed",
      userPromptPreview: "Empty run",
      startedAt: "2026-11-30T10:00:00.000Z",
      completedAt: "2026-11-30T10:00:01.000Z",
      totalDurationMs: 1000,
      activeDurationMs: 1000,
      waitDurationMs: 0,
      llmCallCount: 0,
      llmDurationMs: 0,
      toolCallCount: 0,
      toolDurationMs: 0,
      payloadBytes: 0
    };

    useHarnessStore.setState({
      activeSessionId: "sess_511",
      settings: makeTestSettings(false),
      traceRuns: [emptyRun],
      traceSpansByRunId: { run_empty_511: [] },
      selectedTraceRunId: "run_empty_511",
      traceLoadingRunId: null,
      selectTraceRun: vi.fn().mockResolvedValue(undefined),
      loadTraceRuns: vi.fn().mockResolvedValue(undefined)
    });

    const { rerender } = render(<TraceInspectorPane />);
    expect(screen.getByText("暂无步骤明细")).toBeTruthy();
    expect(screen.queryByText(/点击上方任一执行节点查看详情/)).toBeNull();
    expect(screen.queryByTestId("trace-span-inspector")).toBeNull();

    act(() => {
      useHarnessStore.setState({ traceLoadingRunId: "run_empty_511" });
    });
    rerender(<TraceInspectorPane />);
    expect(screen.getByText("正在加载执行步骤...")).toBeTruthy();
    expect(screen.queryByText(/点击上方任一执行节点查看详情/)).toBeNull();
  });

  it("renders execution waterfall and lazy-loads full prompt details on demand", async () => {
    const run: TraceRunSummary = {
      runId: "run_ui_1",
      sessionId: "sess_ui_1",
      traceLevel: "full",
      status: "completed",
      userPromptPreview: "Analyze build error",
      startedAt: "2026-11-30T10:00:00.000Z",
      completedAt: "2026-11-30T10:00:02.500Z",
      totalDurationMs: 2500,
      activeDurationMs: 2500,
      waitDurationMs: 0,
      llmCallCount: 1,
      llmDurationMs: 1800,
      toolCallCount: 1,
      toolDurationMs: 650,
      usage: {
        inputTokens: 1200,
        outputTokens: 180,
        cachedInputTokens: 400,
        reasoningTokens: 0,
        totalTokens: 1380,
        source: "local_direct"
      },
      payloadBytes: 1024
    };
    const spans: TraceSpanSummary[] = [
      {
        spanId: "spn_llm_1",
        runId: "run_ui_1",
        sessionId: "sess_ui_1",
        seq: 1,
        kind: "llm",
        actor: "root",
        name: "Claude Sonnet",
        stepIndex: 1,
        startedAt: "2026-11-30T10:00:00.050Z",
        durationMs: 1800,
        ttftMs: 320,
        status: "ok",
        hasFullPayload: true,
        payloadBytes: 600,
        llmMeta: {
          messageCount: 3,
          toolDefCount: 2,
          inputCharsEstimate: 850,
          systemPromptChars: 120,
          toolCallNames: ["read_file"]
        }
      },
      {
        spanId: "spn_tool_1",
        runId: "run_ui_1",
        sessionId: "sess_ui_1",
        seq: 2,
        kind: "tool",
        actor: "root",
        name: "read_file",
        startedAt: "2026-11-30T10:00:01.850Z",
        durationMs: 650,
        status: "ok",
        hasFullPayload: true,
        payloadBytes: 424,
        toolMeta: {
          toolCallId: "tc_1",
          category: "filesystem",
          argsBytes: 24,
          resultBytes: 400,
          argsPreview: '{"file_path":"/README.md"}',
          resultPreview: "# Demo",
          isError: false,
          truncated: false
        }
      }
    ];
    const llmPayload: TraceSpanPayload = {
      kind: "llm",
      systemPrompt: "You are Tracking Harness assistant.",
      messages: [
        { index: 0, role: "user", content: "Analyze build error" },
        { index: 1, role: "assistant", content: "Let me check README." }
      ],
      tools: [{ name: "read_file", schemaPreview: "参数: file_path" }],
      responseText: "Checking...",
      truncated: false,
      originalBytes: 300
    };

    const loadTraceSpanPayload = vi.fn(async (spanId: string) => {
      useHarnessStore.setState({ traceLoadingSpanId: spanId });
      return null;
    });

    useHarnessStore.setState({
      activeSessionId: "sess_ui_1",
      settings: makeTestSettings(true),
      traceRuns: [run],
      traceSpansByRunId: { run_ui_1: spans },
      tracePayloadsBySpanId: {},
      selectedTraceRunId: "run_ui_1",
      traceLoadingRunId: null,
      traceLoadingSpanId: null,
      loadTraceSpanPayload,
      selectTraceRun: vi.fn().mockResolvedValue(undefined),
      loadTraceRuns: vi.fn().mockResolvedValue(undefined),
      togglePanel: vi.fn(),
      openSettings: vi.fn(),
      showToast: vi.fn()
    });

    render(<TraceInspectorPane />);

    expect(screen.getByTestId("trace-pane-title").textContent).toBe("执行分析");
    expect(screen.getByTestId("trace-waterfall-list").textContent).toContain("第 1 步 · Claude Sonnet");
    expect(screen.getByTestId("trace-waterfall-list").textContent).toContain("read_file");

    fireEvent.click(screen.getByTestId("trace-tab-prompt"));
    expect(loadTraceSpanPayload).toHaveBeenCalledWith("spn_llm_1");
    expect(screen.getByRole("status", { name: "加载中" }).textContent).toBe("");
    act(() => useHarnessStore.setState({
      traceLoadingSpanId: null,
      tracePayloadsBySpanId: { spn_llm_1: llmPayload }
    }));
    await waitFor(() => {
      expect(screen.getByTestId("trace-full-prompt-view")).toBeTruthy();
      expect(screen.getByTestId("trace-full-prompt-view").textContent).toContain(
        "You are Tracking Harness assistant."
      );
      expect(screen.getByTestId("trace-full-prompt-view").textContent).toContain(
        "可用工具定义 (1)"
      );
    });
  });
});
