import { useCallback, useMemo } from "react";
import {
  MessageNotSentError,
  useExternalStoreRuntime,
  type AppendMessage,
  type ThreadMessageLike
} from "@assistant-ui/react";
import { getEnabledModels, type SessionStatus } from "@tracking-harness/protocol";
import {
  isAwaitingInterruptStatus,
  isImChatSession,
  resolveActiveSession,
  useHarnessStore,
  type PendingInterruptState,
  type UiChatMessage
} from "../store/useHarnessStore.js";

function toThreadMessageLike(
  msg: UiChatMessage,
  options: {
    isAwaitingMessage: boolean;
    pendingInterrupt: PendingInterruptState | null;
    sessionStatus: SessionStatus;
  }
): ThreadMessageLike {
  if (msg.role === "user") {
    return {
      id: msg.id,
      role: "user",
      createdAt: new Date(msg.createdAt),
      // 仅附带附件而无文本时不塞入空文本段落，避免气泡多出空白高度
      content: msg.text.trim() ? [{ type: "text", text: msg.text }] : []
    };
  }

  const parts: Array<
    | { type: "reasoning"; text: string }
    | {
        type: "tool-call";
        toolCallId: string;
        toolName: string;
        args: Record<string, unknown>;
        result?: string;
        isError?: boolean;
        isPreliminary?: boolean;
        interrupt?: { type: "human"; payload: unknown };
      }
    | { type: "text"; text: string }
  > = [];

  if (msg.reasoning) {
    parts.push({ type: "reasoning", text: msg.reasoning });
  }
  for (const tc of msg.toolCalls) {
    const isPendingTool = tc.status === "running";
    parts.push({
      type: "tool-call",
      toolCallId: tc.toolCallId,
      toolName: tc.toolName,
      args: tc.args as never,
      result: tc.result,
      isError: tc.isError,
      ...(isPendingTool ? { isPreliminary: true } : {}),
      ...(options.isAwaitingMessage && isPendingTool
        ? {
            interrupt: {
              type: "human" as const,
              payload: options.pendingInterrupt ?? { kind: options.sessionStatus }
            }
          }
        : {})
    });
  }
  if (msg.text || parts.length === 0) {
    parts.push({ type: "text", text: msg.text });
  }

  return {
    id: msg.id,
    role: "assistant",
    createdAt: new Date(msg.createdAt),
    status: options.isAwaitingMessage
      ? { type: "requires-action", reason: "interrupt" }
      : msg.isStreaming
        ? { type: "running" }
        : { type: "complete", reason: "stop" },
    content: parts as ThreadMessageLike["content"]
  };
}

export function useHarnessRuntime() {
  const messages = useHarnessStore((s) => s.messages);
  const status = useHarnessStore((s) => s.activeSessionStatus);
  const pendingInterrupt = useHarnessStore((s) => s.pendingInterrupt);
  const sendMessage = useHarnessStore((s) => s.sendMessage);
  const abortRun = useHarnessStore((s) => s.abortRun);

  const isAwaitingSession =
    Boolean(pendingInterrupt) || isAwaitingInterruptStatus(status);

  const awaitingMessageId = useMemo(() => {
    if (!isAwaitingSession) return null;
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const m = messages[i]!;
      if (
        m.role === "assistant" &&
        (m.toolCalls.some((tc) => tc.status === "running") || m.isStreaming)
      ) {
        return m.id;
      }
    }
    return null;
  }, [isAwaitingSession, messages]);

  const onNew = useCallback(
    async (message: AppendMessage) => {
      const text = message.content
        .filter((part): part is { type: "text"; text: string } => part.type === "text")
        .map((part) => part.text)
        .join("\n")
        .trim();
      const store = useHarnessStore.getState();
      if (!text && store.pendingAttachments.length === 0) return;
      const isIm = isImChatSession(resolveActiveSession(store));
      if (!isIm && getEnabledModels(store.settings).length === 0) {
        store.setModalOpen("settings", true);
        return;
      }
      const replyTarget = isIm ? store.composerReplyTarget : null;
      const ok = await sendMessage(
        text,
        replyTarget
          ? {
              replyToMessageId: replyTarget.messageId,
              replyMode: "quote",
              replyPreview: replyTarget
            }
          : undefined
      );
      if (!ok) {
        const errMsg = useHarnessStore.getState().sessionError?.message || "发送消息失败";
        throw new MessageNotSentError(errMsg);
      }
    },
    [sendMessage]
  );

  const onCancel = useCallback(async () => {
    await abortRun();
  }, [abortRun]);

  const convertMessage = useCallback(
    (msg: UiChatMessage) =>
      toThreadMessageLike(msg, {
        isAwaitingMessage: awaitingMessageId !== null && msg.id === awaitingMessageId,
        pendingInterrupt,
        sessionStatus: status
      }),
    [awaitingMessageId, pendingInterrupt, status]
  );

  const storeAdapter = useMemo(
    () => ({
      isRunning: status === "running",
      isSendDisabled: status === "running" || isAwaitingSession,
      messages,
      convertMessage,
      onNew,
      onCancel
    }),
    [status, isAwaitingSession, messages, convertMessage, onNew, onCancel]
  );

  return useExternalStoreRuntime(storeAdapter);
}
