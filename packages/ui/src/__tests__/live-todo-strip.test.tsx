// @vitest-environment happy-dom
import React from "react";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { HarnessEventEnvelope, SessionSummary } from "@tracking-harness/protocol";
import { LiveTodoStrip } from "../components/ChatThread.js";
import { useHarnessStore } from "../store/useHarnessStore.js";

/**
 * 待办清单组件（LiveTodoStrip）状态渲染、默认收起与事件流实时同步测试。
 * @author ding.shichen
 */

function makeDirectSession(status: SessionSummary["status"], id = "sess-todo-ui"): SessionSummary {
  const now = new Date().toISOString();
  return {
    id,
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

  it("defaults to collapsed without engine plan heading, spins in_progress indicator only while running, and expands on demand (#384)", () => {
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
    const region = screen.getByRole("region", { name: "待办清单" });
    expect(region).toBeTruthy();
    expect(screen.queryByRole("region", { name: "实时执行计划" })).toBeNull();
    expect(screen.queryByText(/实时执行计划/)).toBeNull();
    expect(screen.queryByText(/已完成\s*0\/3/)).toBeNull();
    expect(screen.getByText("定位长期记忆入口")).toBeTruthy();
    expect(screen.getByText("0/3")).toBeTruthy();
    // 默认收起，不展示常驻待办看板
    expect(container.querySelector("[data-todo-list]")).toBeNull();
    expect(container.querySelector('[data-todo-spinner="active"]')).not.toBeNull();
    expect(container.querySelector('[data-todo-spinner="paused"]')).toBeNull();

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

    // 点击展开后可见完整清单与已取消项划线，再次点击可收起
    fireEvent.click(screen.getByRole("button", { name: "展开待办清单" }));
    expect(container.querySelector("[data-todo-list]")).not.toBeNull();
    expect(container.querySelector('[data-todo-status="cancelled"] span')?.className).toContain(
      "line-through"
    );
    fireEvent.click(screen.getByRole("button", { name: "收起待办清单" }));
    expect(container.querySelector("[data-todo-list]")).toBeNull();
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
    expect(screen.queryByRole("region", { name: "待办清单" })).toBeNull();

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
    expect(screen.getByText("0/3")).toBeTruthy();
    expect(screen.getByText("定位长期记忆入口")).toBeTruthy();
    expect(container.querySelector('[data-todo-spinner="active"]')).not.toBeNull();

    act(() => {
      useHarnessStore.getState().applyEventEnvelope(makeTodoEnv(2, ["completed", "in_progress", "pending"]));
    });
    expect(screen.getByText("1/3")).toBeTruthy();
    expect(screen.getByText("追踪上下文注入路径")).toBeTruthy();

    act(() => {
      useHarnessStore.getState().applyEventEnvelope(makeTodoEnv(3, ["completed", "completed", "completed"]));
      useHarnessStore.setState({ activeSessionStatus: "idle" });
    });
    expect(screen.getByText("3/3")).toBeTruthy();
    expect(container.querySelector('[data-todo-spinner="active"]')).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "展开待办清单" }));
    expect(container.querySelectorAll('[data-todo-status="completed"]')).toHaveLength(3);
  });
});
