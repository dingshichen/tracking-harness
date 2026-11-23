import { useCallback, useMemo } from "react";
import {
  MessageNotSentError,
  useExternalStoreRuntime,
  type AppendMessage,
  type ThreadMessageLike
} from "@assistant-ui/react";
import { getEnabledModels } from "@tracking-harness/protocol";
import { useHarnessStore, type UiChatMessage } from "../store/useHarnessStore.js";

function toThreadMessageLike(msg: UiChatMessage): ThreadMessageLike {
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
      }
    | { type: "text"; text: string }
  > = [];

  if (msg.reasoning) {
    parts.push({ type: "reasoning", text: msg.reasoning });
  }
  for (const tc of msg.toolCalls) {
    parts.push({
      type: "tool-call",
      toolCallId: tc.toolCallId,
      toolName: tc.toolName,
      args: tc.args as never,
      result: tc.result,
      isError: tc.isError
    });
  }
  if (msg.text || parts.length === 0) {
    parts.push({ type: "text", text: msg.text });
  }

  return {
    id: msg.id,
    role: "assistant",
    createdAt: new Date(msg.createdAt),
    status: msg.isStreaming ? { type: "running" } : { type: "complete", reason: "stop" },
    content: parts as ThreadMessageLike["content"]
  };
}

export function useHarnessRuntime() {
  const messages = useHarnessStore((s) => s.messages);
  const status = useHarnessStore((s) => s.activeSessionStatus);
  const sendMessage = useHarnessStore((s) => s.sendMessage);
  const abortRun = useHarnessStore((s) => s.abortRun);

  const onNew = useCallback(
    async (message: AppendMessage) => {
      const text = message.content
        .filter((part): part is { type: "text"; text: string } => part.type === "text")
        .map((part) => part.text)
        .join("\n")
        .trim();
      const store = useHarnessStore.getState();
      if (!text && store.pendingAttachments.length === 0) return;
      if (getEnabledModels(store.settings).length === 0) {
        store.setModalOpen("settings", true);
        return;
      }
      const ok = await sendMessage(text);
      if (!ok) {
        const errMsg = useHarnessStore.getState().sessionError?.message || "Failed to send message";
        throw new MessageNotSentError(errMsg);
      }
    },
    [sendMessage]
  );

  const onCancel = useCallback(async () => {
    await abortRun();
  }, [abortRun]);

  const convertMessage = useCallback(
    (msg: UiChatMessage) => toThreadMessageLike(msg),
    []
  );

  const storeAdapter = useMemo(
    () => ({
      isRunning: status === "running",
      messages,
      convertMessage,
      onNew,
      onCancel
    }),
    [status, messages, convertMessage, onNew, onCancel]
  );

  return useExternalStoreRuntime(storeAdapter);
}
