import { describe, expect, it } from "vitest";
import {
  reconstructExportMessages,
  type HarnessEventEnvelope
} from "@tracking-harness/protocol";
import { buildMessagesFromEvents } from "../store/helpers/history-event-replay.js";
import { reduceLiveMessageAndStatusEvent } from "../store/helpers/live-message-event-reducer.js";
import { resetSegmentsOnMessageReset } from "../store/helpers/message-segment-reducers.js";
import { useHarnessStore } from "../store/useHarnessStore.js";
import type { HarnessUiState, UiTimelineSegment } from "../store/types.js";

/**
 * 回归测试：验证 Issue #795 在主模型流式中断触发 `message.reset` 回退到备用模型时，
 * 历史事件回放与时间线分段裁剪能够清除半截旧输出且保留前置已完成工具段。
 *
 * @author ding.shichen
 */
describe("Issue #795 message.reset UI replay & segment reset", () => {
  it("clears partial primary text and reasoning on message.reset during replay", () => {
    const ts = "2026-12-30T08:00:00.000Z";
    const events: HarnessEventEnvelope[] = [
      {
        seq: 1,
        sessionId: "s-fallback-ui",
        runId: "run-1",
        timestamp: ts,
        event: {
          type: "message.user",
          messageId: "u-1",
          content: "Hello",
          attachments: []
        }
      },
      {
        seq: 2,
        sessionId: "s-fallback-ui",
        runId: "run-1",
        timestamp: ts,
        event: {
          type: "reasoning.delta",
          messageId: "ast-1",
          delta: "Primary thinking...",
          segmentIndex: 0
        }
      },
      {
        seq: 3,
        sessionId: "s-fallback-ui",
        runId: "run-1",
        timestamp: ts,
        event: {
          type: "token.delta",
          messageId: "ast-1",
          delta: "PRIMARY PART. ",
          segmentIndex: 1
        }
      },
      {
        seq: 4,
        sessionId: "s-fallback-ui",
        runId: "run-1",
        timestamp: ts,
        event: {
          type: "message.reset",
          messageId: "ast-1",
          content: "",
          segmentIndex: 0,
          segmentKind: "none",
          reason: "model_fallback"
        }
      },
      {
        seq: 5,
        sessionId: "s-fallback-ui",
        runId: "run-1",
        timestamp: ts,
        event: {
          type: "token.delta",
          messageId: "ast-1",
          delta: "FALLBACK ANSWER",
          segmentIndex: 0
        }
      },
      {
        seq: 6,
        sessionId: "s-fallback-ui",
        runId: "run-1",
        timestamp: ts,
        event: {
          type: "message.completed",
          messageId: "ast-1",
          content: "FALLBACK ANSWER"
        }
      }
    ];

    const replayed = buildMessagesFromEvents(events, "idle");
    const ast = replayed.messages.find((m) => m.id === "ast-1");
    expect(ast).toBeDefined();
    expect(ast?.text).toBe("FALLBACK ANSWER");
    expect(ast?.reasoning).toBeUndefined();
    expect(ast?.segments).toEqual([
      {
        id: "seg_txt_0",
        kind: "text",
        text: "FALLBACK ANSWER"
      }
    ]);

    // 同步验证实时事件归约路径在收到 message.reset 后立即清空旧片段，流式过程中不拼接主备正文
    let liveState: HarnessUiState = {
      ...useHarnessStore.getState(),
      activeSessionId: "s-fallback-ui",
      activeSessionStatus: "running",
      lastSeenSeq: 0,
      activeEvents: [],
      messages: []
    };

    for (const env of events.slice(0, 5)) {
      const patch = reduceLiveMessageAndStatusEvent(liveState, env);
      liveState = { ...liveState, ...patch };
    }
    const streamingAst = liveState.messages.find((m) => m.id === "ast-1");
    expect(streamingAst?.text).toBe("FALLBACK ANSWER");
    expect(streamingAst?.reasoning).toBeUndefined();
    expect(streamingAst?.segments).toEqual([
      { id: "seg_txt_0", kind: "text", text: "FALLBACK ANSWER" }
    ]);

    // 同步验证协议层会话导出重建也遵循 message.reset（不残留 PRIMARY PART.）
    const exportedMsgs = reconstructExportMessages(events);
    const exportedAst = exportedMsgs.find((m) => m.id === "ast-1");
    expect(exportedAst?.content).toBe("FALLBACK ANSWER");
    expect(exportedAst?.reasoning).toBeUndefined();
  });

  it("preserves prior tool activity segments while trimming only failed second-step output", () => {
    const segments: UiTimelineSegment[] = [
      { id: "seg_txt_0", kind: "text", text: "Checking file..." },
      {
        id: "seg_act_1",
        kind: "activity",
        reasoning: "Need to inspect",
        toolCallIds: ["tc_1"],
        startedAt: "2026-12-30T08:00:00.000Z",
        completedAt: "2026-12-30T08:00:01.000Z"
      },
      { id: "seg_txt_2", kind: "text", text: "PRIMARY PART. " }
    ];

    const reset = resetSegmentsOnMessageReset(segments, "Checking file...", "Need to inspect");
    expect(reset).toEqual([
      { id: "seg_txt_0", kind: "text", text: "Checking file..." },
      {
        id: "seg_act_1",
        kind: "activity",
        reasoning: "Need to inspect",
        toolCallIds: ["tc_1"],
        startedAt: "2026-12-30T08:00:00.000Z",
        completedAt: "2026-12-30T08:00:01.000Z"
      }
    ]);
  });
});
