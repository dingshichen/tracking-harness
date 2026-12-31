import { beforeEach, describe, expect, it } from "vitest";
import type { HarnessEventEnvelope, SessionSummary } from "@tracking-harness/protocol";
import { useHarnessStore } from "../store/useHarnessStore.js";
import type { HarnessUiState } from "../store/types.js";
import { reduceLiveMessageAndStatusEvent } from "../store/helpers/live-message-event-reducer.js";
import { collectActiveEvents } from "../store/helpers/active-event-log.js";
import { buildCachedActiveSnapshotFromState } from "../store/helpers/session-cache-and-drafts.js";
import { mergeUsageIntoSessionSummary } from "../utils/token-usage.js";

function makeSession(id: string): SessionSummary {
  const now = "2026-12-30T14:00:00.000Z";
  return {
    id,
    title: `会话 ${id}`,
    status: "running",
    workspaceRoot: "/workspace",
    createdAt: now,
    updatedAt: now,
    lastSeq: 0,
    permissionMode: "auto"
  };
}

function makeHistoryEvents(sessionId: string, count: number): HarnessEventEnvelope[] {
  const out = new Array<HarnessEventEnvelope>(count);
  for (let i = 0; i < count; i += 1) {
    out[i] = {
      sessionId,
      runId: "run_hist",
      seq: i + 1,
      timestamp: "2026-12-30T14:00:00.000Z",
      event: {
        type: "token.delta",
        messageId: "ast_hist",
        delta: "x"
      }
    };
  }
  return out;
}

describe("Issue #845: 工作台流式增量不复制整段 activeEvents 历史且完整保留回放/回退/缓存行为", () => {
  beforeEach(() => {
    useHarnessStore.setState({
      sessions: [],
      localSessions: [],
      cloudSessions: [],
      activeSessionId: null,
      activeSessionStatus: "idle",
      activeEvents: [],
      activeEventAppendLog: null,
      messages: [],
      checkpoints: [],
      lastSeenSeq: 0
    });
  });

  it("纯 reducer 在大历史下追加 250 条 token.delta / reasoning.delta 不复制 activeEvents，且 100k 历史耗时与 1k 历史同阶", () => {
    const runBatch = (historySize: number) => {
      const sessionId = `s_${historySize}`;
      const history = makeHistoryEvents(sessionId, historySize);
      const baseState: HarnessUiState = {
        ...useHarnessStore.getState(),
        sessions: [makeSession(sessionId)],
        activeSessionId: sessionId,
        activeSessionStatus: "running",
        activeEvents: history,
        activeEventAppendLog: null,
        messages: [
          {
            id: "u_1",
            role: "user",
            text: "hello",
            toolCalls: [],
            diffs: [],
            artifacts: [],
            createdAt: "2026-12-30T14:00:00.000Z",
            seq: 1
          }
        ],
        lastSeenSeq: historySize
      };

      const start = performance.now();
      let cur: HarnessUiState = baseState;
      for (let i = 1; i <= 250; i += 1) {
        const env: HarnessEventEnvelope = {
          sessionId,
          runId: "run_live",
          seq: historySize + i,
          timestamp: "2026-12-30T14:01:00.000Z",
          event:
            i % 2 === 1
              ? { type: "reasoning.delta", messageId: "ast_live", delta: `r${i}` }
              : { type: "token.delta", messageId: "ast_live", delta: `t${i}` }
        };
        const patch = reduceLiveMessageAndStatusEvent(cur, env);
        // 关键不变量：流式增量绝不再重写/复制 activeEvents 数组
        expect(patch.activeEvents).toBeUndefined();
        cur = { ...cur, ...patch };
      }
      const elapsedMs = performance.now() - start;
      return { cur, history, elapsedMs };
    };

    const small = runBatch(1_000);
    const large = runBatch(100_000);

    // 基础历史数组保持原始引用，未被复制
    expect(large.cur.activeEvents).toBe(large.history);
    expect(large.cur.lastSeenSeq).toBe(100_250);

    const ast = large.cur.messages.find((m) => m.id === "ast_live");
    expect(ast?.text).toContain("t2");
    expect(ast?.text).toContain("t250");
    expect(ast?.reasoning).toContain("r1");
    expect(ast?.reasoning).toContain("r249");

    // 按需物化可完整取回全部 100,250 条事件且顺序与 seq 一致
    const materialized = collectActiveEvents(large.cur);
    expect(materialized).toHaveLength(100_250);
    expect(materialized[0]?.seq).toBe(1);
    expect(materialized[100_249]?.seq).toBe(100_250);

    // 100,000 条历史下追加 250 条增量不再随历史长度呈 O(N*K) 退化
    expect(large.elapsedMs).toBeLessThan(Math.max(80, small.elapsedMs * 10));
  });

  it("store applyEventEnvelope 保留重连水位、回退（session.rewound）、会话快照缓存与重置隔离", () => {
    const sessionId = "s_rewind";
    const initialHistory: HarnessEventEnvelope[] = [
      {
        sessionId,
        runId: "r1",
        seq: 1,
        timestamp: "2026-12-30T14:00:00.000Z",
        event: { type: "message.user", messageId: "u1", content: "第一轮问题", attachments: [] }
      },
      {
        sessionId,
        runId: "r1",
        seq: 2,
        timestamp: "2026-12-30T14:00:01.000Z",
        event: { type: "message.completed", messageId: "a1", content: "第一轮回答" }
      }
    ];

    useHarnessStore.setState({
      sessions: [makeSession(sessionId)],
      activeSessionId: sessionId,
      activeSessionStatus: "idle",
      activeEvents: initialHistory,
      activeEventAppendLog: null,
      messages: [
        {
          id: "u1",
          role: "user",
          text: "第一轮问题",
          toolCalls: [],
          diffs: [],
          artifacts: [],
          createdAt: "2026-12-30T14:00:00.000Z",
          seq: 1
        },
        {
          id: "a1",
          role: "assistant",
          text: "第一轮回答",
          toolCalls: [],
          diffs: [],
          artifacts: [],
          createdAt: "2026-12-30T14:00:01.000Z",
          seq: 2
        }
      ],
      lastSeenSeq: 2
    });

    const apply = useHarnessStore.getState().applyEventEnvelope;
    apply({
      sessionId,
      runId: "r2",
      seq: 3,
      timestamp: "2026-12-30T14:00:02.000Z",
      event: { type: "message.user", messageId: "u2", content: "第二轮问题", attachments: [] }
    });
    apply({
      sessionId,
      runId: "r2",
      seq: 4,
      timestamp: "2026-12-30T14:00:03.000Z",
      event: { type: "token.delta", messageId: "a2", delta: "第二轮" }
    });
    apply({
      sessionId,
      runId: "r2",
      seq: 5,
      timestamp: "2026-12-30T14:00:04.000Z",
      event: { type: "token.delta", messageId: "a2", delta: "流式输出" }
    });

    // 重连水位更新，但 activeEvents 仍保持原引用未拷贝
    expect(useHarnessStore.getState().lastSeenSeq).toBe(5);
    expect(useHarnessStore.getState().activeEvents).toBe(initialHistory);

    // 切走会话前生成内存缓存快照，完整包含基础历史 + 实时增量
    const cachedSnap = buildCachedActiveSnapshotFromState(useHarnessStore.getState());
    expect(cachedSnap?.events.map((e) => e.seq)).toEqual([1, 2, 3, 4, 5]);
    expect(cachedSnap?.lastSeenSeq).toBe(5);

    // 触发 session.rewound 回退到 seq=2，完整重建为仅保留第一轮并清空追加日志
    apply({
      sessionId,
      runId: "r2",
      seq: 6,
      timestamp: "2026-12-30T14:00:05.000Z",
      event: {
        type: "session.rewound",
        toSeq: 2,
        restoredFiles: []
      }
    });

    const afterRewind = useHarnessStore.getState();
    expect(afterRewind.lastSeenSeq).toBe(6);
    expect(afterRewind.activeEventAppendLog).toBeNull();
    expect(afterRewind.activeEvents.map((e) => e.seq)).toEqual([1, 2, 6]);
    expect(afterRewind.messages.map((m) => m.id)).toEqual(["u1", "a1"]);

    // 若外部直接替换 activeEvents（如切换会话/测试重置），旧 appendLog 自动失效不会串入
    apply({
      sessionId,
      runId: "r3",
      seq: 7,
      timestamp: "2026-12-30T14:00:06.000Z",
      event: { type: "token.delta", messageId: "a3", delta: "stale" }
    });
    expect(useHarnessStore.getState().activeEventAppendLog).not.toBeNull();
    const freshBase: HarnessEventEnvelope[] = [];
    useHarnessStore.setState({ activeEvents: freshBase });
    expect(collectActiveEvents(useHarnessStore.getState())).toEqual([]);
  });

  it("Issue #837 前端互补校验：mergeUsageIntoSessionSummary 按 modelId 区分不同自定义供应商同名模型", () => {
    let agg = mergeUsageIntoSessionSummary(null, {
      inputTokens: 6,
      outputTokens: 4,
      cachedInputTokens: 0,
      reasoningTokens: 0,
      totalTokens: 10,
      source: "local_direct",
      providerType: "openai",
      modelId: "vendor-a",
      modelKey: "shared-alias",
      modelLabel: "Vendor A"
    });
    agg = mergeUsageIntoSessionSummary(agg, {
      inputTokens: 5,
      outputTokens: 5,
      cachedInputTokens: 0,
      reasoningTokens: 0,
      totalTokens: 10,
      source: "local_direct",
      providerType: "openai",
      modelId: "vendor-b",
      modelKey: "shared-alias",
      modelLabel: "Vendor B"
    });
    expect(agg.totalTokens).toBe(20);
    expect(agg.byModel).toHaveLength(2);
    expect(agg.byModel.map((m) => m.modelId).sort()).toEqual(["vendor-a", "vendor-b"]);
  });
});
