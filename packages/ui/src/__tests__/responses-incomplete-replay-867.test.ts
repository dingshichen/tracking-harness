import { describe, expect, it } from "vitest";
import type { HarnessEventEnvelope } from "@tracking-harness/protocol";
import { buildMessagesFromEvents } from "../store/helpers/history-event-replay.js";

/**
 * 历史事件回放 OpenAI Responses response.incomplete 截断状态与半截文本保留回归测试 (#867)。
 * @author ding.shichen
 */
describe("history replay response.incomplete retention (#867)", () => {
  it("preserves partial streamed text and surfaces truncation error reason on replay", () => {
    const events: HarnessEventEnvelope[] = [
      {
        seq: 1,
        sessionId: "sess_inc_867",
        runId: "run_1",
        timestamp: "2026-12-31T14:32:51.000Z",
        event: {
          type: "message.user",
          messageId: "usr_1",
          content: "Write a detailed report",
          attachments: []
        }
      },
      {
        seq: 2,
        sessionId: "sess_inc_867",
        runId: "run_1",
        timestamp: "2026-12-31T14:32:51.100Z",
        event: {
          type: "token.delta",
          messageId: "ast_1",
          delta: "unfinished",
          segmentIndex: 0
        }
      },
      {
        seq: 3,
        sessionId: "sess_inc_867",
        runId: "run_1",
        timestamp: "2026-12-31T14:32:51.200Z",
        event: {
          type: "error",
          code: "ENGINE_EXECUTION_ERROR",
          message: "OpenAI Responses 输出未完成（max_output_tokens）：已达到最大输出长度上限，回答被截断。",
          recoverable: true
        }
      },
      {
        seq: 4,
        sessionId: "sess_inc_867",
        runId: "run_1",
        timestamp: "2026-12-31T14:32:51.210Z",
        event: {
          type: "session.status",
          status: "error",
          reason: "OpenAI Responses 输出未完成（max_output_tokens）：已达到最大输出长度上限，回答被截断。"
        }
      }
    ];

    const replayed = buildMessagesFromEvents(events, "error");
    expect(replayed.messages).toHaveLength(2);
    const assistantMsg = replayed.messages[1]!;
    expect(assistantMsg.role).toBe("assistant");
    expect(assistantMsg.text).toBe("unfinished");
    expect(assistantMsg.isStreaming).toBe(false);
    expect(replayed.sessionError).toBeDefined();
    expect(replayed.sessionError?.message).toContain("max_output_tokens");
  });
});
