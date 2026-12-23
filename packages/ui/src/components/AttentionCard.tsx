import React, { useEffect, useState } from "react";
import { Check, MessageSquare, MonitorPlay, RotateCcw, Send, Square, X } from "lucide-react";
import { useShallow } from "zustand/react/shallow";
import type { BotTicketAttention, BotTicketCard } from "@tracking-harness/protocol";
import { Button, Input } from "../primitives/index.js";
import { useHarnessStore } from "../store/useHarnessStore.js";
import { formatTakeoverReasonLabel } from "../utils/labels.js";
import {
  formatDeliveryFailureMessage,
  getTicketStateDisplay,
  getTicketStopActionLabel,
  isAttentionTicketState,
  isTicketLive,
  ticketToneBadgeClass
} from "../utils/superagent-labels.js";
import { BotBrowserTakeoverModal } from "./BotBrowserTakeoverModal.js";

function buildTicketDismissKey(ticket: Pick<BotTicketCard, "ticketId" | "state">): string {
  return `ticket:${ticket.ticketId}:${ticket.state}`;
}

/**
 * Super-agent 非阻塞待处理卡片组：
 * 1) 渲染 Worker 提出的 human_action「待你回答」卡片（支持快捷答复、输入回复或打开话题）；
 * 2) 渲染「待验收」「受阻」「失败」「投递异常」任务短卡片（支持查看任务详情、打开话题、重试、停止）；
 * 关掉卡片仅在本地临时收起，不等于处理完毕，也不锁定对话输入栏。
 * @author ding.shichen
 */
export const BotAttentionCards: React.FC = () => {
  const currentUser = useHarnessStore((s) => s.currentUser);
  const executionMode = useHarnessStore((s) => s.executionMode);
  const activeSession = useHarnessStore(
    useShallow((s) => s.sessions.find((item) => item.id === s.activeSessionId))
  );
  const pendingBotAttentions = useHarnessStore((s) => s.pendingBotAttentions);
  const sessionTickets = useHarnessStore((s) => s.sessionTickets);
  const dismissedAttentionIds = useHarnessStore((s) => s.dismissedAttentionIds);
  const replyBotAttention = useHarnessStore((s) => s.replyBotAttention);
  const fetchBrowserTakeoverPreview = useHarnessStore((s) => s.fetchBrowserTakeoverPreview);
  const resolveBotBrowserTakeover = useHarnessStore((s) => s.resolveBotBrowserTakeover);
  const dismissBotAttentionCard = useHarnessStore((s) => s.dismissBotAttentionCard);
  const reopenDismissedBotAttentions = useHarnessStore((s) => s.reopenDismissedBotAttentions);
  const openThread = useHarnessStore((s) => s.openThread);
  const openImRightPanelTab = useHarnessStore((s) => s.openImRightPanelTab);
  const openTicketDetail = useHarnessStore((s) => s.openTicketDetail);
  const retryBotTicket = useHarnessStore((s) => s.retryBotTicket);
  const stopBotTicket = useHarnessStore((s) => s.stopBotTicket);

  const [submittingId, setSubmittingId] = useState<string | null>(null);
  const [busyTicketId, setBusyTicketId] = useState<string | null>(null);
  const [draftById, setDraftById] = useState<Record<string, string>>({});
  const [activeTakeoverCard, setActiveTakeoverCard] = useState<BotTicketAttention | null>(null);
  const [previewByLeaseId, setPreviewByLeaseId] = useState<Record<string, string>>({});

  const ownAttentions = pendingBotAttentions.filter(
    (a) => !a.recipientUserId || !currentUser?.id || a.recipientUserId === currentUser.id
  );

  // 对中控加密暂存截图的接管卡片，仅由具备查看权限的接收者按需拉取预览图
  const previewLeaseIdsKey = ownAttentions
    .filter(
      (a) =>
        a.kind === "browser_takeover" &&
        Boolean(a.takeover?.leaseId) &&
        a.takeover?.hasScreenshot &&
        !a.takeover?.screenshotBase64
    )
    .map((a) => a.takeover!.leaseId)
    .sort()
    .join(",");

  useEffect(() => {
    const activeLeaseIds = new Set(previewLeaseIdsKey ? previewLeaseIdsKey.split(",").filter(Boolean) : []);
    // 清理已消失或已完成接管卡片的 base64 预览缓存，防止长期运行内存积压
    setPreviewByLeaseId((prev) => {
      const keys = Object.keys(prev);
      if (keys.every((k) => activeLeaseIds.has(k))) return prev;
      const next: Record<string, string> = {};
      for (const k of keys) {
        if (activeLeaseIds.has(k)) next[k] = prev[k]!;
      }
      return next;
    });
    if (activeLeaseIds.size === 0 || typeof fetchBrowserTakeoverPreview !== "function") return;
    let cancelled = false;
    for (const leaseId of activeLeaseIds) {
      if (previewByLeaseId[leaseId]) continue;
      void fetchBrowserTakeoverPreview(leaseId).then((dataUrl) => {
        if (cancelled || !dataUrl) return;
        setPreviewByLeaseId((prev) => (prev[leaseId] ? prev : { ...prev, [leaseId]: dataUrl }));
      });
    }
    return () => {
      cancelled = true;
    };
  }, [previewLeaseIdsKey, fetchBrowserTakeoverPreview]);

  // 若当前弹窗对应的接管已在其他设备完成、超时回收或工单结束，自动关闭弹窗避免停留在失效租约上
  useEffect(() => {
    if (!activeTakeoverCard) return;
    const stillActive = ownAttentions.some((a) => a.id === activeTakeoverCard.id);
    if (!stillActive) {
      setActiveTakeoverCard(null);
    }
  }, [activeTakeoverCard, ownAttentions]);
  const ownAttentionTicketIds = new Set(ownAttentions.map((a) => a.ticketId));
  const attentionTickets = sessionTickets.filter(
    (t) => !t.ended && isAttentionTicketState(t.state) && !ownAttentionTicketIds.has(t.ticketId)
  );

  if (
    executionMode !== "cloud" ||
    !activeSession ||
    (activeSession.kind !== "bot_dm" && activeSession.kind !== "group") ||
    (ownAttentions.length === 0 && attentionTickets.length === 0)
  ) {
    return null;
  }

  const visibleCards = ownAttentions.filter((a) => !dismissedAttentionIds[a.id]);
  const hiddenQuestions = ownAttentions.filter((a) => Boolean(dismissedAttentionIds[a.id]));
  const visibleTickets = attentionTickets.filter(
    (t) => !dismissedAttentionIds[buildTicketDismissKey(t)]
  );
  const hiddenTickets = attentionTickets.filter((t) =>
    Boolean(dismissedAttentionIds[buildTicketDismissKey(t)])
  );
  const totalHiddenCount = hiddenQuestions.length + hiddenTickets.length;

  const handleReply = async (attention: BotTicketAttention, text: string) => {
    const trimmed = text.trim();
    if (!trimmed || submittingId) return;
    setSubmittingId(attention.id);
    try {
      const ok = await replyBotAttention(attention, trimmed);
      if (ok) {
        setDraftById((prev) => {
          const next = { ...prev };
          delete next[attention.id];
          return next;
        });
      }
    } finally {
      setSubmittingId(null);
    }
  };

  const handleOpenTaskEntry = (ticket: BotTicketCard) => {
    openImRightPanelTab("tasks");
    void openTicketDetail(ticket.botId, ticket.ticketId);
  };

  const runTicketAction = async (ticketId: string, fn: () => Promise<void>) => {
    if (busyTicketId) return;
    setBusyTicketId(ticketId);
    try {
      await fn();
    } finally {
      setBusyTicketId(null);
    }
  };

  return (
    <div className="my-2.5 space-y-2" data-testid="bot-attention-cards-region">
      {visibleCards.map((card) => {
        const isBusy = submittingId === card.id;
        const draft = draftById[card.id] ?? "";
        const isBrowserTakeover = card.kind === "browser_takeover" && Boolean(card.takeover);
        if (isBrowserTakeover && card.takeover) {
          const reasonLabel = formatTakeoverReasonLabel(card.takeover.reason);
          const previewSrc = card.takeover.screenshotBase64
            ? /^data:image\//i.test(card.takeover.screenshotBase64)
              ? card.takeover.screenshotBase64
              : `data:image/jpeg;base64,${card.takeover.screenshotBase64}`
            : (previewByLeaseId[card.takeover.leaseId] ?? null);
          return (
            <div
              key={card.id}
              data-testid={`bot-attention-card-${card.id}`}
              className="rounded-2xl border border-strong bg-elevated p-3.5 text-xs"
            >
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0 flex-1 space-y-1">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="inline-flex items-center rounded-full bg-status-warn-bg px-2 py-0.5 text-[11px] font-medium text-status-warn-fg">
                      待人工接管 · {reasonLabel}
                    </span>
                    <span className="truncate font-medium text-fg-secondary">
                      {card.botName} · {card.ticketTitle}
                    </span>
                  </div>
                  <div className="text-sm font-medium leading-snug text-fg">{card.question}</div>
                  {card.takeover.url && (
                    <div className="truncate text-[11px] text-fg-muted">{card.takeover.url}</div>
                  )}
                </div>
                <button
                  type="button"
                  data-testid={`bot-attention-dismiss-${card.id}`}
                  aria-label="暂时收起"
                  disabled={isBusy}
                  onClick={() => dismissBotAttentionCard(card.id)}
                  className="rounded p-1 text-fg-muted hover:bg-hover hover:text-fg"
                >
                  <X className="h-3.5 w-3.5" aria-hidden="true" />
                </button>
              </div>

              {previewSrc && (
                <div className="mt-2.5 overflow-hidden rounded-xl border border-subtle bg-sidebar">
                  <img
                    src={previewSrc}
                    alt="当前浏览器页面截图"
                    className="max-h-44 w-full object-contain"
                  />
                </div>
              )}

              <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-1.5">
                  {card.threadRootId && (
                    <Button
                      type="button"
                      variant="ghost"
                      size="xs"
                      data-testid={`bot-attention-thread-${card.id}`}
                      disabled={isBusy}
                      onClick={() => void openThread(card.threadRootId!)}
                    >
                      <MessageSquare className="h-3 w-3" aria-hidden="true" />
                      <span>打开话题</span>
                    </Button>
                  )}
                  <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    data-testid={`bot-attention-detail-${card.id}`}
                    disabled={isBusy}
                    onClick={() => {
                      openImRightPanelTab("tasks");
                      void openTicketDetail(card.botId, card.ticketId);
                    }}
                  >
                    <span>查看任务</span>
                  </Button>
                </div>
                <div className="ml-auto flex shrink-0 items-center gap-1.5">
                  <Button
                    type="button"
                    variant="secondary"
                    size="xs"
                    data-testid={`bot-takeover-card-abort-${card.id}`}
                    disabled={isBusy}
                    onClick={async () => {
                      setSubmittingId(card.id);
                      try {
                        await resolveBotBrowserTakeover(card, "aborted");
                      } finally {
                        setSubmittingId(null);
                      }
                    }}
                  >
                    放弃接管
                  </Button>
                  <Button
                    type="button"
                    variant="secondary"
                    size="xs"
                    data-testid={`bot-takeover-card-done-${card.id}`}
                    disabled={isBusy}
                    onClick={async () => {
                      setSubmittingId(card.id);
                      try {
                        await resolveBotBrowserTakeover(card, "resumed");
                      } finally {
                        setSubmittingId(null);
                      }
                    }}
                  >
                    <Check className="h-3 w-3" aria-hidden="true" />
                    <span>已完成接管</span>
                  </Button>
                  <Button
                    type="button"
                    variant="primary"
                    size="xs"
                    data-testid={`bot-takeover-card-open-${card.id}`}
                    disabled={isBusy}
                    onClick={() => setActiveTakeoverCard(card)}
                  >
                    <MonitorPlay className="h-3 w-3" aria-hidden="true" />
                    <span>接管浏览器</span>
                  </Button>
                </div>
              </div>
            </div>
          );
        }
        return (
          <div
            key={card.id}
            data-testid={`bot-attention-card-${card.id}`}
            className="rounded-2xl border border-strong bg-elevated p-3.5 text-xs"
          >
            <div className="flex items-start justify-between gap-2">
              <div className="min-w-0 flex-1 space-y-1">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="inline-flex items-center rounded-full bg-status-warn-bg px-2 py-0.5 text-[11px] font-medium text-status-warn-fg">
                    待你回答
                  </span>
                  <span className="truncate font-medium text-fg-secondary">
                    {card.botName} · {card.ticketTitle}
                  </span>
                </div>
                <div className="text-sm font-medium leading-snug text-fg">{card.question}</div>
              </div>
              <button
                type="button"
                data-testid={`bot-attention-dismiss-${card.id}`}
                aria-label="暂时收起"
                disabled={isBusy}
                onClick={() => dismissBotAttentionCard(card.id)}
                className="rounded p-1 text-fg-muted hover:bg-hover hover:text-fg"
              >
                <X className="h-3.5 w-3.5" aria-hidden="true" />
              </button>
            </div>

            <div className="mt-3">
              <Input
                fullWidth
                surface="composer"
                type="text"
                aria-label="输入回复内容"
                placeholder="输入补充回复…"
                data-testid={`bot-attention-input-${card.id}`}
                disabled={isBusy}
                value={draft}
                onChange={(e) =>
                  setDraftById((prev) => ({ ...prev, [card.id]: e.target.value }))
                }
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                    e.preventDefault();
                    void handleReply(card, draft);
                  }
                }}
              />
            </div>
            <div className="mt-2 flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-1.5">
                {card.threadRootId && (
                  <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    data-testid={`bot-attention-thread-${card.id}`}
                    disabled={isBusy}
                    onClick={() => void openThread(card.threadRootId!)}
                  >
                    <MessageSquare className="h-3 w-3" aria-hidden="true" />
                    <span>打开话题</span>
                  </Button>
                )}
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  data-testid={`bot-attention-detail-${card.id}`}
                  disabled={isBusy}
                  onClick={() => {
                    openImRightPanelTab("tasks");
                    void openTicketDetail(card.botId, card.ticketId);
                  }}
                >
                  <span>查看任务</span>
                </Button>
              </div>
              <div className="ml-auto flex shrink-0 items-center gap-1.5">
                {draft.trim().length > 0 ? (
                  <>
                    <Button
                      type="button"
                      variant="ghost"
                      size="xs"
                      data-testid={`bot-attention-clear-${card.id}`}
                      disabled={isBusy}
                      onClick={() =>
                        setDraftById((prev) => {
                          const next = { ...prev };
                          delete next[card.id];
                          return next;
                        })
                      }
                    >
                      清空
                    </Button>
                    <Button
                      type="button"
                      variant="primary"
                      size="xs"
                      aria-label="发送回复"
                      data-testid={`bot-attention-send-${card.id}`}
                      disabled={isBusy}
                      onClick={() => void handleReply(card, draft)}
                    >
                      <Send className="h-3 w-3" aria-hidden="true" />
                      <span>发送回复</span>
                    </Button>
                  </>
                ) : (
                  <>
                    <Button
                      type="button"
                      variant="secondary"
                      size="xs"
                      data-testid={`bot-attention-reject-${card.id}`}
                      disabled={isBusy}
                      onClick={() => void handleReply(card, "暂不执行")}
                    >
                      暂不执行
                    </Button>
                    <Button
                      type="button"
                      variant="primary"
                      size="xs"
                      data-testid={`bot-attention-approve-${card.id}`}
                      disabled={isBusy}
                      onClick={() => void handleReply(card, "同意继续")}
                    >
                      同意继续
                    </Button>
                    <Button
                      type="button"
                      variant="secondary"
                      size="xs"
                      aria-label="发送回复"
                      data-testid={`bot-attention-send-${card.id}`}
                      disabled={isBusy || !draft.trim()}
                      onClick={() => void handleReply(card, draft)}
                    >
                      <Send className="h-3 w-3" aria-hidden="true" />
                      <span>发送</span>
                    </Button>
                  </>
                )}
              </div>
            </div>
          </div>
        );
      })}

      {visibleTickets.map((ticket) => {
        const stateInfo = getTicketStateDisplay(ticket.state);
        const live = isTicketLive(ticket);
        const isBusy = busyTicketId === ticket.ticketId;
        const dismissKey = buildTicketDismissKey(ticket);
        const summaryText =
          ticket.state === "person/delivery"
            ? formatDeliveryFailureMessage(ticket.preview)
            : ticket.preview?.trim() || "";

        return (
          <div
            key={ticket.ticketId}
            data-testid={`bot-ticket-attention-card-${ticket.ticketId}`}
            className="rounded-2xl border border-strong bg-elevated p-3.5 text-xs"
          >
            <div className="flex items-start justify-between gap-2">
              <div className="min-w-0 flex-1 space-y-1">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span
                    className={`inline-flex items-center rounded-full px-2 py-0.5 text-[11px] font-medium ${ticketToneBadgeClass(stateInfo.tone)}`}
                  >
                    {stateInfo.label}
                  </span>
                  <button
                    type="button"
                    data-testid={`bot-ticket-attention-title-${ticket.ticketId}`}
                    onClick={() => handleOpenTaskEntry(ticket)}
                    className="min-w-0 truncate text-left font-medium text-fg hover:text-accent"
                  >
                    {ticket.botName} · {ticket.title}
                  </button>
                </div>
                {summaryText && (
                  <p className="line-clamp-2 leading-relaxed text-fg-secondary">{summaryText}</p>
                )}
              </div>
              <button
                type="button"
                data-testid={`bot-ticket-attention-dismiss-${ticket.ticketId}`}
                aria-label="暂时收起"
                disabled={isBusy}
                onClick={() => dismissBotAttentionCard(dismissKey)}
                className="rounded p-1 text-fg-muted hover:bg-hover hover:text-fg"
              >
                <X className="h-3.5 w-3.5" aria-hidden="true" />
              </button>
            </div>

            <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-1.5">
                {ticket.threadRootId && (
                  <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    data-testid={`bot-ticket-attention-thread-${ticket.ticketId}`}
                    disabled={isBusy}
                    onClick={() => void openThread(ticket.threadRootId!)}
                  >
                    <MessageSquare className="h-3 w-3" aria-hidden="true" />
                    <span>打开话题</span>
                  </Button>
                )}
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  data-testid={`bot-ticket-attention-detail-${ticket.ticketId}`}
                  disabled={isBusy}
                  onClick={() => handleOpenTaskEntry(ticket)}
                >
                  <span>查看任务</span>
                </Button>
              </div>
              <div className="ml-auto flex shrink-0 items-center gap-1.5">
                {ticket.canRetry && (
                  <Button
                    type="button"
                    variant="secondary"
                    size="xs"
                    data-testid={`bot-ticket-attention-retry-${ticket.ticketId}`}
                    disabled={isBusy}
                    onClick={() =>
                      void runTicketAction(ticket.ticketId, () =>
                        retryBotTicket(ticket.botId, ticket.ticketId)
                      )
                    }
                  >
                    <RotateCcw className="h-3 w-3" aria-hidden="true" />
                    <span>重试</span>
                  </Button>
                )}
                {live && (() => {
                  const stopLabel = getTicketStopActionLabel(ticket.state);
                  return (
                    <Button
                      type="button"
                      variant="secondary"
                      size="xs"
                      data-testid={`bot-ticket-attention-stop-${ticket.ticketId}`}
                      disabled={isBusy}
                      onClick={() =>
                        void runTicketAction(ticket.ticketId, () =>
                          stopBotTicket(ticket.botId, ticket.ticketId)
                        )
                      }
                    >
                      {stopLabel === "关闭任务" ? (
                        <X className="h-3 w-3" aria-hidden="true" />
                      ) : (
                        <Square className="h-3 w-3" aria-hidden="true" />
                      )}
                      <span>{stopLabel}</span>
                    </Button>
                  );
                })()}
              </div>
            </div>
          </div>
        );
      })}

      {totalHiddenCount > 0 && (
        <div
          data-testid="bot-attention-dismissed-bar"
          className="flex items-center justify-between gap-2 rounded-xl border border-subtle bg-sidebar px-3 py-1.5 text-xs text-fg-secondary"
        >
          <span>
            {hiddenTickets.length === 0 &&
            hiddenQuestions.every((a) => a.kind !== "browser_takeover")
              ? `还有 ${hiddenQuestions.length} 项待你回答`
              : `还有 ${totalHiddenCount} 项需要处理`}
          </span>
          <div className="flex shrink-0 items-center gap-2.5">
            {hiddenTickets.length > 0 && (
              <button
                type="button"
                data-testid="bot-attention-open-tasks-btn"
                onClick={() => {
                  if (hiddenTickets.length === 1 && hiddenQuestions.length === 0) {
                    handleOpenTaskEntry(hiddenTickets[0]!);
                  } else {
                    openImRightPanelTab("tasks");
                  }
                }}
                className="font-medium text-fg-secondary hover:text-fg"
              >
                查看任务
              </button>
            )}
            <button
              type="button"
              data-testid="bot-attention-reopen-btn"
              onClick={reopenDismissedBotAttentions}
              className="font-medium text-accent hover:opacity-85"
            >
              查看
            </button>
          </div>
        </div>
      )}
      {activeTakeoverCard && (
        <BotBrowserTakeoverModal
          attention={activeTakeoverCard}
          onClose={() => setActiveTakeoverCard(null)}
          onResolved={async (resolution) => {
            return resolveBotBrowserTakeover(activeTakeoverCard, resolution);
          }}
        />
      )}
    </div>
  );
};
