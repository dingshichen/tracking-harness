import React, { useEffect, useState } from "react";
import { Loader2, MessageSquare, Send, X } from "lucide-react";
import type {
  AuthUser,
  BotAvatar,
  BotSummary,
  BotTicketCard,
  HarnessEventEnvelope,
  OrgDirectoryMember,
  SessionSummary
} from "@tracking-harness/protocol";
import { useShallow } from "zustand/react/shallow";
import type { IPlatformBridge } from "../bridge/platform-bridge.js";
import { Button, Textarea } from "../primitives/index.js";
import { useHarnessStore } from "../store/useHarnessStore.js";
import {
  getTicketStateDisplay,
  isTicketActivelyRunning,
  ticketToneBadgeClass
} from "../utils/superagent-labels.js";
import { BotAvatarView, ParticipantAvatarView } from "./BotAvatar.js";
import { DesktopWindowControls } from "./DesktopWindowControls.js";
import { MarkdownContent } from "./MarkdownContent.js";

function formatThreadTime(iso: string): string {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return "";
  return new Date(ms).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" });
}

interface ThreadMessageView {
  key: string;
  senderKind: "user" | "bot";
  senderId?: string;
  senderName: string;
  senderAvatar?: BotAvatar;
  isSelf: boolean;
  content: string;
  timestamp: string;
}

function mapEnvelopeToThreadMessage(
  env: HarnessEventEnvelope,
  ctx: {
    activeSession?: SessionSummary;
    currentUser: AuthUser | null;
    bots: BotSummary[];
    orgMembers: OrgDirectoryMember[];
    activeThreadTickets: BotTicketCard[];
  }
): ThreadMessageView | null {
  const ev = env.event;
  if (ev.type === "message.user") {
    const senderId = ev.sender?.id ?? ctx.currentUser?.id;
    const isSelf =
      !ev.sender?.id || !ctx.currentUser?.id || ev.sender.id === ctx.currentUser.id;
    const participantUser = senderId
      ? ctx.activeSession?.participants?.find((p) => p.type === "user" && p.id === senderId)
      : undefined;
    const orgMember = senderId
      ? ctx.orgMembers.find((m) => m.userId === senderId)
      : undefined;
    const senderName =
      ev.sender?.name ||
      orgMember?.displayName ||
      participantUser?.name ||
      (isSelf ? ctx.currentUser?.displayName : undefined) ||
      "我";
    const senderAvatar =
      ev.sender?.avatar ??
      orgMember?.avatar ??
      participantUser?.avatar;
    return {
      key: `u_${env.seq}_${ev.messageId}`,
      senderKind: "user",
      senderId,
      senderName,
      senderAvatar,
      isSelf,
      content: ev.content,
      timestamp: env.timestamp
    };
  }
  if (ev.type === "message.completed") {
    const dmBotParticipant =
      ctx.activeSession?.kind === "bot_dm"
        ? ctx.activeSession.participants?.find((p) => p.type === "bot")
        : undefined;
    const senderId =
      ev.sender?.id ?? dmBotParticipant?.id ?? ctx.activeThreadTickets[0]?.botId;
    const liveBot = senderId ? ctx.bots.find((b) => b.id === senderId) : undefined;
    const participantBot = senderId
      ? ctx.activeSession?.participants?.find((p) => p.type === "bot" && p.id === senderId)
      : dmBotParticipant;
    const ticketBot = ctx.activeThreadTickets.find(
      (t) => !senderId || t.botId === senderId
    );
    const senderName =
      liveBot?.name ||
      participantBot?.name ||
      ev.sender?.name ||
      ticketBot?.botName ||
      (ctx.activeSession?.kind === "bot_dm" ? ctx.activeSession.title : "") ||
      "Bot";
    const senderAvatar =
      liveBot?.avatar ?? participantBot?.avatar ?? ev.sender?.avatar;
    return {
      key: `a_${env.seq}_${ev.messageId}`,
      senderKind: "bot",
      senderName,
      senderAvatar,
      isSelf: false,
      content: ev.content,
      timestamp: env.timestamp
    };
  }
  return null;
}

export interface ThreadPanelProps {
  compact?: boolean;
  platformBridge?: IPlatformBridge;
  showWindowControls?: boolean;
  deferEscape?: boolean;
  onOpenTicketFromThread?: () => void;
}

/**
 * Super-agent 话题侧边抽屉：展示话题根消息、关联任务工单、全部话题回复与独立回复输入框。
 * 打开话题时与右侧栏并发共存；在话题内发送回复自动携带 replyToMessageId 直达对应 Worker 快路径。
 * @author ding.shichen
 */
export const ThreadPanel: React.FC<ThreadPanelProps> = ({
  compact = false,
  platformBridge,
  showWindowControls = false,
  deferEscape = false,
  onOpenTicketFromThread
}) => {
  const activeThreadRootId = useHarnessStore((s) => s.activeThreadRootId);
  const activeThreadRootEvent = useHarnessStore((s) => s.activeThreadRootEvent);
  const activeThreadEvents = useHarnessStore((s) => s.activeThreadEvents);
  const activeThreadTickets = useHarnessStore((s) => s.activeThreadTickets);
  const activeThreadLoading = useHarnessStore((s) => s.activeThreadLoading);
  const activeThreadError = useHarnessStore((s) => s.activeThreadError);
  const openThread = useHarnessStore((s) => s.openThread);
  const activeSession = useHarnessStore(
    useShallow((s) => s.sessions.find((item) => item.id === s.activeSessionId))
  );
  const currentUser = useHarnessStore((s) => s.currentUser);
  const bots = useHarnessStore((s) => s.bots);
  const orgMembers = useHarnessStore((s) => s.orgMembers);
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
    if (!activeThreadRootId || deferEscape) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || document.querySelector('[data-modal-backdrop="true"]')) return;
      if (e.key === "Escape") {
        e.preventDefault();
        closeThread();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [activeThreadRootId, closeThread, deferEscape]);

  if (!activeThreadRootId) return null;

  const senderCtx = {
    activeSession,
    currentUser,
    bots,
    orgMembers,
    activeThreadTickets
  };
  const rootMsg = activeThreadRootEvent
    ? mapEnvelopeToThreadMessage(activeThreadRootEvent, senderCtx)
    : null;
  const replyMsgs = activeThreadEvents
    .filter((env) => {
      if (env.event.type === "message.user" || env.event.type === "message.completed") {
        return env.event.messageId !== activeThreadRootId;
      }
      return false;
    })
    .map((env) => mapEnvelopeToThreadMessage(env, senderCtx))
    .filter((m): m is ThreadMessageView => m !== null);
  const activeRunningTickets = activeThreadTickets.filter((t) =>
    isTicketActivelyRunning(t)
  );

  const isSessionReadOnly = Boolean(activeSession?.readOnly);

  const handleSend = async () => {
    if (isSessionReadOnly) return;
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
        compact ? "w-[320px] max-w-[92vw]" : "w-[340px]"
      }`}
    >
      <div
        data-tauri-drag-region={showWindowControls ? true : undefined}
        className="flex h-11 shrink-0 items-center justify-between gap-2 border-b border-subtle px-3"
      >
        <div className="flex min-w-0 items-center gap-1.5 text-xs font-medium text-fg">
          <MessageSquare className="h-3.5 w-3.5 shrink-0 text-accent" aria-hidden="true" />
          <span className="truncate">话题</span>
          {replyMsgs.length > 0 && (
            <span className="text-fg-muted">（{replyMsgs.length} 条回复）</span>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          <button
            type="button"
            data-testid="im-thread-close-btn"
            aria-label="关闭话题"
            onClick={closeThread}
            className="flex h-6 w-6 shrink-0 items-center justify-center rounded-lg text-fg-secondary transition hover:bg-hover hover:text-fg"
          >
            <X className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
          {platformBridge?.isDesktop && showWindowControls && (
            <DesktopWindowControls
              platformBridge={platformBridge}
              className="ml-2 border-l border-strong pl-2"
            />
          )}
        </div>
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
                  setImRightPanelTab("tasks");
                  setRightInspectorOpen(true);
                  void openTicketDetail(t.botId, t.ticketId);
                  onOpenTicketFromThread?.();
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

      <div className="min-h-0 flex flex-1 flex-col space-y-3 overflow-y-auto px-3 py-3 text-xs slim-scroll">
        {activeThreadLoading ? (
          <div className="flex items-center justify-center gap-2 py-8 text-fg-muted">
            <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
            <span>加载话题…</span>
          </div>
        ) : activeThreadError ? (
          <div
            data-testid="im-thread-error-state"
            className="flex flex-col items-center justify-center gap-2.5 rounded-xl border border-subtle bg-elevated px-3 py-6 text-center text-xs text-fg-secondary"
          >
            <div className="text-danger">{activeThreadError}</div>
            {activeThreadRootId && (
              <Button
                type="button"
                variant="secondary"
                size="xs"
                onClick={() => void openThread(activeThreadRootId)}
              >
                重试加载
              </Button>
            )}
          </div>
        ) : (
          <>
            {rootMsg && (
              <div
                data-testid="im-thread-root-message"
                className="border-b border-subtle pb-3"
              >
                <div className="mb-1.5 flex items-center gap-1.5 text-[11px] text-fg-secondary">
                  {rootMsg.senderKind === "bot" ? (
                    <BotAvatarView
                      avatar={rootMsg.senderAvatar}
                      name={rootMsg.senderName}
                      size="sm"
                    />
                  ) : (
                    <ParticipantAvatarView
                      type="user"
                      seed={rootMsg.senderId}
                      avatar={rootMsg.senderAvatar}
                      name={rootMsg.senderName}
                      size="sm"
                    />
                  )}
                  <span className="truncate font-medium text-fg">
                    {rootMsg.senderName}
                  </span>
                  <span className="shrink-0 text-[10px] tabular-nums text-fg-muted">
                    {formatThreadTime(rootMsg.timestamp)}
                  </span>
                </div>
                <div className="rounded-2xl border border-strong bg-elevated px-3 py-2 text-xs leading-relaxed text-fg">
                  <MarkdownContent content={rootMsg.content} />
                </div>
              </div>
            )}

            {replyMsgs.length > 0 && (
              <div className="space-y-2.5" data-testid="im-thread-replies">
                {replyMsgs.map((msg) => (
                  <div
                    key={msg.key}
                    data-sender-kind={msg.senderKind}
                    className={`flex flex-col ${msg.isSelf ? "items-end" : "items-start"}`}
                  >
                    <div
                      className={`mb-1 flex max-w-[92%] items-center gap-1.5 px-1 text-[11px] text-fg-secondary ${
                        msg.isSelf ? "justify-end" : ""
                      }`}
                    >
                      {msg.isSelf ? (
                        <>
                          <span className="shrink-0 text-[10px] tabular-nums text-fg-muted">
                            {formatThreadTime(msg.timestamp)}
                          </span>
                          <span className="truncate font-medium text-fg">
                            {msg.senderName}
                          </span>
                          <ParticipantAvatarView
                            type="user"
                            seed={msg.senderId}
                            avatar={msg.senderAvatar}
                            name={msg.senderName}
                            size="sm"
                          />
                        </>
                      ) : (
                        <>
                          {msg.senderKind === "bot" ? (
                            <BotAvatarView
                              avatar={msg.senderAvatar}
                              name={msg.senderName}
                              size="sm"
                            />
                          ) : (
                            <ParticipantAvatarView
                              type="user"
                              seed={msg.senderId}
                              avatar={msg.senderAvatar}
                              name={msg.senderName}
                              size="sm"
                            />
                          )}
                          <span className="truncate font-medium text-fg">
                            {msg.senderName}
                          </span>
                          <span className="shrink-0 text-[10px] tabular-nums text-fg-muted">
                            {formatThreadTime(msg.timestamp)}
                          </span>
                        </>
                      )}
                    </div>
                    <div
                      className={`max-w-[92%] rounded-2xl px-3 py-2 text-xs leading-relaxed text-fg ${
                        msg.isSelf
                          ? "rounded-tr-md bg-composer"
                          : "rounded-tl-md border border-subtle bg-elevated"
                      }`}
                    >
                      <MarkdownContent content={msg.content} />
                    </div>
                  </div>
                ))}
              </div>
            )}

            {rootMsg && replyMsgs.length === 0 && activeRunningTickets.length === 0 && (
              <div
                data-testid="im-thread-empty-replies"
                className="flex flex-1 flex-col items-center justify-center gap-1.5 py-8 text-center text-fg-muted"
              >
                <MessageSquare className="h-4 w-4 opacity-50" aria-hidden="true" />
                <span>暂无回复，在下方输入内容开始讨论</span>
              </div>
            )}

            {activeRunningTickets.length > 0 && (
              <div
                data-testid="im-thread-running-status"
                className="flex items-center gap-1.5 rounded-xl bg-status-accent-bg px-2.5 py-1.5 text-[11px] text-status-accent-fg"
              >
                <Loader2 className="h-3 w-3 shrink-0 animate-spin" aria-hidden="true" />
                <span className="truncate">
                  {activeRunningTickets.map((t) => `${t.botName}（${t.title}）`).join("、")} 处理中
                </span>
              </div>
            )}
          </>
        )}
      </div>

      <div className="shrink-0 border-t border-subtle p-2.5">
        <div className="relative">
          <Textarea
            fullWidth
            surface="composer"
            rows={2}
            aria-label="回复当前话题"
            placeholder={
              activeThreadError ? "话题加载失败，请重试后再回复" : "回复此话题…"
            }
            data-testid="im-thread-reply-input"
            disabled={sending || isSessionReadOnly || activeThreadLoading || Boolean(activeThreadError)}
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                void handleSend();
              }
            }}
            className="min-h-0 resize-none pr-16 text-xs"
          />
          <Button
            type="button"
            variant="primary"
            size="xs"
            aria-label="发送话题回复"
            data-testid="im-thread-reply-send-btn"
            disabled={
              sending ||
              isSessionReadOnly ||
              activeThreadLoading ||
              Boolean(activeThreadError) ||
              !draft.trim()
            }
            onClick={() => void handleSend()}
            className="absolute bottom-1.5 right-1.5"
          >
            {sending ? (
              <Loader2 className="h-3 w-3 animate-spin" aria-hidden="true" />
            ) : (
              <Send className="h-3 w-3" aria-hidden="true" />
            )}
            <span>发送</span>
          </Button>
        </div>
      </div>
    </aside>
  );
};
