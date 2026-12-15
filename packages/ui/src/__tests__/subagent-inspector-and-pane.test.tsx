// @vitest-environment happy-dom
import React from "react";
import { describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import type { HarnessEventEnvelope, SessionSummary } from "@tracking-harness/protocol";
import type { IPlatformBridge } from "../bridge/platform-bridge.js";
import { RightInspector } from "../components/RightInspector.js";
import { SubagentInspectorPane } from "../components/SubagentInspectorPane.js";
import { ToolCallCapsule } from "../components/chat-thread/ToolCallCapsule.js";
import { buildMessagesFromEvents } from "../store/helpers/history-event-replay.js";
import {
  resolveActiveExpandedPane,
  resolveRightPaneVisibility,
  useHarnessStore
} from "../store/useHarnessStore.js";
import { registerUiWorkbenchHooks, selectCustomSelectOption } from "./helpers/ui-test-helpers.js";

registerUiWorkbenchHooks();

const mockBridge: IPlatformBridge = {
  isDesktop: false,
  platform: "web",
  defaultServerUrl: "http://127.0.0.1:14310"
};

function makeSession(id = "sess-sub-1"): SessionSummary {
  const now = "2026-12-15T09:00:00.000Z";
  return {
    id,
    title: "子代理联动测试会话",
    workspaceRoot: "/workspace/demo",
    modelId: "prov-mock::mock-agent",
    permissionMode: "auto",
    status: "running",
    createdAt: now,
    updatedAt: now,
    lastSeq: 0
  };
}

function makeSubagentEvents(sessionId = "sess-sub-1"): HarnessEventEnvelope[] {
  return [
    {
      seq: 1,
      sessionId,
      runId: "run-1",
      timestamp: "2026-12-15T09:00:00.000Z",
      event: { type: "message.user", messageId: "u-1", content: "分析项目架构并审查差异", attachments: [] }
    },
    {
      seq: 2,
      sessionId,
      runId: "run-1",
      timestamp: "2026-12-15T09:00:01.000Z",
      event: {
        type: "tool.started",
        toolCallId: "tc_task_explore",
        toolName: "task",
        args: {
          subagent_type: "explore",
          description: "探索右侧边栏与事件归约",
          prompt: "请定位 RightInspector 与事件流归约核心文件"
        },
        category: "subagent",
        messageId: "ast-1",
        segmentIndex: 0
      }
    },
    {
      seq: 3,
      sessionId,
      runId: "run-1",
      timestamp: "2026-12-15T09:00:01.500Z",
      event: {
        type: "subagent.delta",
        parentToolCallId: "tc_task_explore",
        channel: "reasoning",
        delta: "先用 grep 查找 RightInspector 的定义。",
        messageId: "ast-1",
        stepKey: "step-1"
      }
    },
    {
      seq: 4,
      sessionId,
      runId: "run-1",
      timestamp: "2026-12-15T09:00:02.000Z",
      event: {
        type: "tool.started",
        toolCallId: "tc_sub_grep_1",
        toolName: "grep",
        args: { pattern: "RightInspector" },
        category: "filesystem",
        messageId: "ast-1",
        parentToolCallId: "tc_task_explore"
      }
    },
    {
      seq: 5,
      sessionId,
      runId: "run-1",
      timestamp: "2026-12-15T09:00:02.600Z",
      event: {
        type: "tool.completed",
        toolCallId: "tc_sub_grep_1",
        toolName: "grep",
        args: { pattern: "RightInspector" },
        result: "packages/ui/src/components/RightInspector.tsx:137",
        durationMs: 600,
        isError: false,
        messageId: "ast-1",
        parentToolCallId: "tc_task_explore"
      }
    },
    {
      seq: 6,
      sessionId,
      runId: "run-1",
      timestamp: "2026-12-15T09:00:03.000Z",
      event: {
        type: "tool.started",
        toolCallId: "tc_task_review",
        toolName: "task",
        args: {
          subagent_type: "code-reviewer",
          description: "审查协议变更兼容性",
          prompt: "检查 events.ts 新增事件的向后兼容性"
        },
        category: "subagent",
        messageId: "ast-1",
        segmentIndex: 0
      }
    },
    {
      seq: 7,
      sessionId,
      runId: "run-1",
      timestamp: "2026-12-15T09:00:03.500Z",
      event: {
        type: "tool.started",
        toolCallId: "tc_sub_read_2",
        toolName: "read_file",
        args: { file_path: "/packages/protocol/src/events.ts" },
        category: "filesystem",
        messageId: "ast-1",
        parentToolCallId: "tc_task_review"
      }
    }
  ];
}

describe("Subagent inspector section, detail pane & event reduction", () => {
  it("hides subagents section until a task subagent is invoked, then shows live status and suppresses child tools from main message", () => {
    const session = makeSession();
    useHarnessStore.setState({
      sessions: [session],
      activeSessionId: session.id,
      activeSessionStatus: "running",
      rightInspectorOpen: true,
      messages: [],
      subagentRuns: [],
      activeEvents: [],
      lastSeenSeq: 0,
      openPanels: [],
      activeSubagentId: null
    });

    render(<RightInspector platformBridge={mockBridge} />);

    // 渐进式披露：无子代理时右侧检查器不出现空栏目
    expect(screen.queryByTestId("inspector-subagents-section")).toBeNull();
    expect(screen.queryByTestId("inspector-toggle-subagent-btn")).toBeNull();

    // 实时推送并行两个子代理的事件流
    const events = makeSubagentEvents(session.id);
    act(() => {
      for (const env of events) {
        useHarnessStore.getState().applyEventEnvelope(env);
      }
    });

    // 右侧边栏自动展示「子代理」栏目并统计运行数
    const section = screen.getByTestId("inspector-subagents-section");
    expect(screen.getByTestId("inspector-subagents-count").textContent).toBe("2 运行中");
    expect(screen.getByTestId("inspector-toggle-subagent-btn")).toBeTruthy();

    const exploreItem = within(section).getByTestId("inspector-subagent-item-tc_task_explore");
    const reviewItem = within(section).getByTestId("inspector-subagent-item-tc_task_review");
    expect(exploreItem.textContent).toContain("探索右侧边栏与事件归约");
    expect(exploreItem.textContent).toContain("代码探索");
    expect(reviewItem.textContent).toContain("审查协议变更兼容性");
    expect(reviewItem.textContent).toContain("代码审查");
    expect(reviewItem.textContent).toContain("正在读取 src/events.ts");
    // 不得裸露原始英文枚举
    expect(section.textContent).not.toContain("code-reviewer");
    expect(section.textContent).not.toContain("explore");

    // 主消息只保留顶层 task 工具，子工具（grep / read_file）不平铺进主消息 toolCalls
    const mainAst = useHarnessStore.getState().messages.find((m) => m.role === "assistant");
    expect(mainAst?.toolCalls.map((tc) => tc.toolCallId)).toEqual([
      "tc_task_explore",
      "tc_task_review"
    ]);
  });

  it("opens SubagentInspectorPane on click, renders prompt/reasoning/tool steps/result, supports switching & deduplicating final text", () => {
    const session = makeSession();
    const events: HarnessEventEnvelope[] = [
      ...makeSubagentEvents(session.id),
      {
        seq: 8,
        sessionId: session.id,
        runId: "run-1",
        timestamp: "2026-12-15T09:00:04.000Z",
        event: {
          type: "subagent.delta",
          parentToolCallId: "tc_task_explore",
          channel: "text",
          delta: "已定位 `RightInspector.tsx`，建议在其内部挂载子代理栏目。",
          messageId: "ast-1",
          stepKey: "step-2"
        }
      },
      {
        seq: 9,
        sessionId: session.id,
        runId: "run-1",
        timestamp: "2026-12-15T09:00:04.500Z",
        event: {
          type: "tool.completed",
          toolCallId: "tc_task_explore",
          toolName: "task",
          args: {
            subagent_type: "explore",
            description: "探索右侧边栏与事件归约",
            prompt: "请定位 RightInspector 与事件流归约核心文件"
          },
          result: "已定位 `RightInspector.tsx`，建议在其内部挂载子代理栏目。",
          durationMs: 3500,
          isError: false,
          messageId: "ast-1"
        }
      },
      {
        seq: 10,
        sessionId: session.id,
        runId: "run-1",
        timestamp: "2026-12-15T09:00:05.000Z",
        event: {
          type: "tool.completed",
          toolCallId: "tc_task_review",
          toolName: "task",
          args: {
            subagent_type: "code-reviewer",
            description: "审查协议变更兼容性",
            prompt: "检查 events.ts 新增事件的向后兼容性"
          },
          result: "审查失败：缺少权限字段",
          durationMs: 2000,
          isError: true,
          messageId: "ast-1"
        }
      }
    ];

    const built = buildMessagesFromEvents(events, "idle");
    expect(built.subagentRuns).toHaveLength(2);
    expect(built.subagentRuns[0]!.status).toBe("completed");
    expect(built.subagentRuns[1]!.status).toBe("error");

    useHarnessStore.setState({
      sessions: [{ ...session, status: "idle" }],
      activeSessionId: session.id,
      activeSessionStatus: "idle",
      rightInspectorOpen: true,
      messages: built.messages,
      subagentRuns: built.subagentRuns,
      activeEvents: events,
      lastSeenSeq: 10,
      openPanels: [],
      activeSubagentId: null
    });

    render(
      <div className="flex">
        <SubagentInspectorPane />
        <RightInspector platformBridge={mockBridge} />
      </div>
    );

    // 点击右侧栏第一个子代理条目打开面板并高亮选中
    fireEvent.click(screen.getByTestId("inspector-subagent-item-tc_task_explore"));
    expect(useHarnessStore.getState().openPanels).toContain("subagent");
    expect(useHarnessStore.getState().activeSubagentId).toBe("tc_task_explore");

    const pane = screen.getByTestId("subagent-inspector-pane");
    expect(within(pane).getByTestId("subagent-pane-role-badge").textContent).toBe("代码探索");
    expect(within(pane).getByTestId("subagent-pane-status-badge").textContent).toBe("已完成");
    expect(within(pane).getByTestId("subagent-prompt-card").textContent).toContain(
      "请定位 RightInspector 与事件流归约核心文件"
    );
    expect(within(pane).getByTestId("subagent-reasoning-block").textContent).toContain(
      "先用 grep 查找 RightInspector 的定义"
    );

    // 展开子工具步骤查看参数与可读详情
    const grepStep = within(pane).getByTestId("subagent-tool-step-tc_sub_grep_1");
    expect(grepStep.textContent).toContain('搜索了代码 "RightInspector"');
    fireEvent.click(within(grepStep).getByRole("button"));
    expect(grepStep.textContent).toContain("搜索词：");
    expect(grepStep.textContent).toContain("RightInspector");

    // 末尾与最终返回结果一致的纯文本块已去重，统一展示在「返回结果」卡片中
    expect(within(pane).queryByTestId("subagent-text-block")).toBeNull();
    expect(within(pane).getByTestId("subagent-result-section").textContent).toContain("返回结果");
    expect(within(pane).getByTestId("subagent-result-section").textContent).toContain(
      "RightInspector.tsx"
    );

    // 通过面板顶栏 Select 切换到第二个失败的子代理
    const runSelect = within(pane).getByTestId("subagent-run-select");
    selectCustomSelectOption(runSelect, "tc_task_review");
    expect(useHarnessStore.getState().activeSubagentId).toBe("tc_task_review");
    expect(within(pane).getByTestId("subagent-pane-role-badge").textContent).toBe("代码审查");
    expect(within(pane).getByTestId("subagent-pane-status-badge").textContent).toBe("失败");
    expect(within(pane).getByTestId("subagent-result-section").textContent).toContain(
      "审查失败：缺少权限字段"
    );

    // 验证展开态解析与关闭面板
    const visibility = resolveRightPaneVisibility(useHarnessStore.getState().openPanels, null);
    expect(visibility.showSubagent).toBe(true);
    expect(
      resolveActiveExpandedPane({
        expandedWorkbenchPane: "subagent",
        isImSession: false,
        useImRightPanel: false,
        rightInspectorOpen: true,
        imRightPanelTab: "details",
        hasImLibraryPreview: false,
        hasFilePreview: false,
        visibility,
        hasArtifactContent: false
      })
    ).toBe("subagent");

    fireEvent.click(within(pane).getByTestId("subagent-pane-close-btn"));
    expect(useHarnessStore.getState().openPanels).not.toContain("subagent");
    expect(useHarnessStore.getState().activeSubagentId).toBeNull();
  });

  it("opens SubagentInspectorPane from main chat task ToolCallCapsule and settles running subagents on rewind/abort", () => {
    const session = makeSession();
    const events = makeSubagentEvents(session.id);
    const built = buildMessagesFromEvents(events, "running");

    useHarnessStore.setState({
      sessions: [session],
      activeSessionId: session.id,
      activeSessionStatus: "running",
      messages: built.messages,
      subagentRuns: built.subagentRuns,
      activeEvents: events,
      lastSeenSeq: 7,
      openPanels: [],
      activeSubagentId: null
    });

    render(
      <ToolCallCapsule
        toolCallId="tc_task_explore"
        toolName="task"
        args={{
          subagent_type: "explore",
          description: "探索右侧边栏与事件归约"
        }}
        status={{ type: "running" }}
      />
    );

    expect(screen.getByTestId("task-subagent-step-count").textContent).toBe("1 步");
    fireEvent.click(screen.getByRole("button"));
    fireEvent.click(screen.getByTestId("task-open-subagent-btn-tc_task_explore"));
    expect(useHarnessStore.getState().openPanels).toContain("subagent");
    expect(useHarnessStore.getState().activeSubagentId).toBe("tc_task_explore");

    // 会话中止（paused）后，运行中子代理自动收口为 aborted
    act(() => {
      useHarnessStore.getState().applyEventEnvelope({
        seq: 8,
        sessionId: session.id,
        runId: "abort",
        timestamp: "2026-12-15T09:00:06.000Z",
        event: { type: "session.status", status: "paused", reason: "Aborted by user" }
      });
    });
    expect(useHarnessStore.getState().subagentRuns.every((r) => r.status === "aborted")).toBe(true);

    // 回退到 seq=1（撤销子代理调用），subagentRuns 清空且自动关闭 subagent 面板
    act(() => {
      useHarnessStore.getState().applyEventEnvelope({
        seq: 9,
        sessionId: session.id,
        runId: "rewind",
        timestamp: "2026-12-15T09:00:07.000Z",
        event: { type: "session.rewound", toSeq: 1, restoredFiles: [] }
      });
    });
    expect(useHarnessStore.getState().subagentRuns).toHaveLength(0);
    expect(useHarnessStore.getState().activeSubagentId).toBeNull();
    expect(useHarnessStore.getState().openPanels).not.toContain("subagent");
  });
});
