import { describe, expect, it } from "vitest";
import type { HarnessEventEnvelope, SessionSummary } from "@tracking-harness/protocol";
import {
  compactEventsForDetailResponse,
  reconstructSessionDetail
} from "../engine/event-history.js";

function makeSession(): SessionSummary {
  const now = "2026-12-21T00:00:00.000Z";
  return {
    id: "sess_compact_test",
    title: "测试会话",
    status: "idle",
    permissionMode: "auto",
    workspaceRoot: "/tmp/ws",
    lastSeq: 10,
    createdAt: now,
    updatedAt: now
  };
}

describe("session.get 事件压紧与 Diff 快照瘦身", () => {
  it("coalesces adjacent reasoning.delta and token.delta while preserving ** section boundaries and max seq", () => {
    const events: HarnessEventEnvelope[] = [
      {
        seq: 1,
        sessionId: "sess_compact_test",
        runId: "run_1",
        timestamp: "2026-12-21T00:00:01.000Z",
        event: { type: "reasoning.delta", messageId: "m1", delta: "**标题一**", segmentIndex: 0 }
      },
      {
        seq: 2,
        sessionId: "sess_compact_test",
        runId: "run_1",
        timestamp: "2026-12-21T00:00:02.000Z",
        event: { type: "reasoning.delta", messageId: "m1", delta: "正文A", segmentIndex: 0 }
      },
      {
        seq: 3,
        sessionId: "sess_compact_test",
        runId: "run_1",
        timestamp: "2026-12-21T00:00:03.000Z",
        event: { type: "reasoning.delta", messageId: "m1", delta: "正文B。", segmentIndex: 0 }
      },
      {
        seq: 4,
        sessionId: "sess_compact_test",
        runId: "run_1",
        timestamp: "2026-12-21T00:00:04.000Z",
        event: { type: "reasoning.delta", messageId: "m1", delta: "**标题二**", segmentIndex: 0 }
      },
      {
        seq: 5,
        sessionId: "sess_compact_test",
        runId: "run_1",
        timestamp: "2026-12-21T00:00:05.000Z",
        event: { type: "reasoning.delta", messageId: "m1", delta: "续写内容", segmentIndex: 0 }
      },
      {
        seq: 6,
        sessionId: "sess_compact_test",
        runId: "run_1",
        timestamp: "2026-12-21T00:00:06.000Z",
        event: { type: "token.delta", messageId: "m1", delta: "你好，", segmentIndex: 1 }
      },
      {
        seq: 7,
        sessionId: "sess_compact_test",
        runId: "run_1",
        timestamp: "2026-12-21T00:00:07.000Z",
        event: { type: "token.delta", messageId: "m1", delta: "世界！", segmentIndex: 1 }
      }
    ];

    const compacted = compactEventsForDetailResponse(events);
    expect(compacted).toHaveLength(3);

    expect(compacted[0]!.seq).toBe(3);
    expect(compacted[0]!.event).toEqual({
      type: "reasoning.delta",
      messageId: "m1",
      delta: "**标题一**正文A正文B。",
      segmentIndex: 0
    });

    // 以 ** 开头的新小节标题必须保留独立切分边界
    expect(compacted[1]!.seq).toBe(5);
    expect(compacted[1]!.event).toEqual({
      type: "reasoning.delta",
      messageId: "m1",
      delta: "**标题二**续写内容",
      segmentIndex: 0
    });

    expect(compacted[2]!.seq).toBe(7);
    expect(compacted[2]!.event).toEqual({
      type: "token.delta",
      messageId: "m1",
      delta: "你好，世界！",
      segmentIndex: 1
    });
  });

  it("strips beforeContent and afterContent from detail.diffs and detail.events without mutating original events", () => {
    const originalDiffEvent: HarnessEventEnvelope = {
      seq: 1,
      sessionId: "sess_compact_test",
      runId: "run_1",
      timestamp: "2026-12-21T00:00:01.000Z",
      event: {
        type: "diff.recorded",
        diff: {
          diffId: "diff_1",
          filePath: "/src/app.ts",
          additions: 1,
          deletions: 1,
          patch: "@@ -1 +1 @@\n-old\n+new\n",
          beforeContent: "a".repeat(50_000),
          afterContent: "b".repeat(50_000),
          existedBefore: true,
          timestamp: "2026-12-21T00:00:01.000Z"
        }
      }
    };

    const detail = reconstructSessionDetail(makeSession(), [originalDiffEvent]);
    expect(detail.diffs).toHaveLength(1);
    expect(detail.diffs[0]!.patch).toContain("+new");
    expect(detail.diffs[0]!.beforeContent).toBeUndefined();
    expect(detail.diffs[0]!.afterContent).toBeUndefined();

    const detailEv = detail.events[0]!.event;
    expect(detailEv.type).toBe("diff.recorded");
    if (detailEv.type === "diff.recorded") {
      expect(detailEv.diff.beforeContent).toBeUndefined();
      expect(detailEv.diff.afterContent).toBeUndefined();
      expect(detailEv.diff.patch).toContain("+new");
    }

    // 原始事件对象未被原地篡改（保证服务端回滚逻辑不受影响）
    if (originalDiffEvent.event.type === "diff.recorded") {
      expect(originalDiffEvent.event.diff.beforeContent?.length).toBe(50_000);
    }
  });
});
