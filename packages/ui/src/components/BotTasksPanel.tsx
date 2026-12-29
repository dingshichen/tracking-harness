import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  ArrowLeft,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  GitBranch,
  History,
  Loader2,
  MessageSquare,
  RefreshCw,
  RotateCcw,
  Square,
  UserCheck,
  X
} from "lucide-react";
import type {
  BotSummary,
  BotTicketCard,
  BotTicketDependency,
  BotTicketDetail,
  BotTicketPriority
} from "@tracking-harness/protocol";
import { Button } from "../primitives/index.js";
import { useHarnessStore } from "../store/useHarnessStore.js";
import {
  aggregateDuplicateGoalTickets,
  buildTicketCheckpointResumePrompt,
  buildTicketCopyPayload,
  buildTicketReassignPrompt,
  deriveTicketAssigneeName,
  deriveTicketBlockedReason,
  deriveTicketCheckpointRecovery,
  deriveTicketDependencies,
  deriveTicketPriority,
  formatTicketPriorityLabel,
  ticketPriorityBadgeClass
} from "../utils/bot-tasks-center.js";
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
import { copyTextToClipboard } from "./ContextMenu.js";

function formatShortTime(iso?: string): string {
  if (!iso) return "";
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return "";
  return new Date(ms).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" });
}

const GROUP_ORDER: TicketGroupKey[] = ["attention", "working", "done"];
const PRIORITY_CYCLE: readonly BotTicketPriority[] = ["high", "medium", "low"];

function nextPriority(current: BotTicketPriority): BotTicketPriority {
  const idx = PRIORITY_CYCLE.indexOf(current);
  return PRIORITY_CYCLE[(idx + 1) % PRIORITY_CYCLE.length] ?? "medium";
}

const TicketDetailView: React.FC<{
  detail: BotTicketDetail;
  allTickets: readonly BotTicketCard[];
  availableBots: readonly BotSummary[];
  priority: BotTicketPriority;
  assigneeName: string;
  activeThreadRootId: string | null;
  onBack: () => void;
  onCyclePriority: (ticketId: string, next: BotTicketPriority) => void;
  onStop: (botId: string, ticketId: string) => Promise<void>;
  onCheckpointRecover: (ticket: BotTicketDetail) => Promise<void>;
  onCopyTicket: (ticket: BotTicketDetail) => Promise<void>;
  onReassignTicket: (ticket: BotTicketDetail, targetBot: BotSummary) => Promise<void>;
  onOpenDependency: (dep: BotTicketDependency) => void;
  onOpenThread: (rootMessageId: string) => void;
  onUnsubscribe: (botId: string, thread: string) => Promise<void>;
}> = ({
  detail,
  allTickets,
  availableBots,
  priority,
  assigneeName,
  activeThreadRootId,
  onBack,
  onCyclePriority,
  onStop,
  onCheckpointRecover,
  onCopyTicket,
  onReassignTicket,
  onOpenDependency,
  onOpenThread,
  onUnsubscribe
}) => {
  const [busy, setBusy] = useState(false);
  const [reassignOpen, setReassignOpen] = useState(false);
  const stateInfo = getTicketStateDisplay(detail.state);
  const stopLabel = getTicketStopActionLabel(detail.state);
  const live = isTicketLive(detail);
  const requesterName = formatRequestedByDisplayName(detail.requestedBy);
  const isDetailThreadAlreadyOpen = Boolean(
    detail.threadRootId && activeThreadRootId === detail.threadRootId
  );
  const dependencies = useMemo(
    () => deriveTicketDependencies(detail, allTickets),
    [detail, allTickets]
  );
  const blockedReason = useMemo(
    () => deriveTicketBlockedReason(detail, dependencies),
    [detail, dependencies]
  );
  const recovery = useMemo(() => deriveTicketCheckpointRecovery(detail), [detail]);
  const reassignCandidates = useMemo(
    () => availableBots.filter((b) => b.id !== detail.botId),
    [availableBots, detail.botId]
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

      <div className="space-y-2 rounded-xl border border-subtle bg-elevated p-2.5 text-xs">
        <div className="flex flex-wrap items-center justify-between gap-1.5 text-[11px] text-fg-muted">
          <div className="flex items-center gap-1.5">
            <span data-testid="bot-ticket-detail-assignee" className="font-medium text-fg">
              负责人：{assigneeName}
            </span>
            <button
              type="button"
              data-testid="bot-ticket-detail-priority-btn"
              title="点击切换优先级"
              onClick={() => onCyclePriority(detail.ticketId, nextPriority(priority))}
              className={`rounded-full px-1.5 py-0.5 text-[10px] font-medium transition hover:opacity-85 ${ticketPriorityBadgeClass(priority)}`}
            >
              {formatTicketPriorityLabel(priority)}
            </button>
          </div>
          {requesterName && <span>发起人：{requesterName}</span>}
        </div>

        {detail.scope && <div className="leading-relaxed text-fg-secondary">{detail.scope}</div>}

        {dependencies.length > 0 && (
          <div
            data-testid="bot-ticket-detail-dependencies"
            className="space-y-1 rounded-lg bg-sidebar px-2 py-1.5 text-[11px]"
          >
            <div className="flex items-center gap-1 font-medium text-fg-muted">
              <GitBranch className="h-3 w-3" aria-hidden="true" />
              <span>前置依赖（{dependencies.length}）</span>
            </div>
            <div className="flex flex-wrap gap-1">
              {dependencies.map((dep) => {
                const depState = dep.state ? getTicketStateDisplay(dep.state) : null;
                return (
                  <button
                    key={dep.ticketId}
                    type="button"
                    onClick={() => onOpenDependency(dep)}
                    className="inline-flex max-w-full items-center gap-1 rounded-md border border-subtle bg-elevated px-1.5 py-0.5 text-[10.5px] text-fg-secondary transition hover:bg-hover hover:text-fg"
                  >
                    <span className="truncate">{dep.title || dep.ticketId}</span>
                    {depState && (
                      <span className={`shrink-0 rounded px-1 text-[9.5px] ${ticketToneBadgeClass(depState.tone)}`}>
                        {depState.label}
                      </span>
                    )}
                  </button>
                );
              })}
            </div>
          </div>
        )}

        {blockedReason && (
          <div
            data-testid="bot-ticket-detail-blocked-reason"
            className="rounded-lg bg-status-warn-bg px-2.5 py-2 text-status-warn-fg"
          >
            <div className="flex items-center gap-1 font-medium">
              <AlertTriangle className="h-3 w-3 shrink-0" aria-hidden="true" />
              <span>
                {detail.attention?.kind === "browser_takeover"
                  ? "等待浏览器人工接管"
                  : detail.state === "person/delivery"
                    ? "投递受阻"
                    : "阻塞原因"}
              </span>
            </div>
            <div className="mt-0.5 leading-relaxed">{blockedReason}</div>
          </div>
        )}

        {detail.deliveryError && !blockedReason && (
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
        {recovery.canRecover && (
          <Button
            type="button"
            variant="secondary"
            size="xs"
            data-testid="bot-ticket-retry-btn"
            title={`从${recovery.label}重试`}
            disabled={busy}
            onClick={() => void runAction(() => onCheckpointRecover(detail))}
          >
            <RotateCcw className="h-3 w-3" aria-hidden="true" />
            <span>从检查点重试</span>
          </Button>
        )}
        <Button
          type="button"
          variant="secondary"
          size="xs"
          data-testid="bot-ticket-copy-btn"
          disabled={busy}
          onClick={() => void runAction(() => onCopyTicket(detail))}
        >
          <Copy className="h-3 w-3" aria-hidden="true" />
          <span>复制任务</span>
        </Button>
        {reassignCandidates.length > 0 && (
          <Button
            type="button"
            variant="secondary"
            size="xs"
            data-testid="bot-ticket-reassign-toggle-btn"
            disabled={busy}
            onClick={() => setReassignOpen((v) => !v)}
          >
            <UserCheck className="h-3 w-3" aria-hidden="true" />
            <span>重新分配</span>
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

      {reassignOpen && reassignCandidates.length > 0 && (
        <div
          data-testid="bot-ticket-reassign-menu"
          className="space-y-1.5 rounded-xl border border-subtle bg-elevated p-2.5 text-[11px]"
        >
          <div className="font-medium text-fg-muted">选择接手负责人</div>
          <div className="flex flex-wrap gap-1.5">
            {reassignCandidates.map((bot) => (
              <button
                key={bot.id}
                type="button"
                data-testid={`bot-ticket-reassign-target-${bot.id}`}
                disabled={busy}
                onClick={() => {
                  setReassignOpen(false);
                  void runAction(() => onReassignTicket(detail, bot));
                }}
                className="rounded-lg border border-subtle bg-sidebar px-2 py-1 text-fg transition hover:border-strong hover:bg-hover disabled:opacity-50"
              >
                {bot.name}
              </button>
            ))}
          </div>
        </div>
      )}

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
 * Super-agent 任务工单控制中心：展示负责人、优先级、前置依赖、阻塞原因，
 * 支持同一目标重复执行聚合、检查点恢复重试、复制、重新分配与单独/批量停止。
 * @author ding.shichen
 */
export const BotTasksPanel: React.FC = () => {
  const sessionTickets = useHarnessStore((s) => s.sessionTickets);
  const bots = useHarnessStore((s) => s.bots);
  const activeSessionId = useHarnessStore((s) => s.activeSessionId);
  const selectedTicketDetail = useHarnessStore((s) => s.selectedTicketDetail);
  const selectedTicketLoading = useHarnessStore((s) => s.selectedTicketLoading);
  const activeThreadRootId = useHarnessStore((s) => s.activeThreadRootId);
  const client = useHarnessStore((s) => s.client);
  const refreshSessionTickets = useHarnessStore((s) => s.refreshSessionTickets);
  const openTicketDetail = useHarnessStore((s) => s.openTicketDetail);
  const closeTicketDetail = useHarnessStore((s) => s.closeTicketDetail);
  const stopBotTicket = useHarnessStore((s) => s.stopBotTicket);
  const retryBotTicket = useHarnessStore((s) => s.retryBotTicket);
  const unsubscribeBotThread = useHarnessStore((s) => s.unsubscribeBotThread);
  const openThread = useHarnessStore((s) => s.openThread);
  const insertIntoComposer = useHarnessStore((s) => s.insertIntoComposer);
  const showToast = useHarnessStore((s) => s.showToast);

  const [refreshing, setRefreshing] = useState(false);
  const [busyTicketIds, setBusyTicketIds] = useState<Record<string, boolean>>({});
  const [priorityOverrides, setPriorityOverrides] = useState<Record<string, BotTicketPriority>>({});
  const [assigneeOverrides, setAssigneeOverrides] = useState<Record<string, string>>({});
  const [expandedHistoryGroups, setExpandedHistoryGroups] = useState<Record<string, boolean>>({});
  const [reassignTicketId, setReassignTicketId] = useState<string | null>(null);
  const [batchMode, setBatchMode] = useState(false);
  const [selectedStopIds, setSelectedStopIds] = useState<Record<string, boolean>>({});
  const [batchStopping, setBatchStopping] = useState(false);
  const lastRefreshedSignatureRef = useRef<string | null>(null);

  const selectedTicketId = selectedTicketDetail?.ticketId ?? null;
  const selectedTicketBotId = selectedTicketDetail?.botId ?? null;
  const selectedTicketState = selectedTicketDetail?.state ?? null;
  const selectedTicketEnded = selectedTicketDetail?.ended ?? false;
  const selectedTicketUpdatedAt = selectedTicketDetail?.updatedAt ?? null;
  const selectedHasAttention = Boolean(selectedTicketDetail?.attention);

  useEffect(() => {
    setBatchMode(false);
    setSelectedStopIds({});
    setReassignTicketId(null);
  }, [activeSessionId]);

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
    const currentClient = useHarnessStore.getState().client;
    void currentClient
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

  const liveTickets = useMemo(
    () => sessionTickets.filter((t) => isTicketLive(t)),
    [sessionTickets]
  );

  const aggregatedGroups = useMemo(
    () => aggregateDuplicateGoalTickets(sessionTickets),
    [sessionTickets]
  );

  const grouped = useMemo(() => {
    const buckets: Record<TicketGroupKey, typeof aggregatedGroups> = {
      attention: [],
      working: [],
      done: []
    };
    for (const grp of aggregatedGroups) {
      const info = getTicketStateDisplay(grp.primary.state);
      buckets[info.group].push(grp);
    }
    return buckets;
  }, [aggregatedGroups]);

  const handleCyclePriority = (ticketId: string, next: BotTicketPriority) => {
    setPriorityOverrides((prev) => ({ ...prev, [ticketId]: next }));
  };

  const handleCheckpointRecover = async (ticket: BotTicketCard | BotTicketDetail) => {
    const recovery = deriveTicketCheckpointRecovery(ticket);
    if (!recovery.canRecover) return;
    if (recovery.mode === "direct_retry") {
      await retryBotTicket(ticket.botId, ticket.ticketId);
      return;
    }
    const prompt = buildTicketCheckpointResumePrompt(ticket, recovery.label);
    if (activeSessionId) {
      try {
        await client.call("session.send", {
          sessionId: activeSessionId,
          content: prompt,
          attachments: [],
          ...(ticket.threadRootId ? { replyToMessageId: ticket.threadRootId } : {})
        });
        showToast(`已从${recovery.label}发起续跑任务`);
        return;
      } catch {
        // 无法直发时回填输入框供用户确认
      }
    }
    insertIntoComposer(prompt, "replace");
    showToast("已填充断点恢复指令至输入框");
  };

  const handleCopyTicket = async (ticket: BotTicketCard | BotTicketDetail) => {
    const payload = buildTicketCopyPayload(ticket);
    await copyTextToClipboard(payload, showToast, "已复制任务内容");
  };

  const handleReassignTicket = async (
    ticket: BotTicketCard | BotTicketDetail,
    targetBot: BotSummary
  ) => {
    const prompt = buildTicketReassignPrompt(ticket, targetBot.name);
    setAssigneeOverrides((prev) => ({ ...prev, [ticket.ticketId]: targetBot.name }));
    setReassignTicketId(null);
    if (activeSessionId) {
      try {
        await client.call("session.send", {
          sessionId: activeSessionId,
          content: prompt,
          attachments: [],
          ...(ticket.threadRootId ? { replyToMessageId: ticket.threadRootId } : {})
        });
        showToast(`已将任务重新分配给 ${targetBot.name}`);
        return;
      } catch (err) {
        showToast(err instanceof Error ? err.message : "重新分配失败");
        return;
      }
    }
    insertIntoComposer(prompt, "replace");
    showToast(`已生成分配给 ${targetBot.name} 的任务指令`);
  };

  const handleQuickAction = async (ticket: BotTicketCard, action: "retry" | "stop") => {
    if (busyTicketIds[ticket.ticketId]) return;
    setBusyTicketIds((prev) => ({ ...prev, [ticket.ticketId]: true }));
    try {
      if (action === "retry") {
        await handleCheckpointRecover(ticket);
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

  const handleBatchStop = async (targets: readonly BotTicketCard[]) => {
    if (batchStopping || targets.length === 0) return;
    setBatchStopping(true);
    try {
      for (const t of targets) {
        await stopBotTicket(t.botId, t.ticketId);
      }
      setSelectedStopIds({});
      setBatchMode(false);
      showToast(`已批量停止 ${targets.length} 个任务`);
    } finally {
      setBatchStopping(false);
    }
  };

  const handleOpenDependency = (dep: BotTicketDependency) => {
    const matched = sessionTickets.find((item) => item.ticketId === dep.ticketId);
    if (matched) {
      void openTicketDetail(matched.botId, matched.ticketId);
    } else {
      showToast(`未在当前会话找到前置任务「${dep.title || dep.ticketId}」`);
    }
  };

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
    const detailPriority = deriveTicketPriority(selectedTicketDetail, priorityOverrides);
    const detailAssignee = deriveTicketAssigneeName(selectedTicketDetail, assigneeOverrides);
    return (
      <TicketDetailView
        detail={selectedTicketDetail}
        allTickets={sessionTickets}
        availableBots={bots}
        priority={detailPriority}
        assigneeName={detailAssignee}
        activeThreadRootId={activeThreadRootId}
        onBack={closeTicketDetail}
        onCyclePriority={handleCyclePriority}
        onStop={(botId, ticketId) => stopBotTicket(botId, ticketId)}
        onCheckpointRecover={handleCheckpointRecover}
        onCopyTicket={handleCopyTicket}
        onReassignTicket={handleReassignTicket}
        onOpenDependency={handleOpenDependency}
        onOpenThread={(rootId) => void openThread(rootId)}
        onUnsubscribe={(botId, thread) => unsubscribeBotThread(botId, thread)}
      />
    );
  }

  const selectedLiveTickets = liveTickets.filter((t) => selectedStopIds[t.ticketId]);

  return (
    <div data-testid="im-right-panel-tasks" className="space-y-3">
      <div className="flex items-center justify-between gap-2 px-0.5">
        <div className="flex items-center gap-1.5">
          {liveTickets.length > 0 && (
            <>
              <button
                type="button"
                data-testid="bot-tasks-batch-toggle-btn"
                onClick={() => {
                  setBatchMode((prev) => !prev);
                  setSelectedStopIds({});
                }}
                className={`rounded-md border px-2 py-0.5 text-[11px] transition ${
                  batchMode
                    ? "border-accent bg-accent-soft text-accent"
                    : "border-subtle bg-elevated text-fg-secondary hover:bg-hover hover:text-fg"
                }`}
              >
                {batchMode ? "退出批量" : "批量管理"}
              </button>
              {!batchMode && liveTickets.length > 1 && (
                <button
                  type="button"
                  data-testid="bot-tasks-stop-all-btn"
                  disabled={batchStopping}
                  onClick={() => void handleBatchStop(liveTickets)}
                  className="inline-flex items-center gap-1 rounded-md border border-subtle bg-elevated px-2 py-0.5 text-[11px] text-danger transition hover:bg-danger/10 disabled:opacity-50"
                >
                  <Square className="h-2.5 w-2.5" aria-hidden="true" />
                  <span>全部停止（{liveTickets.length}）</span>
                </button>
              )}
            </>
          )}
        </div>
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

      {batchMode && liveTickets.length > 0 && (
        <div
          data-testid="bot-tasks-batch-bar"
          className="flex items-center justify-between gap-2 rounded-xl border border-subtle bg-elevated px-2.5 py-1.5 text-[11px]"
        >
          <button
            type="button"
            data-testid="bot-tasks-select-all-btn"
            onClick={() => {
              if (selectedLiveTickets.length === liveTickets.length) {
                setSelectedStopIds({});
              } else {
                const next: Record<string, boolean> = {};
                for (const t of liveTickets) next[t.ticketId] = true;
                setSelectedStopIds(next);
              }
            }}
            className="text-fg-secondary hover:text-fg"
          >
            {selectedLiveTickets.length === liveTickets.length ? "取消全选" : "全选进行中"}
          </button>
          <button
            type="button"
            data-testid="bot-tasks-batch-stop-confirm-btn"
            disabled={batchStopping || selectedLiveTickets.length === 0}
            onClick={() => void handleBatchStop(selectedLiveTickets)}
            className="inline-flex items-center gap-1 rounded-md bg-danger px-2 py-0.5 font-medium text-on-solid transition hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-45"
          >
            <Square className="h-2.5 w-2.5" aria-hidden="true" />
            <span>停止已选（{selectedLiveTickets.length}）</span>
          </button>
        </div>
      )}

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
                {items.map((group) => {
                  const ticket = group.primary;
                  const info = getTicketStateDisplay(ticket.state);
                  const live = isTicketLive(ticket);
                  const cardBusy = Boolean(busyTicketIds[ticket.ticketId]);
                  const priority = deriveTicketPriority(ticket, priorityOverrides);
                  const assigneeName = deriveTicketAssigneeName(ticket, assigneeOverrides);
                  const dependencies = deriveTicketDependencies(ticket, sessionTickets);
                  const blockedReason = deriveTicketBlockedReason(ticket, dependencies);
                  const recovery = deriveTicketCheckpointRecovery(ticket);
                  const historyExpanded = Boolean(expandedHistoryGroups[group.groupKey]);
                  const isReassignOpen = reassignTicketId === ticket.ticketId;
                  const reassignCandidates = bots.filter((b) => b.id !== ticket.botId);
                  const isChecked = Boolean(selectedStopIds[ticket.ticketId]);
                  const previewText =
                    ticket.state === "person/delivery" && ticket.preview
                      ? formatDeliveryFailureMessage(ticket.preview)
                      : ticket.preview;

                  return (
                    <div
                      key={ticket.ticketId}
                      data-testid={`bot-ticket-card-${ticket.ticketId}`}
                      data-ticket-run-count={String(group.runCount)}
                      className="rounded-xl border border-subtle bg-elevated p-2.5 transition hover:border-strong"
                    >
                      <div className="flex items-start gap-2">
                        {batchMode && live && (
                          <button
                            type="button"
                            role="checkbox"
                            aria-checked={isChecked}
                            aria-label={`选择任务 ${ticket.title}`}
                            data-testid={`bot-ticket-select-${ticket.ticketId}`}
                            onClick={() =>
                              setSelectedStopIds((prev) => ({
                                ...prev,
                                [ticket.ticketId]: !prev[ticket.ticketId]
                              }))
                            }
                            className={`mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center rounded border transition ${
                              isChecked
                                ? "border-accent bg-accent text-on-solid"
                                : "border-strong bg-sidebar text-transparent"
                            }`}
                          >
                            <Check className="h-3 w-3" aria-hidden="true" />
                          </button>
                        )}
                        <div className="min-w-0 flex-1">
                          <button
                            type="button"
                            onClick={() => void openTicketDetail(ticket.botId, ticket.ticketId)}
                            className="w-full text-left"
                          >
                            <div className="flex items-start justify-between gap-1.5">
                              <span className="line-clamp-2 text-xs font-medium leading-snug text-fg">
                                {ticket.title}
                              </span>
                              <span
                                className={`shrink-0 rounded-full px-1.5 py-0.5 text-[10px] font-medium ${ticketToneBadgeClass(info.tone)}`}
                              >
                                {info.label}
                              </span>
                            </div>

                            <div className="mt-1 flex flex-wrap items-center gap-1 text-[10.5px] text-fg-muted">
                              <span
                                data-testid={`bot-ticket-priority-${ticket.ticketId}`}
                                className={`rounded-full px-1.5 py-0.25 text-[10px] font-medium ${ticketPriorityBadgeClass(priority)}`}
                              >
                                {formatTicketPriorityLabel(priority, true)}
                              </span>
                              <span data-testid={`bot-ticket-assignee-${ticket.ticketId}`} className="truncate">
                                负责人：{assigneeName}
                              </span>
                              <span>·</span>
                              <span>{formatShortTime(ticket.updatedAt)}</span>
                            </div>
                          </button>

                          {dependencies.length > 0 && (
                            <div
                              data-testid={`bot-ticket-deps-${ticket.ticketId}`}
                              className="mt-1.5 flex flex-wrap items-center gap-1 text-[10.5px]"
                            >
                              <span className="inline-flex items-center gap-0.5 text-fg-muted">
                                <GitBranch className="h-2.5 w-2.5" aria-hidden="true" />
                                <span>依赖</span>
                              </span>
                              {dependencies.map((dep) => (
                                <button
                                  key={dep.ticketId}
                                  type="button"
                                  onClick={() => handleOpenDependency(dep)}
                                  className="max-w-[160px] truncate rounded border border-subtle bg-sidebar px-1.5 py-0.5 text-[10px] text-fg-secondary transition hover:bg-hover hover:text-fg"
                                >
                                  {dep.title || dep.ticketId}
                                </button>
                              ))}
                            </div>
                          )}

                          {blockedReason ? (
                            <p
                              data-testid={`bot-ticket-blocked-${ticket.ticketId}`}
                              className="mt-1.5 line-clamp-2 rounded-lg bg-status-warn-bg px-2 py-1 text-[11px] text-status-warn-fg"
                            >
                              阻塞：{blockedReason}
                            </p>
                          ) : previewText ? (
                            <p className="mt-1 line-clamp-2 text-[11px] text-fg-secondary">
                              {previewText}
                            </p>
                          ) : null}

                          {group.runCount > 1 && (
                            <div className="mt-1.5">
                              <button
                                type="button"
                                data-testid={`bot-ticket-runs-toggle-${ticket.ticketId}`}
                                aria-expanded={historyExpanded}
                                onClick={() =>
                                  setExpandedHistoryGroups((prev) => ({
                                    ...prev,
                                    [group.groupKey]: !prev[group.groupKey]
                                  }))
                                }
                                className="inline-flex items-center gap-1 rounded-md bg-sidebar px-1.5 py-0.5 text-[10.5px] text-fg-secondary transition hover:bg-hover hover:text-fg"
                              >
                                <History className="h-3 w-3" aria-hidden="true" />
                                <span>已聚合 {group.runCount} 次执行</span>
                                {historyExpanded ? (
                                  <ChevronDown className="h-3 w-3" aria-hidden="true" />
                                ) : (
                                  <ChevronRight className="h-3 w-3" aria-hidden="true" />
                                )}
                              </button>
                              {historyExpanded && (
                                <div
                                  data-testid={`bot-ticket-runs-list-${ticket.ticketId}`}
                                  className="mt-1 space-y-1 rounded-lg border border-subtle bg-sidebar p-1.5"
                                >
                                  {group.runs.map((run, idx) => {
                                    const runInfo = getTicketStateDisplay(run.state);
                                    const runNo = group.runs.length - idx;
                                    return (
                                      <button
                                        key={run.ticketId}
                                        type="button"
                                        data-testid={`bot-ticket-run-item-${run.ticketId}`}
                                        onClick={() => void openTicketDetail(run.botId, run.ticketId)}
                                        className="flex w-full items-center justify-between gap-2 rounded-md px-1.5 py-1 text-left text-[10.5px] transition hover:bg-hover"
                                      >
                                        <span className="min-w-0 truncate text-fg-secondary">
                                          第 {runNo} 次 · {formatShortTime(run.updatedAt)}
                                        </span>
                                        <span
                                          className={`shrink-0 rounded-full px-1.5 py-0.25 text-[9.5px] font-medium ${ticketToneBadgeClass(runInfo.tone)}`}
                                        >
                                          {runInfo.label}
                                        </span>
                                      </button>
                                    );
                                  })}
                                </div>
                              )}
                            </div>
                          )}

                          <div className="mt-2 flex flex-wrap items-center justify-between gap-1 text-[11px] text-fg-muted">
                            <div className="flex flex-wrap items-center gap-1">
                              {ticket.threadRootId &&
                                (activeThreadRootId === ticket.threadRootId ? (
                                  <span className="px-1 py-0.5 text-fg-muted">已打开</span>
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
                              <button
                                type="button"
                                data-testid={`bot-ticket-quick-copy-${ticket.ticketId}`}
                                onClick={() => void handleCopyTicket(ticket)}
                                className="rounded px-1.5 py-0.5 text-fg-secondary hover:bg-hover hover:text-fg"
                              >
                                复制
                              </button>
                              {reassignCandidates.length > 0 && (
                                <button
                                  type="button"
                                  data-testid={`bot-ticket-quick-reassign-${ticket.ticketId}`}
                                  onClick={() =>
                                    setReassignTicketId((cur) =>
                                      cur === ticket.ticketId ? null : ticket.ticketId
                                    )
                                  }
                                  className="rounded px-1.5 py-0.5 text-fg-secondary hover:bg-hover hover:text-fg"
                                >
                                  重新分配
                                </button>
                              )}
                            </div>

                            <div className="flex shrink-0 items-center gap-1">
                              {recovery.canRecover && (
                                <button
                                  type="button"
                                  disabled={cardBusy}
                                  data-testid={`bot-ticket-quick-retry-${ticket.ticketId}`}
                                  title={`从${recovery.label}重试`}
                                  onClick={() => void handleQuickAction(ticket, "retry")}
                                  className="rounded px-1.5 py-0.5 text-accent hover:bg-accent-soft disabled:cursor-not-allowed disabled:opacity-50"
                                >
                                  检查点重试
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

                          {isReassignOpen && reassignCandidates.length > 0 && (
                            <div
                              data-testid={`bot-ticket-reassign-picker-${ticket.ticketId}`}
                              className="mt-1.5 flex flex-wrap items-center gap-1 rounded-lg border border-subtle bg-sidebar p-1.5 text-[10.5px]"
                            >
                              <span className="text-fg-muted">分配给：</span>
                              {reassignCandidates.map((bot) => (
                                <button
                                  key={bot.id}
                                  type="button"
                                  data-testid={`bot-ticket-reassign-opt-${ticket.ticketId}-${bot.id}`}
                                  onClick={() => void handleReassignTicket(ticket, bot)}
                                  className="rounded bg-elevated px-1.5 py-0.5 text-fg transition hover:bg-hover"
                                >
                                  {bot.name}
                                </button>
                              ))}
                            </div>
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
