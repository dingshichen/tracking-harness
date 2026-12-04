import React, { useEffect, useState } from "react";
import { Loader2, MessageSquare, Send, X } from "lucide-react";
import type { HarnessEventEnvelope } from "@tracking-harness/protocol";
import { Button, Textarea } from "../primitives/index.js";
import { useHarnessStore } from "../store/useHarnessStore.js";
import { getTicketStateDisplay, ticketToneBadgeClass } from "../utils/superagent-labels.js";
import { MarkdownContent } from "./MarkdownContent.js";

function formatThreadTime(iso: string): string {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return "";
  return new Date(ms).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" });
}

interface ThreadMessageView {
  key: string;
  senderName: string;
  isBot: boolean;
  content: string;
  timestamp: string;
}

function mapEnvelopeToThreadMessage(env: HarnessEventEnvelope): ThreadMessageView | null {
  const ev = env.event;
  if (ev.type === "message.user") {
    return {
      key: `u_${env.seq}_${ev.messageId}`,
      senderName: ev.sender?.name || "我",
      isBot: false,
      content: ev.content,
      timestamp: env.timestamp
    };
  }
  if (ev.type === "message.completed") {
    return {
      key: `a_${env.seq}_${ev.messageId}`,
      senderName: ev.sender?.name || "助手",
      isBot: true,
      content: ev.content,
      timestamp: env.timestamp
    };
  }
  return null;
}

/**
 * Super-agent 话题侧边抽屉：展示话题根消息、关联任务工单、全部话题回复与独立回复输入框。
 * 在话题内发送回复会自动携带 replyToMessageId 直达对应 Worker 快路径。
 * @author ding.shichen
 */
export const ThreadPanel: React.FC<{ compact?: boolean }> = ({ compact = false }) => {
  const activeThreadRootId = useHarnessStore((s) => s.activeThreadRootId);
  const activeThreadRootEvent = useHarnessStore((s) => s.activeThreadRootEvent);
  const activeThreadEvents = useHarnessStore((s) => s.activeThreadEvents);
  const activeThreadTickets = useHarnessStore((s) => s.activeThreadTickets);
  const activeThreadLoading = useHarnessStore((s) => s.activeThreadLoading);
  const closeThread = useHarnessStore((s) => s.closeThread);
  const sendThreadReply = useHarnessStore((s) => s.sendThreadReply);
  const openTicketDetail = useHarnessStore((s) => s.openTicketDetail);
  const setImRightPanelTab = useHarnessStore((s) => s.setImRightPanelTab);
  const setRightInspectorOpen = useHarnessStore((s) => s.setRightInspectorOpen);

  const [draft, setDraft] = useState("");
  const [sending, setSending] = useState(false);

  useEffect(() => {
    setDraft("");
  }, [activeThreadRootId]);

  useEffect(() => {
    if (!activeThreadRootId) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || document.querySelector('[data-modal-backdrop="true"]')) return;
      if (e.key === "Escape") {
        e.preventDefault();
        closeThread();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [activeThreadRootId, closeThread]);

  if (!activeThreadRootId) return null;

  const rootMsg = activeThreadRootEvent ? mapEnvelopeToThreadMessage(activeThreadRootEvent) : null;
  const replyMsgs = activeThreadEvents
    .filter((env) => {
      if (env.event.type === "message.user" || env.event.type === "message.completed") {
        return env.event.messageId !== activeThreadRootId;
      }
      return false;
    })
    .map(mapEnvelopeToThreadMessage)
    .filter((m): m is ThreadMessageView => m !== null);

  const handleSend = async () => {
    const trimmed = draft.trim();
    if (!trimmed || sending) return;
    setSending(true);
    try {
      const ok = await sendThreadReply(activeThreadRootId, trimmed);
      if (ok) {
        setDraft("");
      }
    } finally {
      setSending(false);
    }
  };

  return (
    <aside
      aria-label="话题回复"
      data-testid="im-thread-panel"
      className={`flex h-full shrink-0 flex-col border-l border-subtle bg-sidebar ${
        compact ? "w-[320px] max-w-[92vw]" : "w-[360px]"
      }`}
    >
      <div className="flex h-11 shrink-0 items-center justify-between gap-2 border-b border-subtle px-3">
        <div className="flex min-w-0 items-center gap-1.5 text-xs font-medium text-fg">
          <MessageSquare className="h-3.5 w-3.5 shrink-0 text-accent" aria-hidden="true" />
          <span className="truncate">话题</span>
          {replyMsgs.length > 0 && (
            <span className="text-fg-muted">（{replyMsgs.length} 条回复）</span>
          )}
        </div>
        <button
          type="button"
          data-testid="im-thread-close-btn"
          aria-label="关闭话题"
          onClick={closeThread}
          className="flex h-6 w-6 shrink-0 items-center justify-center rounded-lg text-fg-secondary transition hover:bg-hover hover:text-fg"
        >
          <X className="h-3.5 w-3.5" aria-hidden="true" />
        </button>
      </div>

      {activeThreadTickets.length > 0 && (
        <div className="flex flex-wrap items-center gap-1.5 border-b border-subtle px-3 py-2">
          {activeThreadTickets.map((t) => {
            const info = getTicketStateDisplay(t.state);
            return (
              <button
                key={t.ticketId}
                type="button"
                data-testid={`thread-ticket-pill-${t.ticketId}`}
                onClick={() => {
                  closeThread();
                  setImRightPanelTab("tasks");
                  setRightInspectorOpen(true);
                  void openTicketDetail(t.botId, t.ticketId);
                }}
                className="inline-flex max-w-full items-center gap-1.5 rounded-full border border-subtle bg-elevated px-2.5 py-0.5 text-[11px] hover:border-strong"
              >
                <span className="max-w-36 truncate text-fg">{t.title}</span>
                <span
                  className={`rounded-full px-1.5 py-0.5 text-[10px] font-medium ${ticketToneBadgeClass(info.tone)}`}
                >
                  {info.label}
                </span>
              </button>
            );
          })}
        </div>
      )}

      <div className="min-h-0 flex-1 space-y-3 overflow-y-auto px-3 py-3 text-xs slim-scroll">
        {activeThreadLoading ? (
          <div className="flex items-center justify-center gap-2 py-8 text-fg-muted">
            <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
            <span>加载话题…</span>
          </div>
        ) : (
          <>
            {rootMsg && (
              <div
                data-testid="im-thread-root-message"
                className="rounded-xl border border-strong bg-elevated p-3"
              >
                <div className="mb-1 flex items-center justify-between gap-2 text-[11px] text-fg-muted">
                  <span className="font-medium text-fg">{rootMsg.senderName}</span>
                  <span>{formatThreadTime(rootMsg.timestamp)}</span>
                </div>
                <div className="text-xs leading-relaxed text-fg">
                  <MarkdownContent content={rootMsg.content} />
                </div>
              </div>
            )}

            {replyMsgs.length === 0 ? (
              <div className="py-4 text-center text-[11px] text-fg-muted">暂无话题回复</div>
            ) : (
              <div className="space-y-2" data-testid="im-thread-replies">
                {replyMsgs.map((msg) => (
                  <div
                    key={msg.key}
                    className={`rounded-xl border p-2.5 ${
                      msg.isBot
                        ? "border-subtle bg-elevated"
                        : "border-subtle bg-composer"
                    }`}
                  >
                    <div className="mb-1 flex items-center justify-between gap-2 text-[11px] text-fg-muted">
                      <span className="font-medium text-fg">{msg.senderName}</span>
                      <span>{formatThreadTime(msg.timestamp)}</span>
                    </div>
                    <div className="text-xs leading-relaxed text-fg">
                      <MarkdownContent content={msg.content} />
                    </div>
                  </div>
                ))}
              </div>
            )}
          </>
        )}
      </div>

      <div className="shrink-0 border-t border-subtle p-2.5">
        <div className="flex items-end gap-1.5">
          <Textarea
            rows={2}
            aria-label="回复当前话题"
            data-testid="im-thread-reply-input"
            placeholder="在话题中回复…"
            disabled={sending}
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                void handleSend();
              }
            }}
            className="min-h-0 flex-1 resize-none text-xs"
          />
          <Button
            type="button"
            variant="primary"
            size="xs"
            aria-label="发送话题回复"
            data-testid="im-thread-reply-send-btn"
            disabled={sending || !draft.trim()}
            onClick={() => void handleSend()}
            className="h-8 w-8 shrink-0 p-0"
          >
            <Send className="h-3.5 w-3.5" aria-hidden="true" />
          </Button>
        </div>
      </div>
    </aside>
  );
};
