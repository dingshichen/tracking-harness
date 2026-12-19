// @vitest-environment happy-dom
import React from "react";
import { describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import type { HarnessEventEnvelope, SessionSummary } from "@tracking-harness/protocol";
import type { IPlatformBridge } from "../bridge/platform-bridge.js";
import { BackgroundTaskInspectorPane } from "../components/BackgroundTaskInspectorPane.js";
import { RightInspector } from "../components/RightInspector.js";
import { ToolCallCapsule } from "../components/chat-thread/ToolCallCapsule.js";
import { buildMessagesFromEvents } from "../store/helpers/history-event-replay.js";
import { reconcileBackgroundTasksWithLiveSnapshot } from "../store/helpers/background-tasks.js";
import {
  resolveActiveExpandedPane,
  resolveRightPaneVisibility,
  useHarnessStore
} from "../store/useHarnessStore.js";
import { registerUiWorkbenchHooks } from "./helpers/ui-test-helpers.js";

registerUiWorkbenchHooks();

const mockBridge: IPlatformBridge = {
  isDesktop: false,
  platform: "web",
  defaultServerUrl: "http://127.0.0.1:14310"
};

function makeSession(id = "sess-bg-1"): SessionSummary {
  const now = "2026-12-19T05:00:00.000Z";
  return {
    id,
    title: "后台任务观测测试",
    workspaceRoot: "/workspace/demo",
    modelId: "prov-mock::mock-agent",
    permissionMode: "auto",
    status: "idle",
    createdAt: now,
    updatedAt: now,
    lastSeq: 0
  };
}

function makeBgEvents(sessionId = "sess-bg-1"): HarnessEventEnvelope[] {
  return [
    {
      seq: 1,
      sessionId,
      runId: "run-1",
      timestamp: "2026-12-19T05:00:00.000Z",
      event: {
        type: "message.user",
        messageId: "u-1",
        content: "在后台运行构建与测试",
        attachments: []
      }
    },
    {
      seq: 2,
      sessionId,
      runId: "run-1",
      timestamp: "2026-12-19T05:00:01.000Z",
      event: {
        type: "tool.started",
        toolCallId: "tc_exec_bg",
        toolName: "execute",
        args: { command: "pnpm test", run_in_background: true, label: "全量单元测试" },
        category: "shell",
        messageId: "ast-1",
        segmentIndex: 0
      }
    },
    {
      seq: 3,
      sessionId,
      runId: "bg_bgt_1",
      timestamp: "2026-12-19T05:00:01.100Z",
      event: {
        type: "background_task.started",
        task: {
          taskId: "bgt_1",
          sessionId,
          kind: "shell",
          label: "全量单元测试",
          command: "pnpm test",
          toolCallId: "tc_exec_bg",
          status: "running",
          startedAt: "2026-12-19T05:00:01.100Z",
          totalOutputChars: 0,
          logAvailable: true
        }
      }
    },
    {
      seq: 4,
      sessionId,
      runId: "bg_bgt_1",
      timestamp: "2026-12-19T05:00:02.000Z",
      event: {
        type: "background_task.output",
        taskId: "bgt_1",
        stream: "stdout",
        chunk: "RUN v3.2.4\nPASS packages/protocol\n",
        totalOutputChars: 33
      }
    },
    {
      seq: 5,
      sessionId,
      runId: "bg_bgt_2",
      timestamp: "2026-12-19T05:00:02.500Z",
      event: {
        type: "background_task.started",
        task: {
          taskId: "bgt_2",
          sessionId,
          kind: "subagent",
          subagentType: "explore",
          label: "调研后端路由",
          prompt: "查找所有 /rpc 处理函数",
          status: "running",
          startedAt: "2026-12-19T05:00:02.500Z",
          stepCount: 2,
          latestLine: "调用工具 grep",
          totalOutputChars: 0,
          logAvailable: true
        }
      }
    }
  ];
}

describe("RightInspector background tasks monitor & detail pane", () => {
  it("reduces background task events consistently across replay and live streams and reconciles stale running tasks", () => {
    const events = makeBgEvents();
    const built = buildMessagesFromEvents(events, "idle");
    expect(built.backgroundTasks).toHaveLength(2);
    expect(built.backgroundTasks[0]!.taskId).toBe("bgt_1");
    expect(built.backgroundTasks[0]!.streamOutput).toContain("PASS packages/protocol");
    expect(built.backgroundTasks[0]!.latestLine).toBe("PASS packages/protocol");
    expect(built.backgroundTasks[1]!.kind).toBe("subagent");

    // 实时快照中只剩 bgt_1 在运行，bgt_2 应被安全收口为 stopped
    const reconciled = reconcileBackgroundTasksWithLiveSnapshot(built.backgroundTasks, [
      {
        taskId: "bgt_1",
        sessionId: "sess-bg-1",
        kind: "shell",
        label: "全量单元测试",
        status: "running",
        startedAt: "2026-12-19T05:00:01.100Z"
      }
    ]);
    expect(reconciled.find((t) => t.taskId === "bgt_1")?.status).toBe("running");
    expect(reconciled.find((t) => t.taskId === "bgt_2")?.status).toBe("stopped");
  });

  it("progressively discloses BackgroundTaskInspectorSection, supports opening detail pane, loading full logs, and stopping tasks", async () => {
    const sess = makeSession();
    const events = makeBgEvents(sess.id);
    const built = buildMessagesFromEvents(events, "idle");

    const clientCallMock = vi.fn(async (method: string, params?: Record<string, unknown>) => {
      if (method === "backgroundTask.stop") {
        return {
          stopped: true,
          task: {
            ...built.backgroundTasks[0]!,
            status: "stopped",
            endedAt: "2026-12-19T05:00:10.000Z"
          }
        };
      }
      if (method === "backgroundTask.stopAll") {
        return { stoppedCount: 2 };
      }
      if (method === "backgroundTask.readOutput") {
        return {
          taskId: String(params?.taskId ?? "bgt_1"),
          content: "RUN v3.2.4\nPASS packages/protocol\nFULL LOG TAIL\n",
          totalChars: 47,
          startOffset: 0,
          endOffset: 47,
          hasMore: false,
          status: "running"
        };
      }
      if (method === "backgroundTask.list") {
        return [];
      }
      return {};
    });

    // 1) 无后台任务时右侧检查器隐藏「后台任务」栏目与顶栏开关
    useHarnessStore.setState({
      sessions: [sess],
      activeSessionId: sess.id,
      rightInspectorOpen: true,
      backgroundTasks: [],
      openPanels: [],
      client: { call: clientCallMock } as never
    });

    const { rerender } = render(
      <>
        <RightInspector platformBridge={mockBridge} />
        <BackgroundTaskInspectorPane />
      </>
    );
    expect(screen.queryByTestId("inspector-background-tasks-section")).toBeNull();
    expect(screen.queryByTestId("inspector-toggle-background-btn")).toBeNull();

    // 2) 注入 2 个运行中后台任务后自动展开，显示计数角标与「全部停止」
    await act(async () => {
      useHarnessStore.setState({
        backgroundTasks: built.backgroundTasks.map((t, idx) =>
          idx === 0 ? { ...t, truncatedInStream: true } : t
        )
      });
    });
    rerender(
      <>
        <RightInspector platformBridge={mockBridge} />
        <BackgroundTaskInspectorPane />
      </>
    );

    const section = screen.getByTestId("inspector-background-tasks-section");
    expect(within(section).getByTestId("inspector-background-tasks-count").textContent).toBe(
      "2 运行中"
    );
    expect(screen.getByTestId("inspector-background-tasks-stop-all")).toBeTruthy();
    expect(screen.getByTestId("inspector-toggle-background-btn")).toBeTruthy();

    // 3) 点击 bgt_1 打开右侧分屏详情并查看流式输出
    fireEvent.click(screen.getByTestId("inspector-bg-task-open-bgt_1"));
    expect(useHarnessStore.getState().openPanels).toContain("background");
    expect(useHarnessStore.getState().activeBackgroundTaskId).toBe("bgt_1");

    const vis = resolveRightPaneVisibility(useHarnessStore.getState().openPanels, null);
    expect(vis.showBackground).toBe(true);
    expect(
      resolveActiveExpandedPane({
        expandedWorkbenchPane: "background",
        isImSession: false,
        useImRightPanel: false,
        rightInspectorOpen: true,
        imRightPanelTab: "details",
        hasImLibraryPreview: false,
        hasFilePreview: false,
        visibility: vis,
        hasArtifactContent: false
      })
    ).toBe("background");

    // 点击加载完整日志
    const loadFullBtn = screen.getByTestId("bg-pane-load-full-btn");
    await act(async () => {
      fireEvent.click(loadFullBtn);
    });
    expect(clientCallMock).toHaveBeenCalledWith(
      "backgroundTask.readOutput",
      expect.objectContaining({ sessionId: sess.id, taskId: "bgt_1" })
    );
    expect(screen.getByTestId("bg-pane-output-content").textContent).toContain("FULL LOG TAIL");

    // 4) 在右侧栏独立点击单任务停止按钮
    await act(async () => {
      fireEvent.click(screen.getByTestId("inspector-bg-task-stop-bgt_1"));
    });
    expect(clientCallMock).toHaveBeenCalledWith("backgroundTask.stop", {
      sessionId: sess.id,
      taskId: "bgt_1"
    });
    expect(
      useHarnessStore.getState().backgroundTasks.find((t) => t.taskId === "bgt_1")?.status
    ).toBe("stopped");
  });

  it("surfaces a quick jump button on ToolCallCapsule for background execute tool calls", () => {
    const sess = makeSession();
    const built = buildMessagesFromEvents(makeBgEvents(sess.id), "idle");
    useHarnessStore.setState({
      sessions: [sess],
      activeSessionId: sess.id,
      viewDensity: "verbose",
      backgroundTasks: built.backgroundTasks,
      openPanels: []
    });

    render(
      <ToolCallCapsule
        toolCallId="tc_exec_bg"
        toolName="execute"
        args={{ command: "pnpm test", run_in_background: true }}
        result={JSON.stringify({ task_id: "bgt_1", status: "running" })}
        status={{ type: "complete" }}
      />
    );

    // verbose 模式下胶囊已默认展开，可直接点击「查看后台任务」
    const jumpBtn = screen.getByTestId("tool-open-bg-task-btn-tc_exec_bg");
    fireEvent.click(jumpBtn);
    expect(useHarnessStore.getState().openPanels).toContain("background");
    expect(useHarnessStore.getState().activeBackgroundTaskId).toBe("bgt_1");
  });
});
