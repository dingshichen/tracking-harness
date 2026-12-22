// @vitest-environment happy-dom
import React from "react";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  ArtifactRecord,
  BotTicketAttention,
  BotTicketCard,
  ContextSnapshot,
  FileDiffRecord,
  HarnessEventEnvelope,
  SessionBotProfile,
  SessionLibraryFileRecord,
  SessionSummary
} from "@tracking-harness/protocol";
import { createBrowserPlatformBridge } from "../bridge/platform-bridge.js";
import {
  AgentActivityBar,
  buildToolReadableDetailLines,
  formatToolFailedSummary
} from "../components/AgentActivityBar.js";
import { InlineTodoCard } from "../components/chat-thread/InlineTodoCard.js";
import { ToolCallCapsule } from "../components/chat-thread/ToolCallCapsule.js";
import {
  buildMessagesFromEvents,
  findTargetAssistantMessageIndex
} from "../store/helpers/history-event-replay.js";
import {
  buildCachedActiveSnapshotFromState,
  buildHydrationPatchFromBucket,
  snapshotCurrentBucketToCache
} from "../store/helpers/session-cache-and-drafts.js";
import { useHarnessStore, type UiToolCallRecord } from "../store/useHarnessStore.js";
import {
  clearAllSessionBuckets,
  getValidSessionBucketCache,
  resolveSessionBucketKey
} from "../utils/session-memory-cache.js";

/**
 * GitHub Issue #677（工具失败态文案/报错去重、详细视图可折叠、全取消待办卡）
 * 与 Issue #678（Store 实时归约与历史回放同步、回退清理、未读聚焦同步、草稿分桶与 Bot 缓存快照）回归测试。
 *
 * @author ding.shichen
 */

function makeSession(overrides: Partial<SessionSummary> & { id: string; title: string }): SessionSummary {
  const now = "2026-12-22T09:00:00.000Z";
  return {
    status: "idle",
    permissionMode: "auto",
    workspaceRoot: "/workspace",
    lastSeq: 0,
    createdAt: now,
    updatedAt: now,
    ...overrides
  };
}

function makeArtifact(id: string, title = "分析报告"): ArtifactRecord {
  return {
    artifactId: id,
    kind: "markdown",
    title,
    content: "# 报告正文",
    version: 1,
    deliveryRole: "final",
    createdAt: "2026-12-22T09:01:00.000Z"
  };
}

function makeProducedFile(id: string, filePath = "reports/final.md"): SessionLibraryFileRecord {
  return {
    fileId: id,
    path: filePath,
    name: filePath.split("/").pop() ?? filePath,
    category: "file",
    deliveryRole: "final",
    source: "bot_produced",
    createdAt: "2026-12-22T09:01:00.000Z"
  };
}

function makeDiff(id: string, filePath = "src/app.ts"): FileDiffRecord {
  return {
    diffId: id,
    filePath,
    patch: "@@ -1 +1 @@\n-old\n+new",
    additions: 1,
    deletions: 1,
    timestamp: "2026-12-22T09:01:00.000Z"
  };
}

function createDeferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("Issue #677: 工具失败态文案/报错去重、详细视图折叠与全取消待办卡", () => {
  const initialSnapshot = useHarnessStore.getState();

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    clearAllSessionBuckets();
    useHarnessStore.setState(initialSnapshot, true);
  });

  it("导出并复用 formatToolFailedSummary，失败态工具标题不再出现「写入了 + 失败」语义矛盾", () => {
    const writeRec: UiToolCallRecord = {
      toolCallId: "tc-write-err",
      toolName: "write_file",
      args: { file_path: "/workspace/readonly/out.txt" },
      category: "filesystem",
      result: "EACCES: permission denied",
      isError: true,
      status: "complete"
    };
    const execRec: UiToolCallRecord = {
      toolCallId: "tc-exec-err",
      toolName: "execute",
      args: { command: "pnpm test" },
      category: "shell",
      result: "exit code 1",
      isError: true,
      status: "complete"
    };
    const deleteRec: UiToolCallRecord = {
      toolCallId: "tc-del-err",
      toolName: "delete_file",
      args: { path: "tmp/a.log" },
      category: "filesystem",
      result: "ENOENT",
      isError: true,
      status: "complete"
    };

    expect(formatToolFailedSummary(writeRec)).toBe("写入 readonly/out.txt 失败");
    expect(formatToolFailedSummary(execRec)).toBe("执行命令失败");
    expect(formatToolFailedSummary(deleteRec)).toBe("删除 tmp/a.log 失败");

    useHarnessStore.setState({ viewDensity: "normal" });
    const { container } = render(
      <div>
        <ToolCallCapsule
          type="tool-call"
          toolCallId={writeRec.toolCallId}
          toolName={writeRec.toolName}
          args={writeRec.args}
          argsText={JSON.stringify(writeRec.args)}
          result={writeRec.result}
          isError
          status={{ type: "complete" }}
          addResult={() => {}}
          resume={() => {}}
        />
        <ToolCallCapsule
          type="tool-call"
          toolCallId={execRec.toolCallId}
          toolName={execRec.toolName}
          args={execRec.args}
          argsText={JSON.stringify(execRec.args)}
          result={execRec.result}
          isError
          status={{ type: "complete" }}
          addResult={() => {}}
          resume={() => {}}
        />
      </div>
    );

    const writeCapsule = container.querySelector('[data-tool-call-id="tc-write-err"]') as HTMLElement;
    expect(writeCapsule.textContent).toContain("写入 readonly/out.txt 失败");
    expect(writeCapsule.textContent).not.toContain("写入了");

    const execCapsule = container.querySelector('[data-tool-call-id="tc-exec-err"]') as HTMLElement;
    expect(execCapsule.textContent).toContain("执行命令失败");
    expect(execCapsule.textContent).not.toContain("执行了命令");
  });

  it("buildToolReadableDetailLines 感知失败态：不重复输出「结果：…」，也绝不输出「已完成」或「已返回结构化结果」", () => {
    // 1. 有参非 JSON 报错：只保留参数行，不重复输出「结果」
    const writeErr: UiToolCallRecord = {
      toolCallId: "tc-err-1",
      toolName: "write_file",
      args: { file_path: "/tmp/out.txt" },
      category: "filesystem",
      result: "EACCES: permission denied, open '/tmp/out.txt'",
      isError: true,
      status: "complete"
    };
    const writeLines = buildToolReadableDetailLines(writeErr, false, false);
    expect(writeLines).toEqual([{ label: "文件", value: "/tmp/out.txt" }]);

    // 2. 无参非 JSON 报错：不返回「结果」或「已完成」，由 tool-call-error-output 唯一承载
    const noArgTextErr: UiToolCallRecord = {
      toolCallId: "tc-err-2",
      toolName: "custom_tool",
      args: {},
      category: "system",
      result: "upstream 502 bad gateway",
      isError: true,
      status: "complete"
    };
    expect(buildToolReadableDetailLines(noArgTextErr, false, false)).toEqual([]);

    // 3. 无参 JSON 报错：绝不输出「状态：已返回结构化结果」或「状态：已完成」
    const noArgJsonErr: UiToolCallRecord = {
      toolCallId: "tc-err-3",
      toolName: "custom_tool",
      args: {},
      category: "system",
      result: JSON.stringify({ ok: false, error: "quota exceeded" }),
      isError: true,
      status: "complete"
    };
    expect(buildToolReadableDetailLines(noArgJsonErr, false, false)).toEqual([]);

    // 4. 无参且无报错正文：兜底状态为「执行失败」，绝不是「已完成」
    const emptyErr: UiToolCallRecord = {
      toolCallId: "tc-err-4",
      toolName: "custom_tool",
      args: {},
      category: "system",
      isError: true,
      status: "complete"
    };
    expect(buildToolReadableDetailLines(emptyErr, false, false)).toEqual([
      { label: "状态", value: "执行失败" }
    ]);

    // 5. DOM 渲染验证：展开失败工具卡后，错误文本仅在 tool-call-error-output 出现一次
    useHarnessStore.setState({ viewDensity: "normal" });
    const { container } = render(
      <ToolCallCapsule
        type="tool-call"
        toolCallId={writeErr.toolCallId}
        toolName={writeErr.toolName}
        args={writeErr.args}
        argsText={JSON.stringify(writeErr.args)}
        result={writeErr.result}
        isError
        status={{ type: "complete" }}
        addResult={() => {}}
        resume={() => {}}
      />
    );
    fireEvent.click(within(container).getByRole("button"));
    const errorPre = screen.getByTestId("tool-call-error-output");
    expect(errorPre.textContent).toBe(writeErr.result);
    const matches = (container.textContent ?? "").match(/EACCES: permission denied/g) ?? [];
    expect(matches).toHaveLength(1);
    expect(container.textContent).not.toContain("结果：");
    expect(container.textContent).not.toContain("已完成");
    expect(container.textContent).not.toContain("已返回结构化结果");
  });

  it("verbose 视图密度下 AgentActivityBar 与 ToolCallCapsule 默认展开且折叠按钮 100% 可点击收起与再展开", () => {
    const tc: UiToolCallRecord = {
      toolCallId: "tc-verbose-1",
      toolName: "read_file",
      args: { file_path: "src/index.ts" },
      category: "filesystem",
      result: "export const ok = true;",
      status: "complete"
    };

    useHarnessStore.setState({ viewDensity: "verbose" });
    const { container } = render(
      <AgentActivityBar
        segmentId="seg-verbose-1"
        reasoning="先读取入口文件排查问题"
        toolCalls={[tc]}
        startedAt="2026-12-22T09:00:00.000Z"
        completedAt="2026-12-22T09:00:02.000Z"
        isSegmentActive={false}
        isAwaitingMessage={false}
        pendingInterrupt={null}
        sessionStatus="idle"
        renderToolCapsule={(item) => (
          <ToolCallCapsule
            key={item.toolCallId}
            type="tool-call"
            toolCallId={item.toolCallId}
            toolName={item.toolName}
            args={item.args}
            argsText={JSON.stringify(item.args)}
            result={item.result}
            status={{ type: "complete" }}
            addResult={() => {}}
            resume={() => {}}
          />
        )}
      />
    );

    // 1. 初始即为 verbose：过程行与胶囊均默认展开
    const barToggle = screen.getByTestId("agent-activity-toggle");
    expect(barToggle.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByTestId("agent-activity-drawer")).toBeTruthy();

    const capsuleEl = container.querySelector('[data-tool-call-id="tc-verbose-1"]') as HTMLElement;
    const capsuleBtn = within(capsuleEl).getAllByRole("button")[0]!;
    expect(capsuleBtn.getAttribute("aria-expanded")).toBe("true");
    expect(within(capsuleEl).getByTestId("tool-step-raw-toggle")).toBeTruthy();

    // 2. verbose 下点击胶囊折叠键 -> 真正收起，再点 -> 重新展开
    fireEvent.click(capsuleBtn);
    expect(capsuleBtn.getAttribute("aria-expanded")).toBe("false");
    expect(within(capsuleEl).queryByTestId("tool-step-raw-toggle")).toBeNull();
    fireEvent.click(capsuleBtn);
    expect(capsuleBtn.getAttribute("aria-expanded")).toBe("true");
    expect(within(capsuleEl).getByTestId("tool-step-raw-toggle")).toBeTruthy();

    // 3. verbose 下点击过程行折叠键 -> 抽屉真正收起，再点 -> 重新展开
    fireEvent.click(barToggle);
    expect(barToggle.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByTestId("agent-activity-drawer")).toBeNull();
    fireEvent.click(barToggle);
    expect(barToggle.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByTestId("agent-activity-drawer")).toBeTruthy();

    // 4. 切回 normal -> 恢复收起；再次切入 verbose -> 自动默认展开且仍可收起
    act(() => {
      useHarnessStore.setState({ viewDensity: "normal" });
    });
    expect(barToggle.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByTestId("agent-activity-drawer")).toBeNull();

    act(() => {
      useHarnessStore.setState({ viewDensity: "verbose" });
    });
    expect(barToggle.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByTestId("agent-activity-drawer")).toBeTruthy();
    fireEvent.click(barToggle);
    expect(barToggle.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByTestId("agent-activity-drawer")).toBeNull();
  });

  it("InlineTodoCard 明确区分全取消灰态与全部完成绿勾，并尊重用户手动展开/收起操作", () => {
    const allCancelledItems = [
      { id: "t1", content: "方案调研", status: "cancelled" as const },
      { id: "t2", content: "代码改造", status: "cancelled" as const },
      { id: "t3", content: "上线验证", status: "cancelled" as const }
    ];

    const { container, rerender } = render(
      <InlineTodoCard segmentId="seg-todo-cancel" items={allCancelledItems} isRunning={false} />
    );

    const card = screen.getByTestId("inline-todo-card");
    expect(card.getAttribute("data-todo-settled-state")).toBe("cancelled");
    // 绝不渲染绿色完成对勾
    expect(container.querySelector('[data-todo-header-icon="completed"]')).toBeNull();
    const cancelIcon = container.querySelector('[data-todo-header-icon="cancelled"]') as SVGElement;
    expect(cancelIcon).toBeTruthy();
    expect(cancelIcon.classList.contains("text-fg-muted")).toBe(true);
    expect(cancelIcon.classList.contains("text-diff-add-fg")).toBe(false);
    expect(container.querySelector("[data-todo-cancelled-label]")?.textContent).toBe("已全部取消");
    expect(container.querySelector("[data-todo-progress]")?.textContent).toBe("0/3");
    expect(container.querySelector("[data-todo-list]")).toBeNull();

    // 用户手动点击展开后，即使后续状态变回活跃或再次全部终结，也不强行覆写展开状态
    fireEvent.click(screen.getByRole("button", { name: "展开待办清单" }));
    expect(container.querySelector("[data-todo-list]")).not.toBeNull();

    const activeAgain = [
      { id: "t1", content: "方案调研", status: "in_progress" as const },
      { id: "t2", content: "代码改造", status: "pending" as const }
    ];
    rerender(<InlineTodoCard segmentId="seg-todo-cancel" items={activeAgain} isRunning />);
    expect(container.querySelector("[data-todo-list]")).not.toBeNull();

    const allDone = [
      { id: "t1", content: "方案调研", status: "completed" as const },
      { id: "t2", content: "代码改造", status: "completed" as const }
    ];
    rerender(<InlineTodoCard segmentId="seg-todo-cancel" items={allDone} isRunning={false} />);
    expect(card.getAttribute("data-todo-settled-state")).toBe("completed");
    expect(container.querySelector('[data-todo-header-icon="completed"]')).toBeTruthy();
    // 尊重用户先前的手动展开意图，不被强行自动收起
    expect(container.querySelector("[data-todo-list]")).not.toBeNull();

    // 若用户手动点收起后又新增进行中条目，同样不被强行自动展开
    fireEvent.click(screen.getByRole("button", { name: "收起待办清单" }));
    expect(container.querySelector("[data-todo-list]")).toBeNull();
    rerender(<InlineTodoCard segmentId="seg-todo-cancel" items={activeAgain} isRunning />);
    expect(container.querySelector("[data-todo-list]")).toBeNull();
  });
});

describe("Issue #678: Store 实时归约与历史回放同步、回退清理、未读聚焦同步与草稿/缓存", () => {
  const initialSnapshot = useHarnessStore.getState();

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    clearAllSessionBuckets();
    useHarnessStore.setState(initialSnapshot, true);
  });

  it("findTargetAssistantMessageIndex 遇 role === user 即止，artifact/file/diff 早到在实时与回放双路径统一创建可收编占位消息", () => {
    // 1. 直接验证边界截断
    const boundaryMsgs = [
      {
        id: "u-1",
        role: "user" as const,
        text: "第一问",
        toolCalls: [],
        diffs: [],
        artifacts: [],
        createdAt: "2026-12-22T09:00:00.000Z"
      },
      {
        id: "a-1",
        role: "assistant" as const,
        text: "第一答",
        toolCalls: [],
        diffs: [],
        artifacts: [],
        createdAt: "2026-12-22T09:00:01.000Z"
      },
      {
        id: "u-2",
        role: "user" as const,
        text: "第二问",
        toolCalls: [],
        diffs: [],
        artifacts: [],
        createdAt: "2026-12-22T09:00:02.000Z"
      }
    ];
    expect(findTargetAssistantMessageIndex(boundaryMsgs)).toBe(-1);
    expect(findTargetAssistantMessageIndex(boundaryMsgs, { ticketId: "tkt-missing" })).toBe(-1);

    // 2. 完整双路径（实时 applyEventEnvelope vs 历史回放 buildMessagesFromEvents）一致性
    const sessionId = "sess-678-boundary";
    const ts = "2026-12-22T09:01:00.000Z";
    const art = makeArtifact("art-turn2", "二轮产物");
    const file = makeProducedFile("file-turn2", "reports/turn2.md");
    const diff = makeDiff("diff-turn2", "src/turn2.ts");

    const events: HarnessEventEnvelope[] = [
      {
        seq: 1,
        sessionId,
        runId: "r1",
        timestamp: ts,
        event: { type: "message.user", messageId: "u-1", content: "第一轮", attachments: [] }
      },
      {
        seq: 2,
        sessionId,
        runId: "r1",
        timestamp: ts,
        event: { type: "message.completed", messageId: "a-1", content: "第一轮回复" }
      },
      {
        seq: 3,
        sessionId,
        runId: "r2",
        timestamp: ts,
        event: { type: "message.user", messageId: "u-2", content: "第二轮", attachments: [] }
      },
      {
        seq: 4,
        sessionId,
        runId: "r2",
        timestamp: ts,
        event: { type: "artifact.emitted", artifact: art }
      },
      {
        seq: 5,
        sessionId,
        runId: "r2",
        timestamp: ts,
        event: { type: "file.produced", file }
      },
      {
        seq: 6,
        sessionId,
        runId: "r2",
        timestamp: ts,
        event: { type: "diff.recorded", diff }
      },
      {
        seq: 7,
        sessionId,
        runId: "r2",
        timestamp: ts,
        event: { type: "token.delta", messageId: "a-2", delta: "第二轮最终结论" }
      },
      {
        seq: 8,
        sessionId,
        runId: "r2",
        timestamp: ts,
        event: { type: "message.completed", messageId: "a-2", content: "第二轮最终结论" }
      }
    ];

    // 实时路径
    const sess = makeSession({ id: sessionId, title: "双路径测试" });
    useHarnessStore.setState({
      sessions: [sess],
      activeSessionId: sessionId,
      activeEvents: [],
      messages: [],
      artifacts: [],
      diffs: [],
      lastSeenSeq: 0
    });
    for (const env of events.slice(0, 6)) {
      useHarnessStore.getState().applyEventEnvelope(env);
    }
    // 早到阶段：第一轮 a-1 未被污染，第二轮已创建占位消息持有 artifact/file/diff
    const midMsgs = useHarnessStore.getState().messages;
    expect(midMsgs).toHaveLength(4);
    expect(midMsgs[1]!.id).toBe("a-1");
    expect(midMsgs[1]!.artifacts).toHaveLength(0);
    expect(midMsgs[1]!.producedFiles ?? []).toHaveLength(0);
    expect(midMsgs[1]!.diffs).toHaveLength(0);
    expect(midMsgs[3]!.artifacts.map((a) => a.artifactId)).toEqual(["art-turn2"]);
    expect(midMsgs[3]!.producedFiles?.map((f) => f.fileId)).toEqual(["file-turn2"]);
    expect(midMsgs[3]!.diffs.map((d) => d.diffId)).toEqual(["diff-turn2"]);

    // 后续 token.delta + message.completed 收编占位消息
    for (const env of events.slice(6)) {
      useHarnessStore.getState().applyEventEnvelope(env);
    }
    const liveMsgs = useHarnessStore.getState().messages;
    expect(liveMsgs).toHaveLength(4);
    expect(liveMsgs[3]!.id).toBe("a-2");
    expect(liveMsgs[3]!.text).toBe("第二轮最终结论");
    expect(liveMsgs[3]!.artifacts.map((a) => a.artifactId)).toEqual(["art-turn2"]);
    expect(liveMsgs[3]!.producedFiles?.map((f) => f.fileId)).toEqual(["file-turn2"]);
    expect(liveMsgs[3]!.diffs.map((d) => d.diffId)).toEqual(["diff-turn2"]);

    // 历史回放路径完全一致
    const replayed = buildMessagesFromEvents(events, "idle");
    expect(replayed.messages).toHaveLength(4);
    expect(replayed.messages[1]!.artifacts).toHaveLength(0);
    expect(replayed.messages[1]!.producedFiles ?? []).toHaveLength(0);
    expect(replayed.messages[1]!.diffs).toHaveLength(0);
    expect(replayed.messages[3]!.id).toBe("a-2");
    expect(replayed.messages[3]!.artifacts.map((a) => a.artifactId)).toEqual(["art-turn2"]);
    expect(replayed.messages[3]!.producedFiles?.map((f) => f.fileId)).toEqual(["file-turn2"]);
    expect(replayed.messages[3]!.diffs.map((d) => d.diffId)).toEqual(["diff-turn2"]);
  });

  it("usage.recorded 历史回放对齐实时无 messageId 回退挂接规则，刷新不丢用量", () => {
    const sessionId = "sess-678-usage";
    const ts = "2026-12-22T09:05:00.000Z";
    const usage = {
      inputTokens: 1200,
      outputTokens: 350,
      cachedInputTokens: 0,
      reasoningTokens: 0,
      totalTokens: 1550,
      source: "org_gateway" as const
    };
    const events: HarnessEventEnvelope[] = [
      {
        seq: 1,
        sessionId,
        runId: "r-usage",
        timestamp: ts,
        event: { type: "message.user", messageId: "u-1", content: "统计用量", attachments: [] }
      },
      {
        seq: 2,
        sessionId,
        runId: "r-usage",
        timestamp: ts,
        event: { type: "message.completed", messageId: "a-custom-id", content: "已完成" }
      },
      {
        seq: 3,
        sessionId,
        runId: "r-usage",
        timestamp: ts,
        // 无 messageId，且已存在助手消息 id !== ast_${runId}
        event: { type: "usage.recorded", usage }
      }
    ];

    const sess = makeSession({ id: sessionId, title: "用量测试" });
    useHarnessStore.setState({
      sessions: [sess],
      activeSessionId: sessionId,
      activeEvents: [],
      messages: [],
      sessionUsage: null,
      lastSeenSeq: 0
    });
    for (const env of events) {
      useHarnessStore.getState().applyEventEnvelope(env);
    }
    const liveAst = useHarnessStore.getState().messages.find((m) => m.id === "a-custom-id")!;
    const replayed = buildMessagesFromEvents(events, "idle");
    const replayAst = replayed.messages.find((m) => m.id === "a-custom-id")!;

    expect(liveAst.usage?.totalTokens).toBe(1550);
    expect(replayAst.usage?.totalTokens).toBe(1550);
    expect(replayed.sessionUsage.totalTokens).toBe(1550);
    expect(useHarnessStore.getState().sessionUsage?.totalTokens).toBe(1550);
  });

  it("实时 session.rewound 同步刷新 sessionUsage、Super-agent 状态、takeoverVncBaseUrl 与 contextSnapshot（无先序快照归 null）", () => {
    const sessionId = "sess-678-rewind";
    const ts = "2026-12-22T09:10:00.000Z";
    const sess = makeSession({ id: sessionId, title: "回退清理测试", kind: "bot_dm", botId: "bot-1" });
    const highSnapshot: ContextSnapshot = {
      usedTokens: 95000,
      totalTokens: 128000,
      usedPercent: 74,
      categories: [],
      mcpToolsList: [],
      memoryFilesList: [],
      skillsList: []
    };
    const ticket: BotTicketCard = {
      ticketId: "tkt-1",
      shortName: "TKT-1",
      botId: "bot-1",
      botName: "巡检助手",
      title: "排查日志",
      state: "working",
      strength: "explicit",
      canRetry: false,
      preview: "正在排查日志",
      createdAt: ts,
      updatedAt: ts
    };
    const attention: BotTicketAttention = {
      id: "att-1",
      ticketId: "tkt-1",
      ticketTitle: "排查日志",
      botId: "bot-1",
      botName: "巡检助手",
      sessionId,
      kind: "question",
      question: "是否包含归档日志？",
      createdAt: ts
    };

    useHarnessStore.setState({
      sessions: [sess],
      activeSessionId: sessionId,
      activeEvents: [],
      messages: [],
      sessionUsage: null,
      contextSnapshot: null,
      sessionTickets: [],
      pendingBotAttentions: [],
      botRouterStates: [],
      takeoverVncBaseUrl: "http://127.0.0.1:17721/api/vnc/s1",
      lastSeenSeq: 0
    });

    const apply = (env: HarnessEventEnvelope) => useHarnessStore.getState().applyEventEnvelope(env);
    apply({
      seq: 1,
      sessionId,
      runId: "r1",
      timestamp: ts,
      event: { type: "message.user", messageId: "u-1", content: "开始排查", attachments: [] }
    });
    apply({
      seq: 2,
      sessionId,
      runId: "r1",
      timestamp: ts,
      event: { type: "context.snapshot", snapshot: highSnapshot }
    });
    apply({
      seq: 3,
      sessionId,
      runId: "r1",
      timestamp: ts,
      event: {
        type: "usage.recorded",
        usage: {
          inputTokens: 800,
          outputTokens: 200,
          cachedInputTokens: 0,
          reasoningTokens: 0,
          totalTokens: 1000,
          source: "org_gateway"
        }
      }
    });
    apply({
      seq: 4,
      sessionId,
      runId: "r1",
      timestamp: ts,
      event: { type: "bot.ticket.updated", ticket }
    });
    apply({
      seq: 5,
      sessionId,
      runId: "r1",
      timestamp: ts,
      event: { type: "bot.attention.requested", attention }
    });
    apply({
      seq: 6,
      sessionId,
      runId: "r1",
      timestamp: ts,
      event: { type: "bot.router.state", botId: "bot-1", botName: "巡检助手", state: "thinking" }
    });

    expect(useHarnessStore.getState().contextSnapshot?.usedTokens).toBe(95000);
    expect(useHarnessStore.getState().sessionUsage?.totalTokens).toBe(1000);
    expect(useHarnessStore.getState().sessionTickets).toHaveLength(1);
    expect(useHarnessStore.getState().pendingBotAttentions).toHaveLength(1);
    expect(useHarnessStore.getState().botRouterStates).toHaveLength(1);

    // 回退到 toSeq === 0：无先序上下文快照必须归 null，用量/Super-agent/VNC 同步清空
    apply({
      seq: 7,
      sessionId,
      runId: "r-rewind",
      timestamp: ts,
      event: {
        type: "session.rewound",
        checkpointId: "cp-0",
        toSeq: 0,
        restoredFiles: []
      }
    });

    const after = useHarnessStore.getState();
    expect(after.messages).toHaveLength(0);
    expect(after.contextSnapshot).toBeNull();
    expect(after.sessionUsage?.totalTokens).toBe(0);
    expect(after.sessionTickets).toEqual([]);
    expect(after.pendingBotAttentions).toEqual([]);
    expect(after.botRouterStates).toEqual([]);
    expect(after.takeoverVncBaseUrl).toBeNull();
  });

  it("后台窗口收到他人群聊消息不发 isUnread:false，重新获得焦点时对当前未读会话触发且仅触发一次已读同步", async () => {
    const ts = "2026-12-22T09:15:00.000Z";
    const groupSess = makeSession({
      id: "sess-grp-focus-unread",
      title: "研发群",
      kind: "group",
      isUnread: false,
      participants: [
        { type: "user", id: "usr-me", name: "张三" },
        { type: "user", id: "usr-other", name: "李四" }
      ]
    });

    const callSpy = vi.fn(async () => ({}));
    const hasFocusSpy = vi.spyOn(document, "hasFocus").mockReturnValue(false);

    useHarnessStore.setState({
      executionMode: "cloud",
      connected: true,
      client: { call: callSpy } as never,
      currentUser: {
        id: "usr-me",
        email: "me@example.com",
        displayName: "张三",
        platformRole: "user",
        status: "active",
        createdAt: ts
      },
      sessions: [groupSess],
      activeSessionId: groupSess.id,
      activeEvents: [],
      messages: [],
      lastSeenSeq: 0
    });

    // 1. 后台窗口收到他人群聊消息：绝不发 session.update({ isUnread: false })，本地置为未读
    useHarnessStore.getState().applyEventEnvelope({
      seq: 1,
      sessionId: groupSess.id,
      runId: "r-grp-1",
      timestamp: ts,
      event: {
        type: "message.user",
        messageId: "m-other-1",
        content: "大家好",
        attachments: [],
        sender: { kind: "user", id: "usr-other", name: "李四" }
      }
    });

    expect(callSpy).not.toHaveBeenCalledWith("session.update", {
      sessionId: groupSess.id,
      isUnread: false
    });
    expect(
      useHarnessStore.getState().sessions.find((s) => s.id === groupSess.id)?.isUnread
    ).toBe(true);

    // 2. 窗口重新获得焦点（visibilitychange + focus 连续触发）：恰好触发一次已读同步
    hasFocusSpy.mockReturnValue(true);
    Object.defineProperty(document, "hidden", { configurable: true, value: false });
    document.dispatchEvent(new Event("visibilitychange"));
    window.dispatchEvent(new Event("focus"));

    expect(callSpy).toHaveBeenCalledTimes(1);
    expect(callSpy).toHaveBeenCalledWith("session.update", {
      sessionId: groupSess.id,
      isUnread: false
    });
    expect(
      useHarnessStore.getState().sessions.find((s) => s.id === groupSess.id)?.isUnread
    ).toBe(false);

    // 3. 窗口聚焦态下再收到他人消息：立即同步已读
    useHarnessStore.getState().applyEventEnvelope({
      seq: 2,
      sessionId: groupSess.id,
      runId: "r-grp-2",
      timestamp: ts,
      event: {
        type: "message.user",
        messageId: "m-other-2",
        content: "收到",
        attachments: [],
        sender: { kind: "user", id: "usr-other", name: "李四" }
      }
    });
    expect(callSpy).toHaveBeenCalledTimes(2);
    expect(callSpy).toHaveBeenLastCalledWith("session.update", {
      sessionId: groupSess.id,
      isUnread: false
    });
  });

  it("materializeDraftSession 在 session.create 返回后实时读取最新草稿，不覆写用户等待期间新输入", async () => {
    const createDeferredObj = createDeferred<SessionSummary>();
    const createdSess = makeSession({ id: "sess-created-live", title: "新对话" });

    const mockClient = {
      getBaseUrl: () => "http://127.0.0.1:17721",
      subscribe: vi.fn(() => () => {}),
      call: vi.fn(async (method: string) => {
        if (method === "session.create") {
          return createDeferredObj.promise;
        }
        if (method === "session.get") {
          return {
            session: createdSess,
            events: [],
            todos: [],
            diffs: [],
            artifacts: [],
            context: null,
            usage: null
          };
        }
        return {};
      })
    };

    useHarnessStore.setState({
      executionMode: "cloud",
      connected: true,
      client: mockClient as never,
      sessions: [],
      activeSessionId: null,
      composerText: "初始文字",
      pendingAttachments: [],
      inlineComments: [],
      sessionDrafts: {}
    });

    const materializePromise = useHarnessStore.getState().ensureActiveSession();

    // 在 session.create 尚未返回前，用户继续输入并添加附件
    useHarnessStore.setState({
      composerText: "初始文字 + 等待期间补充的新内容",
      pendingAttachments: [
        {
          id: "att-live-1",
          kind: "file",
          name: "spec.md",
          path: "/tmp/spec.md",
          mimeType: "text/markdown",
          sizeBytes: 128
        }
      ]
    });

    createDeferredObj.resolve(createdSess);
    const createdId = await materializePromise;

    expect(createdId).toBe("sess-created-live");
    const after = useHarnessStore.getState();
    expect(after.composerText).toBe("初始文字 + 等待期间补充的新内容");
    expect(after.pendingAttachments.map((a) => a.name)).toEqual(["spec.md"]);
    expect(after.sessionDrafts["sess-created-live"]?.composerText).toBe(
      "初始文字 + 等待期间补充的新内容"
    );
  });

  it("切换本机/云端模式按端分桶保留草稿，且 CachedActiveSessionSnapshot 补齐 Bot 运行切片防切回闪空", () => {
    const ts = "2026-12-22T09:20:00.000Z";
    const org = {
      id: "org-678",
      slug: "org-678",
      name: "Test Org",
      status: "active" as const,
      defaultPermissionMode: "auto" as const,
      allowedPermissionModes: ["auto" as const],
      maxSandboxes: 5,
      maxRunningSandboxes: 5,
      maxRunningSessionSpaces: 5,
      maxRetainedSessionSpaces: 10,
      sessionSpaceRetentionDays: 30,
      sandboxImage: "img",
      systemInstructionsPrefix: "",
      createdAt: ts,
      updatedAt: ts
    };
    const user = {
      id: "usr-678",
      email: "u@example.com",
      displayName: "测试员",
      platformRole: "user" as const,
      status: "active" as const,
      createdAt: ts
    };
    const scope = { orgId: org.id, userId: user.id };
    const localSess = makeSession({ id: "sess-local-draft", title: "本机会话" });
    const botSess = makeSession({
      id: "sess-cloud-bot",
      title: "架构助手",
      kind: "bot_dm",
      botId: "bot-arch"
    });
    const botProfile: SessionBotProfile & { sessionId: string } = {
      sessionId: botSess.id,
      id: "bot-arch",
      name: "架构助手",
      instructions: "负责系统架构评审"
    };
    const ticket: BotTicketCard = {
      ticketId: "tkt-cache-1",
      shortName: "TKT-9",
      botId: "bot-arch",
      botName: "架构助手",
      title: "评审数据库索引",
      state: "working",
      strength: "explicit",
      canRetry: false,
      preview: "正在评审数据库索引",
      createdAt: ts,
      updatedAt: ts
    };
    const attention: BotTicketAttention = {
      id: "att-cache-1",
      ticketId: "tkt-cache-1",
      ticketTitle: "评审数据库索引",
      botId: "bot-arch",
      botName: "架构助手",
      sessionId: botSess.id,
      kind: "question",
      question: "按月分表还是按组织分表？",
      createdAt: ts
    };
    const libraryFile = makeProducedFile("lib-1", "docs/arch.md");

    // 1. 本机模式下输入草稿并切走前快照
    useHarnessStore.setState({
      executionMode: "local-daemon",
      connected: true,
      activeOrg: org,
      currentUser: user,
      sessions: [localSess],
      activeSessionId: localSess.id,
      composerDraftSessionId: localSess.id,
      composerText: "本机未发送草稿",
      sessionDrafts: {
        "sess-local-other": {
          inlineComments: [],
          pendingAttachments: [],
          composerText: "另一条本机草稿"
        }
      }
    });
    snapshotCurrentBucketToCache(useHarnessStore.getState());

    // 2. 云端 Bot 会话下有工单/提醒/Router/资料卡/文件库与未发草稿，切走前快照
    useHarnessStore.setState({
      executionMode: "cloud",
      connected: true,
      activeOrg: org,
      currentUser: user,
      sessions: [botSess],
      activeSessionId: botSess.id,
      composerDraftSessionId: botSess.id,
      composerText: "云端 Bot 未发送草稿",
      sessionDrafts: {},
      sessionTickets: [ticket],
      pendingBotAttentions: [attention],
      botRouterStates: [{ botId: "bot-arch", botName: "架构助手", state: "thinking", updatedAt: ts }],
      activeSessionBotProfile: botProfile,
      sessionLibraryFiles: [libraryFile],
      sessionLibrarySessionId: botSess.id,
      dismissedAttentionIds: { "att-old": true }
    });
    const snap = buildCachedActiveSnapshotFromState(useHarnessStore.getState());
    expect(snap?.sessionTickets).toEqual([ticket]);
    expect(snap?.pendingBotAttentions).toEqual([attention]);
    expect(snap?.botRouterStates).toHaveLength(1);
    expect(snap?.activeSessionBotProfile).toEqual(botProfile);
    expect(snap?.sessionLibraryFiles).toEqual([libraryFile]);
    expect(snap?.sessionLibrarySessionId).toBe(botSess.id);

    snapshotCurrentBucketToCache(useHarnessStore.getState());

    // 3. 从云端切回本机：验证本机草稿完整保留（未清空为 {}）
    const localCached = getValidSessionBucketCache("local-daemon", scope);
    const localHydration = buildHydrationPatchFromBucket(
      localCached,
      "local-daemon",
      null,
      undefined,
      { bucketKey: "local-daemon", authScope: scope }
    );
    expect(localHydration.patch.sessionDrafts?.["sess-local-draft"]?.composerText).toBe(
      "本机未发送草稿"
    );
    expect(localHydration.patch.sessionDrafts?.["sess-local-other"]?.composerText).toBe(
      "另一条本机草稿"
    );
    expect(localHydration.patch.composerText).toBe("本机未发送草稿");

    // 4. 从本机切回云端：验证云端草稿与 Bot 运行切片立即恢复、零闪空
    const cloudBucketKey = resolveSessionBucketKey("cloud", scope);
    const cloudCached = getValidSessionBucketCache(cloudBucketKey, scope);
    const cloudHydration = buildHydrationPatchFromBucket(
      cloudCached,
      "cloud",
      `${org.id}:${user.id}`,
      undefined,
      { bucketKey: cloudBucketKey, authScope: scope }
    );
    expect(cloudHydration.patch.sessionDrafts?.[botSess.id]?.composerText).toBe(
      "云端 Bot 未发送草稿"
    );
    expect(cloudHydration.patch.composerText).toBe("云端 Bot 未发送草稿");
    expect(cloudHydration.patch.sessionTickets).toEqual([ticket]);
    expect(cloudHydration.patch.pendingBotAttentions).toEqual([attention]);
    expect(cloudHydration.patch.botRouterStates).toHaveLength(1);
    expect(cloudHydration.patch.activeSessionBotProfile).toEqual(botProfile);
    expect(cloudHydration.patch.sessionLibraryFiles).toEqual([libraryFile]);
    expect(cloudHydration.patch.sessionLibrarySessionId).toBe(botSess.id);
    expect(cloudHydration.patch.dismissedAttentionIds).toEqual({ "att-old": true });
  });
});
