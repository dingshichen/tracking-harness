// @vitest-environment happy-dom
import React from "react";
import { describe, expect, it, vi } from "vitest";
import { act, render, screen } from "@testing-library/react";
import type { HarnessEventEnvelope, SessionSummary } from "@tracking-harness/protocol";
import { LeftSidebar } from "../components/LeftSidebar.js";
import { ContextMenuProvider } from "../components/ContextMenu.js";
import {
  resolveSessionDisplayStatus,
  useHarnessStore
} from "../store/useHarnessStore.js";
import { registerUiWorkbenchHooks } from "./helpers/ui-test-helpers.js";

registerUiWorkbenchHooks();

function makeSession(
  id: string,
  overrides: Partial<SessionSummary> = {}
): SessionSummary {
  const now = "2026-12-28T02:00:00.000Z";
  return {
    id,
    title: `会话 ${id}`,
    workspaceRoot: "/workspace/demo",
    modelId: "prov-mock::mock-agent",
    permissionMode: "auto",
    status: "idle",
    createdAt: now,
    updatedAt: now,
    lastSeq: 0,
    ...overrides
  };
}

describe("Issue #766: sidebar session status remains running while background tasks are active", () => {
  it("keeps sidebar status badge as '运行中' after main run completes and converges once all background tasks end", () => {
    const sess = makeSession("sess-bg-live", { status: "running" });
    useHarnessStore.setState({
      leftSidebarOpen: true,
      executionMode: "local-daemon",
      connected: true,
      sessions: [sess],
      activeSessionId: sess.id,
      activeSessionStatus: "running",
      backgroundTasks: [],
      lastSeenSeq: 0
    });

    render(
      <ContextMenuProvider>
        <LeftSidebar />
      </ContextMenuProvider>
    );

    expect(screen.getByTestId(`session-status-badge-${sess.id}`).textContent).toBe("运行中");

    // 派生两个后台任务
    act(() => {
      useHarnessStore.getState().applyEventEnvelope({
        seq: 1,
        sessionId: sess.id,
        runId: "bg_1",
        timestamp: "2026-12-28T02:00:01.000Z",
        event: {
          type: "background_task.started",
          task: {
            taskId: "bgt_1",
            sessionId: sess.id,
            kind: "shell",
            label: "任务 1",
            status: "running",
            startedAt: "2026-12-28T02:00:01.000Z",
            totalOutputChars: 0,
            logAvailable: true
          }
        }
      });
      useHarnessStore.getState().applyEventEnvelope({
        seq: 2,
        sessionId: sess.id,
        runId: "bg_2",
        timestamp: "2026-12-28T02:00:02.000Z",
        event: {
          type: "background_task.started",
          task: {
            taskId: "bgt_2",
            sessionId: sess.id,
            kind: "subagent",
            label: "任务 2",
            status: "running",
            startedAt: "2026-12-28T02:00:02.000Z",
            totalOutputChars: 0,
            logAvailable: true
          }
        }
      });
    });

    // 主任务先完成（session.status -> idle），但仍有 2 个后台任务在运行：左侧必须持续显示「运行中」
    act(() => {
      useHarnessStore.getState().applyEventEnvelope({
        seq: 3,
        sessionId: sess.id,
        runId: "run_main",
        timestamp: "2026-12-28T02:00:03.000Z",
        event: { type: "session.status", status: "idle" }
      });
    });

    expect(useHarnessStore.getState().activeSessionStatus).toBe("idle");
    expect(useHarnessStore.getState().sessions[0]?.runningBackgroundTaskCount).toBe(2);
    expect(screen.getByTestId(`session-status-badge-${sess.id}`).textContent).toBe("运行中");

    // 结束第 1 个后台任务，仍有第 2 个运行中 -> 保持「运行中」
    act(() => {
      useHarnessStore.getState().applyEventEnvelope({
        seq: 4,
        sessionId: sess.id,
        runId: "bg_1",
        timestamp: "2026-12-28T02:00:04.000Z",
        event: {
          type: "background_task.completed",
          task: {
            taskId: "bgt_1",
            sessionId: sess.id,
            kind: "shell",
            label: "任务 1",
            status: "completed",
            startedAt: "2026-12-28T02:00:01.000Z",
            endedAt: "2026-12-28T02:00:04.000Z",
            totalOutputChars: 12,
            logAvailable: true
          }
        }
      });
    });
    expect(useHarnessStore.getState().sessions[0]?.runningBackgroundTaskCount).toBe(1);
    expect(screen.getByTestId(`session-status-badge-${sess.id}`).textContent).toBe("运行中");

    // 全部后台任务结束后 -> 状态立即收敛回真实终态（idle），徽章消失不长期卡死
    act(() => {
      useHarnessStore.getState().applyEventEnvelope({
        seq: 5,
        sessionId: sess.id,
        runId: "bg_2",
        timestamp: "2026-12-28T02:00:05.000Z",
        event: {
          type: "background_task.completed",
          task: {
            taskId: "bgt_2",
            sessionId: sess.id,
            kind: "subagent",
            label: "任务 2",
            status: "completed",
            startedAt: "2026-12-28T02:00:02.000Z",
            endedAt: "2026-12-28T02:00:05.000Z",
            totalOutputChars: 20,
            logAvailable: true
          }
        }
      });
    });
    expect(useHarnessStore.getState().sessions[0]?.runningBackgroundTaskCount).toBe(0);
    expect(screen.queryByTestId(`session-status-badge-${sess.id}`)).toBeNull();
  });

  it("preserves running status across session switch, refreshSessions, and selectSession replay", async () => {
    const sessA = makeSession("sess-a", {
      title: "后台会话 A",
      status: "idle",
      runningBackgroundTaskCount: 1
    });
    const sessB = makeSession("sess-b", {
      title: "普通会话 B",
      status: "idle",
      runningBackgroundTaskCount: 0
    });

    const replayEventsWithRunningBg: HarnessEventEnvelope[] = [
      {
        seq: 1,
        sessionId: sessA.id,
        runId: "bg_a",
        timestamp: "2026-12-28T02:00:01.000Z",
        event: {
          type: "background_task.started",
          task: {
            taskId: "bgt_a",
            sessionId: sessA.id,
            kind: "shell",
            label: "编译任务",
            status: "running",
            startedAt: "2026-12-28T02:00:01.000Z",
            totalOutputChars: 0,
            logAvailable: true
          }
        }
      },
      {
        seq: 2,
        sessionId: sessA.id,
        runId: "run_a",
        timestamp: "2026-12-28T02:00:02.000Z",
        event: { type: "session.status", status: "idle" }
      }
    ];

    let serverRunningCount = 1;
    const mockClient = {
      getBaseUrl: () => "http://127.0.0.1:14310",
      subscribe: vi.fn(() => () => {}),
      call: vi.fn(async (method: string, params?: { sessionId?: string }) => {
        if (method === "session.list") {
          return [
            { ...sessA, runningBackgroundTaskCount: serverRunningCount },
            sessB
          ];
        }
        if (method === "session.get") {
          const id = params?.sessionId ?? sessA.id;
          if (id === sessA.id) {
            return {
              session: { ...sessA, runningBackgroundTaskCount: serverRunningCount },
              events: replayEventsWithRunningBg,
              todos: [],
              diffs: [],
              artifacts: []
            };
          }
          return {
            session: sessB,
            events: [],
            todos: [],
            diffs: [],
            artifacts: []
          };
        }
        if (method === "backgroundTask.list") {
          return serverRunningCount > 0
            ? [
                {
                  taskId: "bgt_a",
                  sessionId: sessA.id,
                  kind: "shell",
                  label: "编译任务",
                  status: "running",
                  startedAt: "2026-12-28T02:00:01.000Z",
                  totalOutputChars: 0,
                  logAvailable: true
                }
              ]
            : [];
        }
        return [];
      })
    };

    useHarnessStore.setState({
      client: mockClient as never,
      leftSidebarOpen: true,
      executionMode: "local-daemon",
      connected: true,
      sessions: [sessA, sessB],
      activeSessionId: sessB.id,
      activeSessionStatus: "idle",
      backgroundTasks: []
    });

    render(
      <ContextMenuProvider>
        <LeftSidebar />
      </ContextMenuProvider>
    );

    // 处于会话 B 时，非激活的会话 A 仍显示「运行中」
    expect(screen.getByTestId("session-status-badge-sess-a").textContent).toBe("运行中");
    expect(screen.queryByTestId("session-status-badge-sess-b")).toBeNull();

    // 切回会话 A 进行事件回放后，仍持续显示「运行中」
    await act(async () => {
      await useHarnessStore.getState().selectSession(sessA.id, false);
    });
    expect(screen.getByTestId("session-status-badge-sess-a").textContent).toBe("运行中");
    expect(useHarnessStore.getState().backgroundTasks[0]?.status).toBe("running");

    // 模拟服务端后台任务已结束（或服务重启）后刷新/重选：立即收敛，不再卡在「运行中」
    serverRunningCount = 0;
    await act(async () => {
      await useHarnessStore.getState().selectSession(sessA.id, false);
    });
    expect(screen.queryByTestId("session-status-badge-sess-a")).toBeNull();
    expect(useHarnessStore.getState().backgroundTasks[0]?.status).toBe("stopped");
    expect(
      resolveSessionDisplayStatus(
        { id: sessA.id, status: "awaiting_approval", runningBackgroundTaskCount: 1 },
        sessA.id,
        []
      )
    ).toBe("awaiting_approval");
  });
});
