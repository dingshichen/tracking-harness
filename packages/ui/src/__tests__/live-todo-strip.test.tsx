// @vitest-environment happy-dom
import React from "react";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { AssistantRuntimeProvider } from "@assistant-ui/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { HarnessEventEnvelope, SessionSummary } from "@tracking-harness/protocol";
import { ChatThread, InlineTodoCard } from "../components/ChatThread.js";
import { useHarnessRuntime } from "../runtime/useHarnessRuntime.js";
import { createBrowserPlatformBridge } from "../bridge/platform-bridge.js";
import { useHarnessStore } from "../store/useHarnessStore.js";
import { buildMessagesFromEvents } from "../store/helpers/history-event-replay.js";
import { attachFallbackTodosToMessages } from "../store/helpers/message-segment-reducers.js";

/**
 * 内联待办清单（InlineTodoCard）状态渲染、自动收起规则、时间线落位、多轮独立保留
 * 以及过程区隐藏 write_todos 的回归测试。
 *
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

const ThreadHarness: React.FC = () => {
  const runtime = useHarnessRuntime();
  const bridge = React.useMemo(
    () => createBrowserPlatformBridge({ isDesktop: false, platform: "web" }),
    []
  );
  return (
    <AssistantRuntimeProvider runtime={runtime}>
      <ChatThread platformBridge={bridge} />
    </AssistantRuntimeProvider>
  );
};

describe("InlineTodoCard & inline todo timeline", () => {
  afterEach(() => {
    cleanup();
    useHarnessStore.setState({
      sessions: [],
      activeSessionId: null,
      activeSessionStatus: "idle",
      activeEvents: [],
      messages: [],
      todos: [],
      diffs: [],
      artifacts: [],
      compactions: [],
      pendingInterrupt: null,
      sessionError: null,
      viewDensity: "normal",
      lastSeenSeq: 0
    });
  });

  it("renders minimal header without duplicating active task text, expands while incomplete, pauses spinner when not running, and auto-collapses once all items settle", () => {
    const initialItems = [
      { id: "todo_0", content: "定位长期记忆入口", status: "in_progress" as const },
      { id: "todo_1", content: "追踪上下文注入路径", status: "pending" as const },
      { id: "todo_2", content: "已废弃步骤", status: "cancelled" as const }
    ];

    const { container, rerender } = render(
      <InlineTodoCard segmentId="seg_todo_1" items={initialItems} isRunning />
    );

    const region = screen.getByRole("region", { name: "待办清单" });
    expect(region).toBeTruthy();
    expect(screen.queryByText(/实时执行计划/)).toBeNull();
    // 顶部仅展示「待办清单」和进度，绝不重复渲染当前任务标题
    const toggleBtn = screen.getByRole("button", { name: "收起待办清单" });
    expect(toggleBtn.textContent).toContain("待办清单");
    expect(toggleBtn.textContent).toContain("0/3");
    expect(toggleBtn.textContent).not.toContain("定位长期记忆入口");
    // 进行中默认展开且每个任务仅出现一次
    expect(container.querySelector("[data-todo-list]")).not.toBeNull();
    expect(screen.getAllByText("定位长期记忆入口")).toHaveLength(1);
    expect(container.querySelector('[data-todo-spinner="active"]')).not.toBeNull();
    expect(container.querySelector('[data-todo-spinner="paused"]')).toBeNull();
    expect(container.querySelector('[data-todo-status="cancelled"] span')?.className).toContain(
      "line-through"
    );

    // 会话停止/报错/等待确认且仍有未完成项时：保持展开，且进行中图标停止旋转切换为暂停态
    rerender(<InlineTodoCard segmentId="seg_todo_1" items={initialItems} isRunning={false} />);
    expect(container.querySelector("[data-todo-list]")).not.toBeNull();
    expect(container.querySelector('[data-todo-spinner="active"]')).toBeNull();
    expect(container.querySelector('[data-todo-spinner="paused"]')).not.toBeNull();

    // 所有条目进入 completed / cancelled 后自动收起为单行
    const settledItems = [
      { id: "todo_0", content: "定位长期记忆入口", status: "completed" as const },
      { id: "todo_1", content: "追踪上下文注入路径", status: "completed" as const },
      { id: "todo_2", content: "已废弃步骤", status: "cancelled" as const }
    ];
    rerender(<InlineTodoCard segmentId="seg_todo_1" items={settledItems} isRunning={false} />);
    expect(container.querySelector("[data-todo-list]")).toBeNull();
    expect(screen.getByRole("button", { name: "展开待办清单" }).textContent).toContain("2/3");

    // 点击可随时展开回看，再次点击可收起
    fireEvent.click(screen.getByRole("button", { name: "展开待办清单" }));
    expect(container.querySelector("[data-todo-list]")).not.toBeNull();
    expect(container.querySelectorAll('[data-todo-status="completed"]')).toHaveLength(2);
    fireEvent.click(screen.getByRole("button", { name: "收起待办清单" }));
    expect(container.querySelector("[data-todo-list]")).toBeNull();
  });

  it("embeds todo card inline in assistant message flow, updates in place within a turn, preserves per-turn lists, and removes bottom docked strip", () => {
    const session = makeDirectSession("running");
    const ts = "2026-12-14T09:00:00.000Z";
    useHarnessStore.setState({
      init: vi.fn(async () => {}),
      sessions: [session],
      activeSessionId: session.id,
      activeSessionStatus: "running",
      activeEvents: [],
      messages: [],
      todos: [],
      viewDensity: "normal",
      lastSeenSeq: 0
    });

    const { container } = render(<ThreadHarness />);

    const apply = (env: HarnessEventEnvelope) => {
      useHarnessStore.getState().applyEventEnvelope(env);
    };

    act(() => {
      apply({
        seq: 1,
        sessionId: session.id,
        runId: "run-1",
        timestamp: ts,
        event: {
          type: "message.user",
          messageId: "u-1",
          content: "调研国内厂商价格",
          attachments: []
        }
      });
      apply({
        seq: 2,
        sessionId: session.id,
        runId: "run-1",
        timestamp: ts,
        event: {
          type: "tool.started",
          toolCallId: "tc-todo-1",
          toolName: "write_todos",
          args: { todos: [{ id: "todo_0", content: "搜集套餐价格", status: "in_progress" }] },
          category: "planning"
        }
      });
      apply({
        seq: 3,
        sessionId: session.id,
        runId: "run-1",
        timestamp: ts,
        event: {
          type: "tool.completed",
          toolCallId: "tc-todo-1",
          toolName: "write_todos",
          result: "ok",
          durationMs: 5,
          isError: false
        }
      });
      apply({
        seq: 4,
        sessionId: session.id,
        runId: "run-1",
        timestamp: ts,
        event: {
          type: "todo.updated",
          items: [
            { id: "todo_0", content: "搜集套餐价格", status: "in_progress" },
            { id: "todo_1", content: "整理对比结论", status: "pending" }
          ]
        }
      });
    });

    // 不再存在停靠在输入框上方的固定待办条
    expect(container.querySelector("[data-live-todo-container]")).toBeNull();
    expect(container.querySelector('[data-testid="live-todo-strip"]')).toBeNull();

    // 清单直接嵌入在助手消息内容区，且普通密度下隐藏纯 write_todos 过程行
    const cardsAfterFirst = screen.getAllByTestId("inline-todo-card");
    expect(cardsAfterFirst).toHaveLength(1);
    expect(cardsAfterFirst[0]!.closest('[data-testid="assistant-timeline-segments"]')).not.toBeNull();
    expect(screen.queryByTestId("agent-activity-bar")).toBeNull();
    expect(within(cardsAfterFirst[0]!).getByText("0/2")).toBeTruthy();
    expect(within(cardsAfterFirst[0]!).getAllByText("搜集套餐价格")).toHaveLength(1);

    // 同回合后续更新就地刷新，不会新增第二张卡片
    act(() => {
      apply({
        seq: 5,
        sessionId: session.id,
        runId: "run-1",
        timestamp: ts,
        event: {
          type: "todo.updated",
          items: [
            { id: "todo_0", content: "搜集套餐价格", status: "completed" },
            { id: "todo_1", content: "整理对比结论", status: "in_progress" }
          ]
        }
      });
      apply({
        seq: 6,
        sessionId: session.id,
        runId: "run-1",
        timestamp: ts,
        event: {
          type: "token.delta",
          messageId: "ast-1",
          delta: "已完成调研并输出对比表。"
        }
      });
      apply({
        seq: 7,
        sessionId: session.id,
        runId: "run-1",
        timestamp: ts,
        event: {
          type: "message.completed",
          messageId: "ast-1",
          content: "已完成调研并输出对比表。"
        }
      });
      apply({
        seq: 8,
        sessionId: session.id,
        runId: "run-1",
        timestamp: ts,
        event: {
          type: "todo.updated",
          items: [
            { id: "todo_0", content: "搜集套餐价格", status: "completed" },
            { id: "todo_1", content: "整理对比结论", status: "completed" }
          ]
        }
      });
      apply({
        seq: 9,
        sessionId: session.id,
        runId: "run-1",
        timestamp: ts,
        event: { type: "session.status", status: "idle" }
      });
    });

    const turn1Card = screen.getAllByTestId("inline-todo-card")[0]!;
    expect(screen.getAllByTestId("inline-todo-card")).toHaveLength(1);
    expect(within(turn1Card).getByText("2/2")).toBeTruthy();
    // 全部完成后自动收起
    expect(turn1Card.querySelector("[data-todo-list]")).toBeNull();
    // 顺序校验：待办清单位于最终正文之前
    const segRoot = turn1Card.closest('[data-testid="assistant-timeline-segments"]')!;
    const childrenText = Array.from(segRoot.children).map((el) => el.textContent ?? "");
    const todoIdx = childrenText.findIndex((t) => t.includes("待办清单"));
    const bodyIdx = childrenText.findIndex((t) => t.includes("已完成调研并输出对比表。"));
    expect(todoIdx).toBeGreaterThanOrEqual(0);
    expect(bodyIdx).toBeGreaterThan(todoIdx);

    // 切到详细（verbose）视图密度后，write_todos 过程步骤在排障抽屉中可见
    act(() => {
      useHarnessStore.setState({ viewDensity: "verbose" });
    });
    expect(screen.getByTestId("agent-activity-bar")).toBeTruthy();
    expect(container.querySelector('[data-tool-call-id="tc-todo-1"]')).not.toBeNull();

    // 第二回合新建独立待办清单，保留第一回合清单
    act(() => {
      useHarnessStore.setState({ viewDensity: "normal" });
      apply({
        seq: 10,
        sessionId: session.id,
        runId: "run-2",
        timestamp: ts,
        event: { type: "session.status", status: "running" }
      });
      apply({
        seq: 11,
        sessionId: session.id,
        runId: "run-2",
        timestamp: ts,
        event: {
          type: "message.user",
          messageId: "u-2",
          content: "继续补充海外厂商",
          attachments: []
        }
      });
      apply({
        seq: 12,
        sessionId: session.id,
        runId: "run-2",
        timestamp: ts,
        event: {
          type: "todo.updated",
          items: [
            { id: "todo_0", content: "核对 OpenAI 与 Anthropic 订阅价格", status: "in_progress" }
          ]
        }
      });
    });

    const twoTurnCards = screen.getAllByTestId("inline-todo-card");
    expect(twoTurnCards).toHaveLength(2);
    expect(twoTurnCards[0]!.querySelector("[data-todo-list]")).toBeNull();
    expect(twoTurnCards[1]!.querySelector("[data-todo-list]")).not.toBeNull();
    expect(twoTurnCards[1]!.querySelector('[data-todo-spinner="active"]')).not.toBeNull();
  });

  it("replays per-turn todo segments identically via buildMessagesFromEvents and supports legacy detail.todos fallback", () => {
    const ts = "2026-12-14T09:10:00.000Z";
    const events: HarnessEventEnvelope[] = [
      {
        seq: 1,
        sessionId: "s-replay",
        runId: "r-1",
        timestamp: ts,
        event: { type: "message.user", messageId: "u-1", content: "第一轮", attachments: [] }
      },
      {
        seq: 2,
        sessionId: "s-replay",
        runId: "r-1",
        timestamp: ts,
        event: {
          type: "todo.updated",
          items: [{ id: "t1", content: "步骤 A", status: "in_progress" }]
        }
      },
      {
        seq: 3,
        sessionId: "s-replay",
        runId: "r-1",
        timestamp: ts,
        event: {
          type: "todo.updated",
          items: [{ id: "t1", content: "步骤 A", status: "completed" }]
        }
      },
      {
        seq: 4,
        sessionId: "s-replay",
        runId: "r-1",
        timestamp: ts,
        event: { type: "message.completed", messageId: "a-1", content: "第一轮完成" }
      }
    ];

    const built = buildMessagesFromEvents(events, "idle");
    const ast = built.messages.find((m) => m.role === "assistant")!;
    const todoSegs = (ast.segments ?? []).filter((seg) => seg.kind === "todo");
    expect(todoSegs).toHaveLength(1);
    expect(todoSegs[0]!.kind === "todo" && todoSegs[0]!.items[0]?.status).toBe("completed");
    expect(ast.segments?.findIndex((seg) => seg.kind === "todo")).toBeLessThan(
      ast.segments?.findIndex((seg) => seg.kind === "text") ?? 0
    );

    // 兼容仅含 detail.todos 但无 todo.updated 事件的历史会话
    const legacy = buildMessagesFromEvents(
      [
        events[0]!,
        events[3]!
      ],
      "idle"
    );
    const hydrated = attachFallbackTodosToMessages(
      legacy.messages,
      [{ id: "legacy-1", content: "旧版待办", status: "completed" }],
      ts
    );
    const legacyAst = hydrated.find((m) => m.role === "assistant")!;
    expect(legacyAst.segments?.map((s) => s.kind)).toEqual(["todo", "text"]);
  });
});
