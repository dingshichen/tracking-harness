// @vitest-environment happy-dom
import React from "react";
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { HarnessEventEnvelope, SessionSummary } from "@tracking-harness/protocol";
import { LiveTodoStrip } from "../components/ChatThread.js";
import { useHarnessStore } from "../store/useHarnessStore.js";

/**
 * 实时执行计划组件（LiveTodoStrip）状态渲染与事件流实时同步测试。
 * @author ding.shichen
 */

function makeDirectSession(status: SessionSummary["status"]): SessionSummary {
  const now = new Date().toISOString();
  return {
    id: "sess-todo-ui",
    title: "长期记忆实现审查",
    status,
    permissionMode: "auto",
    workspaceRoot: "/workspace",
    lastSeq: 0,
    createdAt: now,
    updatedAt: now
  };
}

describe("LiveTodoStrip", () => {
  afterEach(() => {
    cleanup();
    useHarnessStore.setState({
      sessions: [],
      activeSessionId: null,
      activeSessionStatus: "idle",
      activeEvents: [],
      todos: [],
      lastSeenSeq: 0
    });
  });

  it("spins in_progress indicator only while session is running and shows paused icon when idle or error", () => {
    const runningSession = makeDirectSession("running");
    useHarnessStore.setState({
      init: vi.fn(async () => {}),
      sessions: [runningSession],
      activeSessionId: runningSession.id,
      activeSessionStatus: "running",
      todos: [
        { id: "todo_0", content: "定位长期记忆入口", status: "in_progress" },
        { id: "todo_1", content: "追踪上下文注入路径", status: "pending" },
        { id: "todo_2", content: "已废弃步骤", status: "cancelled" }
      ]
    });

    const { container } = render(<LiveTodoStrip />);
    expect(screen.getByRole("region", { name: "实时执行计划" })).toBeTruthy();
    expect(screen.getByText("已完成 0/3")).toBeTruthy();
    expect(container.querySelector('[data-todo-spinner="active"]')).not.toBeNull();
    expect(container.querySelector('[data-todo-spinner="paused"]')).toBeNull();
    expect(container.querySelector('[data-todo-status="cancelled"] span')?.className).toContain(
      "line-through"
    );

    // 当会话结束为 idle 或报错 error 时，残留的 in_progress 不再无限旋转
    act(() => {
      useHarnessStore.setState({ activeSessionStatus: "idle" });
    });
    expect(container.querySelector('[data-todo-spinner="active"]')).toBeNull();
    expect(container.querySelector('[data-todo-spinner="paused"]')).not.toBeNull();

    act(() => {
      useHarnessStore.setState({ activeSessionStatus: "error" });
    });
    expect(container.querySelector('[data-todo-spinner="active"]')).toBeNull();
    expect(container.querySelector('[data-todo-spinner="paused"]')).not.toBeNull();
  });

  it("updates progress count and item statuses live when sequential todo.updated events arrive", () => {
    const session = makeDirectSession("running");
    const timestamp = new Date().toISOString();
    useHarnessStore.setState({
      init: vi.fn(async () => {}),
      sessions: [session],
      activeSessionId: session.id,
      activeSessionStatus: "running",
      activeEvents: [],
      todos: [],
      lastSeenSeq: 0
    });

    const { container } = render(<LiveTodoStrip />);
    expect(screen.queryByRole("region", { name: "实时执行计划" })).toBeNull();

    const makeTodoEnv = (
      seq: number,
      statuses: Array<"pending" | "in_progress" | "completed">
    ): HarnessEventEnvelope => ({
      seq,
      sessionId: session.id,
      runId: "run-1",
      timestamp,
      event: {
        type: "todo.updated",
        items: [
          { id: "todo_0", content: "定位长期记忆入口", status: statuses[0]! },
          { id: "todo_1", content: "追踪上下文注入路径", status: statuses[1]! },
          { id: "todo_2", content: "总结实现机制与边界", status: statuses[2]! }
        ]
      }
    });

    act(() => {
      useHarnessStore.getState().applyEventEnvelope(makeTodoEnv(1, ["in_progress", "pending", "pending"]));
    });
    expect(screen.getByText("已完成 0/3")).toBeTruthy();
    expect(container.querySelector('[data-todo-spinner="active"]')).not.toBeNull();

    act(() => {
      useHarnessStore.getState().applyEventEnvelope(makeTodoEnv(2, ["completed", "in_progress", "pending"]));
    });
    expect(screen.getByText("已完成 1/3")).toBeTruthy();

    act(() => {
      useHarnessStore.getState().applyEventEnvelope(makeTodoEnv(3, ["completed", "completed", "completed"]));
      useHarnessStore.setState({ activeSessionStatus: "idle" });
    });
    expect(screen.getByText("已完成 3/3")).toBeTruthy();
    expect(container.querySelectorAll('[data-todo-status="completed"]')).toHaveLength(3);
    expect(container.querySelector('[data-todo-spinner="active"]')).toBeNull();
  });
});
