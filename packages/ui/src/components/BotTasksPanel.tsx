import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowLeft,
  Loader2,
  MessageSquare,
  RefreshCw,
  RotateCcw,
  Square,
  X
} from "lucide-react";
import type { BotTicketCard, BotTicketDetail } from "@tracking-harness/protocol";
import { Button } from "../primitives/index.js";
import { useHarnessStore } from "../store/useHarnessStore.js";
import {
  formatAssignmentEndedReason,
  formatAssignmentReportStateLabel,
  formatAssignmentStateLabel,
  formatDeliveryFailureMessage,
  formatRequestedByDisplayName,
  formatTicketGroupLabel,
  getTicketStateDisplay,
  getTicketStopActionLabel,
  isTicketLive,
  ticketToneBadgeClass,
  type TicketGroupKey
} from "../utils/superagent-labels.js";

function formatShortTime(iso?: string): string {
  if (!iso) return "";
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return "";
  return new Date(ms).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" });
}

const GROUP_ORDER: TicketGroupKey[] = ["attention", "working", "done"];

const TicketDetailView: React.FC<{
  detail: BotTicketDetail;
  activeThreadRootId: string | null;
  onBack: () => void;
  onStop: (botId: string, ticketId: string) => Promise<void>;
  onRetry: (botId: string, ticketId: string) => Promise<void>;
  onOpenThread: (rootMessageId: string) => void;
  onUnsubscribe: (botId: string, thread: string) => Promise<void>;
}> = ({ detail, activeThreadRootId, onBack, onStop, onRetry, onOpenThread, onUnsubscribe }) => {
  const [busy, setBusy] = useState(false);
  const stateInfo = getTicketStateDisplay(detail.state);
  const stopLabel = getTicketStopActionLabel(detail.state);
  const live = isTicketLive(detail);
  const requesterName = formatRequestedByDisplayName(detail.requestedBy);
  const isDetailThreadAlreadyOpen = Boolean(
    detail.threadRootId && activeThreadRootId === detail.threadRootId
  );

  const runAction = async (fn: () => Promise<void>) => {
    if (busy) return;
    setBusy(true);
    try {
      await fn();
    } finally {
      setBusy(false);
    }
  };

  return (
    <div data-testid="bot-ticket-detail-view" className="space-y-3">
      <div className="flex items-center gap-1.5 border-b border-subtle pb-2">
        <button
          type="button"
          data-testid="bot-ticket-detail-back-btn"
          aria-label="返回任务列表"
          onClick={onBack}
          className="flex h-6 w-6 shrink-0 items-center justify-center rounded-lg text-fg-secondary transition hover:bg-hover hover:text-fg"
        >
          <ArrowLeft className="h-3.5 w-3.5" aria-hidden="true" />
        </button>
        <span className="min-w-0 flex-1 truncate font-medium text-fg">{detail.title}</span>
        <span
          className={`shrink-0 rounded-full px-2 py-0.5 text-[11px] font-medium ${ticketToneBadgeClass(stateInfo.tone)}`}
        >
          {stateInfo.label}
        </span>
      </div>

      <div className="space-y-1.5 rounded-xl border border-subtle bg-elevated p-2.5 text-xs">
        <div className="flex items-center justify-between gap-2 text-[11px] text-fg-muted">
          <span>{detail.botName}</span>
          {requesterName && <span>发起人：{requesterName}</span>}
        </div>
        {detail.scope && <div className="leading-relaxed text-fg-secondary">{detail.scope}</div>}
        {detail.attention && (
          <div className="rounded-lg bg-status-warn-bg px-2.5 py-2 text-status-warn-fg">
            <div className="font-medium">
              {detail.attention.kind === "browser_takeover" ? "等待浏览器人工接管" : "待你回答"}
            </div>
            <div className="mt-0.5">{detail.attention.question}</div>
          </div>
        )}
        {detail.deliveryError && (
          <div className="rounded-lg bg-status-danger-bg px-2.5 py-2 text-status-danger-fg">
            投递失败：{formatDeliveryFailureMessage(detail.deliveryError.error)}
          </div>
        )}
      </div>

      <div className="flex flex-wrap items-center gap-1.5">
        {detail.threadRootId && !isDetailThreadAlreadyOpen && (
          <Button
            type="button"
            variant="secondary"
            size="xs"
            data-testid="bot-ticket-open-thread-btn"
            onClick={() => onOpenThread(detail.threadRootId!)}
          >
            <MessageSquare className="h-3 w-3" aria-hidden="true" />
            <span>打开话题</span>
          </Button>
        )}
        {detail.canRetry && (
          <Button
            type="button"
            variant="secondary"
            size="xs"
            data-testid="bot-ticket-retry-btn"
            disabled={busy}
            onClick={() => void runAction(() => onRetry(detail.botId, detail.ticketId))}
          >
            <RotateCcw className="h-3 w-3" aria-hidden="true" />
            <span>重试</span>
          </Button>
        )}
        {live && (
          <Button
            type="button"
            variant="secondary"
            size="xs"
            data-testid="bot-ticket-stop-btn"
            disabled={busy}
            onClick={() => void runAction(() => onStop(detail.botId, detail.ticketId))}
          >
            {stopLabel === "关闭任务" ? (
              <X className="h-3 w-3" aria-hidden="true" />
            ) : (
              <Square className="h-3 w-3" aria-hidden="true" />
            )}
            <span>{stopLabel}</span>
          </Button>
        )}
      </div>

      {detail.threads.length > 0 && (
        <div className="space-y-1.5">
          <div className="text-[11px] font-medium text-fg-muted">关注话题</div>
          <div className="space-y-1">
            {detail.threads.map((th) => {
              const targetRootId =
                th.threadRootId ??
                (detail.threadRootId && th.thread.endsWith(`:${detail.threadRootId}`)
                  ? detail.threadRootId
                  : undefined);
              const isThisThreadOpen = Boolean(
                targetRootId && activeThreadRootId === targetRootId
              );
              const isPrimaryThreadButtonShown = Boolean(
                targetRootId &&
                  detail.threadRootId === targetRootId &&
                  !isDetailThreadAlreadyOpen
              );
              const readableLabel =
                th.label?.trim() ||
                (th.thread.startsWith("routine:")
                  ? "定时任务"
                  : targetRootId
                    ? "当前话题"
                    : th.thread.startsWith("chat:")
                      ? "对话话题"
                      : "关联话题");
              return (
                <div
                  key={th.thread}
                  className="flex items-center justify-between gap-2 rounded-lg bg-hover/60 px-2.5 py-1.5 text-[11px]"
                >
                  <span className="min-w-0 flex-1 truncate text-fg-secondary">
                    {readableLabel}
                  </span>
                  <div className="flex shrink-0 items-center gap-2">
                    {isThisThreadOpen ? (
                      <span
                        data-testid="bot-ticket-thread-opened-label"
                        className="text-fg-muted"
                      >
                        已打开
                      </span>
                    ) : (
                      targetRootId &&
                      !isPrimaryThreadButtonShown && (
                        <button
                          type="button"
                          onClick={() => onOpenThread(targetRootId)}
                          className="text-accent hover:opacity-85"
                        >
                          打开话题
                        </button>
                      )
                    )}
                    {live && (
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => void runAction(() => onUnsubscribe(detail.botId, th.thread))}
                        className="text-fg-muted hover:text-fg"
                      >
                        取消关注
                      </button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {detail.assignments.length > 0 && (
        <div className="space-y-1.5">
          <div className="text-[11px] font-medium text-fg-muted">
            执行记录（{detail.assignments.length}）
          </div>
          <div className="space-y-1.5">
            {detail.assignments.map((asg, idx) => {
              const endedLabel = formatAssignmentEndedReason(asg.endedReason);
              return (
                <div
                  key={asg.id}
                  className="space-y-1 rounded-xl border border-subtle bg-elevated p-2.5 text-[11px]"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-medium text-fg">
                      第 {idx + 1} 次执行 · {formatAssignmentStateLabel(asg.state)}
                    </span>
                    <span className="text-fg-muted">{formatShortTime(asg.startedAt ?? asg.createdAt)}</span>
                  </div>
                  {asg.report && (
                    <div className="text-fg-secondary">
                      <span className="font-medium text-fg">
                        {formatAssignmentReportStateLabel(asg.report.state)}：
                      </span>
                      {asg.report.summary}
                    </div>
                  )}
                  {endedLabel && (
                    <div className="text-fg-muted">结束原因：{endedLabel}</div>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
};

/**
 * Super-agent 任务工单面板：展示当前私聊或群聊关联的全部后台任务工单，
 * 支持按状态分组、查看详情与执行报告、停止、重试和直达所属话题。
 * @author ding.shichen
 */
export const BotTasksPanel: React.FC = () => {
  const sessionTickets = useHarnessStore((s) => s.sessionTickets);
  const selectedTicketDetail = useHarnessStore((s) => s.selectedTicketDetail);
  const selectedTicketLoading = useHarnessStore((s) => s.selectedTicketLoading);
  const activeThreadRootId = useHarnessStore((s) => s.activeThreadRootId);
  const refreshSessionTickets = useHarnessStore((s) => s.refreshSessionTickets);
  const openTicketDetail = useHarnessStore((s) => s.openTicketDetail);
  const closeTicketDetail = useHarnessStore((s) => s.closeTicketDetail);
  const stopBotTicket = useHarnessStore((s) => s.stopBotTicket);
  const retryBotTicket = useHarnessStore((s) => s.retryBotTicket);
  const unsubscribeBotThread = useHarnessStore((s) => s.unsubscribeBotThread);
  const openThread = useHarnessStore((s) => s.openThread);

  const [refreshing, setRefreshing] = useState(false);
  const [busyTicketIds, setBusyTicketIds] = useState<Record<string, boolean>>({});
  const lastRefreshedSignatureRef = useRef<string | null>(null);

  const selectedTicketId = selectedTicketDetail?.ticketId ?? null;
  const selectedTicketBotId = selectedTicketDetail?.botId ?? null;
  const selectedTicketState = selectedTicketDetail?.state ?? null;
  const selectedTicketEnded = selectedTicketDetail?.ended ?? false;
  const selectedTicketUpdatedAt = selectedTicketDetail?.updatedAt ?? null;
  const selectedHasAttention = Boolean(selectedTicketDetail?.attention);

  useEffect(() => {
    if (!selectedTicketId || !selectedTicketBotId) {
      lastRefreshedSignatureRef.current = null;
      return;
    }
    const sig = `${selectedTicketId}:${selectedTicketState}:${selectedTicketEnded}:${selectedHasAttention}`;
    if (lastRefreshedSignatureRef.current === null) {
      lastRefreshedSignatureRef.current = sig;
      return;
    }
    if (lastRefreshedSignatureRef.current === sig) return;
    lastRefreshedSignatureRef.current = sig;
    // 工单发生状态流转/终结/待回答解除时静默重拉最新 assignments 与详情
    const client = useHarnessStore.getState().client;
    void client
      .call("bot.ticket.get", { botId: selectedTicketBotId, ticketId: selectedTicketId })
      .then((fresh) => {
        useHarnessStore.setState((s) =>
          s.selectedTicketDetail?.ticketId === fresh.ticketId
            ? { selectedTicketDetail: fresh }
            : {}
        );
      })
      .catch(() => {});
  }, [
    selectedTicketId,
    selectedTicketBotId,
    selectedTicketState,
    selectedTicketEnded,
    selectedTicketUpdatedAt,
    selectedHasAttention
  ]);

  const handleQuickAction = async (ticket: BotTicketCard, action: "retry" | "stop") => {
    if (busyTicketIds[ticket.ticketId]) return;
    setBusyTicketIds((prev) => ({ ...prev, [ticket.ticketId]: true }));
    try {
      if (action === "retry") {
        await retryBotTicket(ticket.botId, ticket.ticketId);
      } else {
        await stopBotTicket(ticket.botId, ticket.ticketId);
      }
    } finally {
      setBusyTicketIds((prev) => {
        const next = { ...prev };
        delete next[ticket.ticketId];
        return next;
      });
    }
  };

  const grouped = useMemo(() => {
    const buckets: Record<TicketGroupKey, BotTicketCard[]> = {
      attention: [],
      working: [],
      done: []
    };
    for (const t of sessionTickets) {
      const info = getTicketStateDisplay(t.state);
      buckets[info.group].push(t);
    }
    return buckets;
  }, [sessionTickets]);

  const handleRefresh = async () => {
    if (refreshing) return;
    setRefreshing(true);
    try {
      await refreshSessionTickets();
    } finally {
      setRefreshing(false);
    }
  };

  if (selectedTicketLoading) {
    return (
      <div
        data-testid="bot-tasks-loading"
        className="flex items-center justify-center gap-2 py-8 text-xs text-fg-muted"
      >
        <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
        <span>加载任务详情…</span>
      </div>
    );
  }

  if (selectedTicketDetail) {
    return (
      <TicketDetailView
        detail={selectedTicketDetail}
        activeThreadRootId={activeThreadRootId}
        onBack={closeTicketDetail}
        onStop={(botId, ticketId) => stopBotTicket(botId, ticketId)}
        onRetry={(botId, ticketId) => retryBotTicket(botId, ticketId)}
        onOpenThread={(rootId) => void openThread(rootId)}
        onUnsubscribe={(botId, thread) => unsubscribeBotThread(botId, thread)}
      />
    );
  }

  return (
    <div data-testid="im-right-panel-tasks" className="space-y-3">
      <div className="flex items-center justify-end px-0.5">
        <button
          type="button"
          data-testid="bot-tasks-refresh-btn"
          aria-label="刷新任务"
          onClick={() => void handleRefresh()}
          className="flex h-6 w-6 items-center justify-center rounded-lg text-fg-secondary transition hover:bg-hover hover:text-fg"
        >
          <RefreshCw
            className={`h-3.5 w-3.5 ${refreshing ? "animate-spin" : ""}`}
            aria-hidden="true"
          />
        </button>
      </div>

      {sessionTickets.length === 0 ? (
        <div
          data-testid="bot-tasks-empty-state"
          className="rounded-xl border border-dashed border-subtle px-3 py-6 text-center text-xs text-fg-muted"
        >
          当前会话暂无任务工单
        </div>
      ) : (
        GROUP_ORDER.map((groupKey) => {
          const items = grouped[groupKey];
          if (items.length === 0) return null;
          return (
            <div key={groupKey} className="space-y-1.5">
              <div className="px-0.5 text-[11px] font-medium text-fg-muted">
                {formatTicketGroupLabel(groupKey)}（{items.length}）
              </div>
              <div className="space-y-1.5">
                {items.map((ticket) => {
                  const info = getTicketStateDisplay(ticket.state);
                  const live = isTicketLive(ticket);
                  const cardBusy = Boolean(busyTicketIds[ticket.ticketId]);
                  const previewText =
                    ticket.state === "person/delivery" && ticket.preview
                      ? formatDeliveryFailureMessage(ticket.preview)
                      : ticket.preview;
                  return (
                    <div
                      key={ticket.ticketId}
                      data-testid={`bot-ticket-card-${ticket.ticketId}`}
                      className="rounded-xl border border-subtle bg-elevated p-2.5 transition hover:border-strong"
                    >
                      <button
                        type="button"
                        onClick={() => void openTicketDetail(ticket.botId, ticket.ticketId)}
                        className="w-full text-left"
                      >
                        <div className="flex items-start justify-between gap-2">
                          <span className="line-clamp-2 text-xs font-medium leading-snug text-fg">
                            {ticket.title}
                          </span>
                          <span
                            className={`shrink-0 rounded-full px-1.5 py-0.5 text-[10px] font-medium ${ticketToneBadgeClass(info.tone)}`}
                          >
                            {info.label}
                          </span>
                        </div>
                        {ticket.attention?.question ? (
                          <p className="mt-1 line-clamp-2 text-[11px] text-status-warn-fg">
                            {ticket.attention.question}
                          </p>
                        ) : previewText ? (
                          <p className="mt-1 line-clamp-2 text-[11px] text-fg-secondary">
                            {previewText}
                          </p>
                        ) : null}
                      </button>

                      <div className="mt-2 flex items-center justify-between gap-2 text-[11px] text-fg-muted">
                        <span className="truncate">
                          {ticket.botName} · {formatShortTime(ticket.updatedAt)}
                        </span>
                        <div className="flex shrink-0 items-center gap-1">
                          {ticket.threadRootId &&
                            (activeThreadRootId === ticket.threadRootId ? (
                              <span className="px-1.5 py-0.5 text-fg-muted">已打开</span>
                            ) : (
                              <button
                                type="button"
                                aria-label="打开话题"
                                onClick={() => void openThread(ticket.threadRootId!)}
                                className="rounded px-1.5 py-0.5 text-fg-secondary hover:bg-hover hover:text-fg"
                              >
                                打开话题
                              </button>
                            ))}
                          {ticket.canRetry && (
                            <button
                              type="button"
                              disabled={cardBusy}
                              data-testid={`bot-ticket-quick-retry-${ticket.ticketId}`}
                              onClick={() => void handleQuickAction(ticket, "retry")}
                              className="rounded px-1.5 py-0.5 text-accent hover:bg-accent-soft disabled:cursor-not-allowed disabled:opacity-50"
                            >
                              重试
                            </button>
                          )}
                          {live && (
                            <button
                              type="button"
                              disabled={cardBusy}
                              data-testid={`bot-ticket-quick-stop-${ticket.ticketId}`}
                              onClick={() => void handleQuickAction(ticket, "stop")}
                              className="rounded px-1.5 py-0.5 text-fg-secondary hover:bg-hover hover:text-fg disabled:cursor-not-allowed disabled:opacity-50"
                            >
                              {getTicketStopActionLabel(ticket.state)}
                            </button>
                          )}
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          );
        })
      )}
    </div>
  );
};
