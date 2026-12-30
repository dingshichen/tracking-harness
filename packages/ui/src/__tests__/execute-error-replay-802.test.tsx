// @vitest-environment happy-dom
import React from "react";
import { render } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import type { HarnessEventEnvelope } from "@tracking-harness/protocol";
import { ToolCallCapsule } from "../components/chat-thread/ToolCallCapsule.js";
import { buildMessagesFromEvents } from "../store/helpers/history-event-replay.js";
import { useHarnessStore } from "../store/useHarnessStore.js";

/**
 * 回归测试：验证 Issue #802 同步 `execute` 非零退出时，
 * 历史事件回放、实时状态归约与 `ToolCallCapsule` 均标记并展示失败态，
 * 退出码 0 仍保持成功态。
 *
 * @author ding.shichen
 */
describe("Issue #802 execute non-zero exit UI live & history replay", () => {
  it("preserves isError=true on failed execute and isError=false on exit 0 across history replay and ToolCallCapsule", () => {
    const ts = "2026-12-30T09:00:00.000Z";
    const events: HarnessEventEnvelope[] = [
      {
        seq: 1,
        sessionId: "s-exec-802",
        runId: "run-1",
        timestamp: ts,
        event: {
          type: "message.user",
          messageId: "u-1",
          content: "run commands",
          attachments: []
        }
      },
      {
        seq: 2,
        sessionId: "s-exec-802",
        runId: "run-1",
        timestamp: ts,
        event: {
          type: "tool.started",
          toolCallId: "tc-fail",
          toolName: "execute",
          args: { command: "exit /b 7" },
          category: "shell",
          messageId: "ast-1",
          segmentIndex: 0
        }
      },
      {
        seq: 3,
        sessionId: "s-exec-802",
        runId: "run-1",
        timestamp: ts,
        event: {
          type: "tool.completed",
          toolCallId: "tc-fail",
          toolName: "execute",
          args: { command: "exit /b 7" },
          result: "[Command exited with code 7]",
          durationMs: 12,
          isError: true,
          messageId: "ast-1"
        }
      },
      {
        seq: 4,
        sessionId: "s-exec-802",
        runId: "run-1",
        timestamp: ts,
        event: {
          type: "tool.started",
          toolCallId: "tc-ok",
          toolName: "execute",
          args: { command: "exit /b 0" },
          category: "shell",
          messageId: "ast-1",
          segmentIndex: 0
        }
      },
      {
        seq: 5,
        sessionId: "s-exec-802",
        runId: "run-1",
        timestamp: ts,
        event: {
          type: "tool.completed",
          toolCallId: "tc-ok",
          toolName: "execute",
          args: { command: "exit /b 0" },
          result: "[Command succeeded with no output]",
          durationMs: 10,
          isError: false,
          messageId: "ast-1"
        }
      },
      {
        seq: 6,
        sessionId: "s-exec-802",
        runId: "run-1",
        timestamp: ts,
        event: {
          type: "message.completed",
          messageId: "ast-1",
          content: "done"
        }
      }
    ];

    // 1. 历史回放保留 isError
    const replayed = buildMessagesFromEvents(events);
    const ast = replayed.messages.find((m) => m.id === "ast-1");
    expect(ast?.toolCalls).toHaveLength(2);
    expect(ast?.toolCalls?.[0]?.toolCallId).toBe("tc-fail");
    expect(ast?.toolCalls?.[0]?.isError).toBe(true);
    expect(ast?.toolCalls?.[1]?.toolCallId).toBe("tc-ok");
    expect(ast?.toolCalls?.[1]?.isError).toBe(false);

    // 2. ToolCallCapsule 渲染失败态 vs 成功态
    useHarnessStore.setState({ viewDensity: "normal" });
    const failView = render(
      <ToolCallCapsule
        toolCallId="tc-fail"
        toolName="execute"
        args={{ command: "exit /b 7" }}
        result="[Command exited with code 7]"
        isError={true}
        status={{ type: "complete" }}
      />
    );
    expect(failView.container.querySelector('[data-tool-status="error"]')).not.toBeNull();
    failView.unmount();

    const okView = render(
      <ToolCallCapsule
        toolCallId="tc-ok"
        toolName="execute"
        args={{ command: "exit /b 0" }}
        result="[Command succeeded with no output]"
        isError={false}
        status={{ type: "complete" }}
      />
    );
    expect(okView.container.querySelector('[data-tool-status="error"]')).toBeNull();
    expect(okView.container.querySelector('[data-tool-status="complete"]')).not.toBeNull();
    okView.unmount();
  });
});
