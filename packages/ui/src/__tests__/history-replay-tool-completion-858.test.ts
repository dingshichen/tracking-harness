import { describe, expect, it } from "vitest";
import type { HarnessEventEnvelope } from "@tracking-harness/protocol";
import { buildMessagesFromEvents } from "../store/helpers/history-event-replay.js";
import { completeMatchingToolCallsInMessages } from "../store/helpers/message-segment-reducers.js";

/**
 * 历史事件回放工具完成就地索引更新回归测试 (#858)。
 * @author ding.shichen
 */
describe("history replay tool completion indexing (#858)", () => {
  it("replays thousands of user + tool.started + tool.completed turns linearly without quadratic copying", () => {
    const turnCount = 4_000;
    const events: HarnessEventEnvelope[] = [];
    let seq = 0;

    for (let i = 0; i < turnCount; i += 1) {
      const ts = `2026-12-30T10:${String(Math.floor(i / 60) % 60).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}.000Z`;
      const runId = `run_${i}`;
      const toolCallId = `tc_${i}`;
      events.push(
        {
          seq: ++seq,
          sessionId: "sess_perf_858",
          runId,
          timestamp: ts,
          event: {
            type: "message.user",
            messageId: `usr_${i}`,
            content: `第 ${i} 轮请求`,
            attachments: []
          }
        },
        {
          seq: ++seq,
          sessionId: "sess_perf_858",
          runId,
          timestamp: ts,
          event: {
            type: "tool.started",
            toolCallId,
            toolName: "read_file",
            args: { path: `/file_${i}.ts` },
            category: "filesystem",
            messageId: `ast_${i}`
          }
        },
        {
          seq: ++seq,
          sessionId: "sess_perf_858",
          runId,
          timestamp: ts,
          event: {
            type: "tool.completed",
            toolCallId,
            toolName: "read_file",
            args: { lines: 10 },
            result: `ok_${i}`,
            durationMs: 12,
            isError: false,
            messageId: `ast_${i}`
          }
        }
      );
    }

    const startMs = performance.now();
    const built = buildMessagesFromEvents(events, "idle");
    const elapsedMs = performance.now() - startMs;

    expect(built.messages).toHaveLength(turnCount * 2);
    const firstAst = built.messages[1]!;
    const lastAst = built.messages[built.messages.length - 1]!;
    expect(firstAst.toolCalls).toHaveLength(1);
    expect(firstAst.toolCalls[0]).toMatchObject({
      toolCallId: "tc_0",
      status: "complete",
      result: "ok_0",
      durationMs: 12,
      isError: false,
      args: { path: "/file_0.ts", lines: 10 }
    });
    expect(lastAst.toolCalls[0]).toMatchObject({
      toolCallId: `tc_${turnCount - 1}`,
      status: "complete",
      result: `ok_${turnCount - 1}`
    });
    // 4,000 轮线性回放应远低于旧版 Θ(N²) 耗时
    expect(elapsedMs).toBeLessThan(2_000);
  });

  it("preserves cross-turn completion, same-turn deduplication, missing start fallback, and parentToolCallId skipping", () => {
    const ts = "2026-12-30T12:00:00.000Z";
    const events: HarnessEventEnvelope[] = [
      // Turn 1: 启动一个跨轮才会完成的工具 tc_cross
      {
        seq: 1,
        sessionId: "sess_edge_858",
        runId: "run_1",
        timestamp: ts,
        event: { type: "message.user", messageId: "usr_1", content: "第一轮", attachments: [] }
      },
      {
        seq: 2,
        sessionId: "sess_edge_858",
        runId: "run_1",
        timestamp: ts,
        event: {
          type: "tool.started",
          toolCallId: "tc_cross",
          toolName: "execute",
          args: { cmd: "sleep 1" },
          category: "shell",
          messageId: "ast_1"
        }
      },
      // Turn 2: 收到新用户消息后才收到上一轮工具完成，以及缺失 started 的孤立完成事件、以及子代理内部完成事件
      {
        seq: 3,
        sessionId: "sess_edge_858",
        runId: "run_2",
        timestamp: ts,
        event: { type: "message.user", messageId: "usr_2", content: "第二轮", attachments: [] }
      },
      {
        seq: 4,
        sessionId: "sess_edge_858",
        runId: "run_1",
        timestamp: ts,
        event: {
          type: "tool.completed",
          toolCallId: "tc_cross",
          toolName: "execute",
          result: "cross_done",
          durationMs: 900,
          isError: false
        }
      },
      {
        seq: 5,
        sessionId: "sess_edge_858",
        runId: "run_2",
        timestamp: ts,
        event: {
          type: "tool.completed",
          toolCallId: "tc_orphan",
          toolName: "grep",
          args: { pattern: "foo" },
          result: "orphan_ok",
          durationMs: 5,
          isError: false,
          messageId: "ast_2"
        }
      },
      {
        seq: 6,
        sessionId: "sess_edge_858",
        runId: "run_2",
        timestamp: ts,
        event: {
          type: "tool.completed",
          toolCallId: "tc_child",
          parentToolCallId: "tc_parent",
          toolName: "read_file",
          result: "child_ignored",
          durationMs: 3,
          isError: false
        }
      }
    ];

    const built = buildMessagesFromEvents(events, "idle");
    const ast1 = built.messages.find((m) => m.id === "ast_1");
    const ast2 = built.messages.find((m) => m.id === "ast_2");

    // 跨轮匹配成功更新到 Turn 1，不会在 Turn 2 重复追加
    expect(ast1?.toolCalls).toHaveLength(1);
    expect(ast1?.toolCalls[0]).toMatchObject({
      toolCallId: "tc_cross",
      status: "complete",
      result: "cross_done",
      durationMs: 900
    });

    // 缺失 tool.started 的孤立完成事件回退挂到 Turn 2；子代理内部工具调用被跳过
    expect(ast2?.toolCalls.map((t) => t.toolCallId)).toEqual(["tc_orphan"]);
    expect(ast2?.toolCalls[0]).toMatchObject({
      toolCallId: "tc_orphan",
      status: "complete",
      result: "orphan_ok",
      args: { pattern: "foo" }
    });
  });

  it("avoids copying the messages array in completeMatchingToolCallsInMessages when nothing matches", () => {
    const messages = buildMessagesFromEvents(
      [
        {
          seq: 1,
          sessionId: "sess_ref_858",
          runId: "run_1",
          timestamp: "2026-12-30T12:00:00.000Z",
          event: { type: "message.user", messageId: "usr_1", content: "hello", attachments: [] }
        }
      ],
      "idle"
    ).messages;

    const res = completeMatchingToolCallsInMessages(messages, {
      toolCallId: "non_existent",
      result: "none",
      durationMs: 1,
      isError: false
    });

    expect(res.matched).toBe(false);
    expect(res.messages).toBe(messages);
  });
});
