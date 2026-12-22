import React, { useEffect, useMemo, useState } from "react";
import {
  AlertTriangle,
  CalendarClock,
  CheckCircle2,
  Clock3,
  MessageSquareText,
  Package,
  RotateCcw,
  StopCircle
} from "lucide-react";
import {
  formatRoutineTimezoneLabel,
  type AdminBotDeliverableItem,
  type AdminBotOutboxItem,
  type AdminBotRoutineItem,
  type AdminBotTicketItem
} from "@tracking-harness/protocol";
import { Button, Switch } from "@tracking-harness/ui/primitives";
import {
  formatBotOutboxKindLabel,
  formatBotRoutineStatusLabel,
  formatBotTicketStateLabel,
  getBotTicketStateTone
} from "../utils/labels.js";
import { PanelCard, StatusBadge, TablePagination, formatDateTime } from "./AdminPrimitives.js";

const ACTIVITY_PAGE_SIZE = 20;

export type ActivityFilterGroup = "all" | "completed" | "active" | "attention_error";

type TimelineEntry =
  | {
      kind: "ticket";
      id: string;
      at: string;
      ticket: AdminBotTicketItem;
    }
  | {
      kind: "routine";
      id: string;
      at: string;
      routine: AdminBotRoutineItem;
    }
  | {
      kind: "report";
      id: string;
      at: string;
      outbox: AdminBotOutboxItem;
    };

function isCompletedTicket(state: string): boolean {
  return state === "completed" || state === "merged";
}

function isAttentionOrErrorTicket(state: string): boolean {
  return (
    state === "person/answer" ||
    state === "person/review" ||
    state === "person/failed" ||
    state === "person/blocked" ||
    state === "person/delivery"
  );
}

function isActiveTicket(state: string): boolean {
  return state === "working" || state === "working/queued" || state === "idle";
}

function matchesActivityFilter(state: string, group: ActivityFilterGroup): boolean {
  if (group === "all") return true;
  if (group === "completed") return isCompletedTicket(state);
  if (group === "active") return isActiveTicket(state);
  if (group === "attention_error") return isAttentionOrErrorTicket(state);
  return true;
}

function formatDayBucketLabel(iso: string): { key: string; label: string } {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    return { key: "unknown", label: "更早记录" };
  }
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  const key = `${y}-${m}-${d}`;

  const nowDate = new Date();
  const todayKey = `${nowDate.getFullYear()}-${String(nowDate.getMonth() + 1).padStart(2, "0")}-${String(nowDate.getDate()).padStart(2, "0")}`;
  const yesterday = new Date(nowDate.getTime() - 86_400_000);
  const yesterdayKey = `${yesterday.getFullYear()}-${String(yesterday.getMonth() + 1).padStart(2, "0")}-${String(yesterday.getDate()).padStart(2, "0")}`;

  if (key === todayKey) return { key, label: "今天" };
  if (key === yesterdayKey) return { key, label: "昨天" };
  return {
    key,
    label: date.toLocaleDateString("zh-CN", { year: "numeric", month: "long", day: "numeric" })
  };
}

function formatShortTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" });
}

/**
 * 单个 Bot 详情页默认首屏：「工作动态与完成事项」（分段成果摘要 + 按日期聚合的拟人化工作日志时间线）。
 * @author ding.shichen
 */
export const BotActivityTimelinePanel: React.FC<{
  botStatus: "active" | "disabled";
  tickets: AdminBotTicketItem[];
  deliverables: AdminBotDeliverableItem[];
  routines: AdminBotRoutineItem[];
  outbox: AdminBotOutboxItem[];
  canWrite: boolean;
  isBusy: (key: string) => boolean;
  filter: ActivityFilterGroup;
  onFilterChange: (next: ActivityFilterGroup) => void;
  onInspectTicket: (ticketId: string) => void;
  onStopTicket: (ticket: AdminBotTicketItem) => void;
  onRetryTicket: (ticket: AdminBotTicketItem) => void;
  onOpenDeliverable: (deliverable: AdminBotDeliverableItem) => void;
}> = ({
  botStatus,
  tickets,
  deliverables,
  routines,
  outbox,
  canWrite,
  isBusy,
  filter,
  onFilterChange,
  onInspectTicket,
  onStopTicket,
  onRetryTicket,
  onOpenDeliverable
}) => {
  const [includeExtras, setIncludeExtras] = useState(true);
  const [page, setPage] = useState(1);

  useEffect(() => {
    setPage(1);
  }, [filter, includeExtras]);

  const deliverablesByTicket = useMemo(() => {
    const map = new Map<string, AdminBotDeliverableItem[]>();
    for (const d of deliverables) {
      if (!d.ticketId) continue;
      const list = map.get(d.ticketId) ?? [];
      list.push(d);
      map.set(d.ticketId, list);
    }
    return map;
  }, [deliverables]);

  const completedTickets = useMemo(
    () => tickets.filter((t) => isCompletedTicket(t.state)),
    [tickets]
  );
  const activeCount = useMemo(
    () => tickets.filter((t) => isActiveTicket(t.state)).length,
    [tickets]
  );
  const attentionErrorCount = useMemo(
    () => tickets.filter((t) => isAttentionOrErrorTicket(t.state)).length,
    [tickets]
  );

  const extraEntries = useMemo<TimelineEntry[]>(() => {
    const entries: TimelineEntry[] = [];
    for (const r of routines) {
      if (!r.lastRunAt) continue;
      entries.push({
        kind: "routine",
        id: `routine:${r.id}`,
        at: r.lastRunAt,
        routine: r
      });
    }

    // 仅融入无 ticketId 或独立发送的重要汇报，避免与工单卡片重复刷屏
    const ticketIds = new Set(tickets.map((t) => t.ticketId));
    for (const item of outbox.slice(0, 20)) {
      if (item.status !== "sent") continue;
      if (item.kind === "acknowledgement") continue;
      if (item.ticketId && ticketIds.has(item.ticketId)) continue;
      entries.push({
        kind: "report",
        id: `outbox:${item.id}`,
        at: item.sentAt || item.createdAt,
        outbox: item
      });
    }
    return entries;
  }, [routines, outbox, tickets]);

  const allTimelineCount = includeExtras ? tickets.length + extraEntries.length : tickets.length;

  const timelineEntries = useMemo(() => {
    const entries: TimelineEntry[] = [];

    for (const ticket of tickets) {
      if (!matchesActivityFilter(ticket.state, filter)) continue;
      entries.push({
        kind: "ticket",
        id: `ticket:${ticket.ticketId}`,
        at: ticket.updatedAt || ticket.createdAt,
        ticket
      });
    }

    if (includeExtras && filter === "all") {
      entries.push(...extraEntries);
    }

    entries.sort((a, b) => b.at.localeCompare(a.at));
    return entries;
  }, [tickets, extraEntries, filter, includeExtras]);

  const totalPages = Math.max(1, Math.ceil(timelineEntries.length / ACTIVITY_PAGE_SIZE));
  const safePage = Math.min(page, totalPages);
  const pagedEntries = useMemo(
    () =>
      timelineEntries.slice(
        (safePage - 1) * ACTIVITY_PAGE_SIZE,
        safePage * ACTIVITY_PAGE_SIZE
      ),
    [timelineEntries, safePage]
  );

  const groupedTimeline = useMemo(() => {
    const buckets: Array<{ key: string; label: string; items: TimelineEntry[] }> = [];
    const byKey = new Map<string, { key: string; label: string; items: TimelineEntry[] }>();
    for (const entry of pagedEntries) {
      const bucketInfo = formatDayBucketLabel(entry.at);
      let bucket = byKey.get(bucketInfo.key);
      if (!bucket) {
        bucket = { key: bucketInfo.key, label: bucketInfo.label, items: [] };
        byKey.set(bucketInfo.key, bucket);
        buckets.push(bucket);
      }
      bucket.items.push(entry);
    }
    return buckets;
  }, [pagedEntries]);

  const filterButtons: Array<{ id: ActivityFilterGroup; label: string; count: number }> = [
    { id: "all", label: "全部工作记录", count: allTimelineCount },
    { id: "completed", label: "已完成事项", count: completedTickets.length },
    { id: "active", label: "进行中", count: activeCount },
    { id: "attention_error", label: "待处理与异常", count: attentionErrorCount }
  ];

  const hasFilterOrHiddenExtras =
    filter !== "all" || (!includeExtras && extraEntries.length > 0);

  return (
    <div className="space-y-4" data-testid="admin-bot-activity-tab">
      <PanelCard
        title="工作记录与任务成果"
        actions={
          filter === "all" ? (
            <label className="flex items-center gap-1.5 rounded-lg border border-subtle bg-sidebar px-2.5 py-1 text-xs text-fg-secondary">
              <Switch
                checked={includeExtras}
                onCheckedChange={setIncludeExtras}
                aria-label="包含例行任务与汇报动态"
              />
              <span>含例行与汇报</span>
            </label>
          ) : undefined
        }
      >
        {/* 筛选胶囊栏 */}
        <div className="mb-4 flex flex-wrap items-center gap-1.5">
          {filterButtons.map((btn) => (
            <button
              key={btn.id}
              type="button"
              aria-pressed={filter === btn.id}
              data-testid={`bot-activity-filter-${btn.id}`}
              onClick={() => onFilterChange(btn.id)}
              className={`cursor-pointer rounded-lg px-2.5 py-1 text-xs font-medium transition-colors ${
                filter === btn.id
                  ? "bg-accent-soft text-accent"
                  : "bg-sidebar text-fg-secondary hover:bg-hover hover:text-fg"
              }`}
            >
              <span>{btn.label}</span>
              {btn.count > 0 && (
                <span className="font-code ml-1.5 text-[11px] opacity-80">{btn.count}</span>
              )}
            </button>
          ))}
        </div>

        {groupedTimeline.length === 0 ? (
          <div
            data-testid="bot-activity-empty"
            className="flex flex-col items-center justify-center gap-2 py-8 text-center text-xs text-fg-muted"
          >
            <span>{hasFilterOrHiddenExtras ? "当前筛选下暂无工作记录" : "暂无工作记录"}</span>
            {hasFilterOrHiddenExtras && (
              <Button
                variant="secondary"
                size="xs"
                data-testid="bot-activity-reset-filter"
                onClick={() => {
                  if (filter !== "all") onFilterChange("all");
                  if (!includeExtras && extraEntries.length > 0) setIncludeExtras(true);
                }}
                className="font-normal"
              >
                重置筛选
              </Button>
            )}
          </div>
        ) : (
          <div className="space-y-5">
            {groupedTimeline.map((group) => (
              <div key={group.key} className="space-y-2.5">
                <div className="flex items-center gap-2 text-[11px] font-medium text-fg-muted">
                  <span>{group.label}</span>
                  <span className="h-px flex-1 bg-subtle" />
                </div>

                <div className="space-y-2.5 border-l-2 border-subtle pl-3.5">
                  {group.items.map((entry) => {
                    if (entry.kind === "routine") {
                      const r = entry.routine;
                      return (
                        <div
                          key={entry.id}
                          className="rounded-xl border border-subtle bg-sidebar px-3.5 py-2.5 text-xs"
                        >
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <div className="flex items-center gap-2">
                              <CalendarClock className="h-3.5 w-3.5 text-fg-muted" aria-hidden="true" />
                              <span className="font-medium text-fg">例行任务 · {r.name}</span>
                              <StatusBadge
                                tone={
                                  r.lastStatus === "failed" || r.lastStatus === "error"
                                    ? "danger"
                                    : r.lastStatus === "running"
                                      ? "accent"
                                      : "neutral"
                                }
                                label={formatBotRoutineStatusLabel(r.lastStatus)}
                              />
                            </div>
                            <span className="text-[11px] text-fg-muted">
                              {formatShortTime(entry.at)}
                            </span>
                          </div>
                          <div className="mt-1 text-[11px] text-fg-secondary">
                            {r.scheduleCron
                              ? `Cron：${r.scheduleCron}（${formatRoutineTimezoneLabel(r.scheduleTimezone ?? undefined)}）`
                              : "手动 / 一次性触发"}
                          </div>
                        </div>
                      );
                    }

                    if (entry.kind === "report") {
                      const msg = entry.outbox;
                      return (
                        <div
                          key={entry.id}
                          className="rounded-xl border border-subtle bg-sidebar px-3.5 py-2.5 text-xs"
                        >
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <div className="flex items-center gap-2">
                              <MessageSquareText
                                className="h-3.5 w-3.5 text-fg-muted"
                                aria-hidden="true"
                              />
                              <span className="font-medium text-fg">
                                发出{formatBotOutboxKindLabel(msg.kind)}
                              </span>
                            </div>
                            <span className="text-[11px] text-fg-muted">
                              {formatShortTime(entry.at)}
                            </span>
                          </div>
                          <div className="mt-1 line-clamp-3 whitespace-pre-wrap text-fg-secondary">
                            {msg.text}
                          </div>
                        </div>
                      );
                    }

                    const t = entry.ticket;
                    const rowBusy = isBusy(`ticket:${t.ticketId}`);
                    const ticketDeliverables = deliverablesByTicket.get(t.ticketId) ?? [];
                    const completed = isCompletedTicket(t.state);

                    return (
                      <div
                        key={entry.id}
                        data-testid={`bot-detail-ticket-row-${t.ticketId}`}
                        className={`rounded-xl border p-3.5 text-xs transition ${
                          t.deliveryError || isAttentionOrErrorTicket(t.state)
                            ? "border-danger/30 bg-elevated"
                            : completed
                              ? "border-subtle bg-elevated hover:border-strong"
                              : "border-accent/30 bg-elevated"
                        }`}
                      >
                        <div className="flex flex-wrap items-start justify-between gap-2">
                          <div className="min-w-0 flex-1 space-y-1">
                            <div className="flex flex-wrap items-center gap-2">
                              {completed ? (
                                <CheckCircle2
                                  className="h-4 w-4 shrink-0 text-status-success-fg"
                                  aria-hidden="true"
                                />
                              ) : t.deliveryError ? (
                                <AlertTriangle
                                  className="h-4 w-4 shrink-0 text-danger"
                                  aria-hidden="true"
                                />
                              ) : (
                                <Clock3
                                  className="h-4 w-4 shrink-0 text-accent"
                                  aria-hidden="true"
                                />
                              )}
                              <button
                                type="button"
                                onClick={() => onInspectTicket(t.ticketId)}
                                className="cursor-pointer text-left text-sm font-medium text-fg hover:text-accent hover:underline"
                              >
                                {t.title}
                              </button>
                              <StatusBadge
                                tone={getBotTicketStateTone(t.state)}
                                label={formatBotTicketStateLabel(t.state)}
                              />
                            </div>
                            <div className="flex flex-wrap items-center gap-2 text-[11px] text-fg-muted">
                              <span className="font-code">{t.shortName}</span>
                              <span>·</span>
                              <span>共 {t.assignmentCount} 轮执行</span>
                              <span>·</span>
                              <span>更新于 {formatDateTime(t.updatedAt)}</span>
                            </div>
                          </div>

                          <div className="flex shrink-0 items-center gap-1.5">
                            <Button
                              variant="secondary"
                              size="xs"
                              onClick={() => onInspectTicket(t.ticketId)}
                              className="whitespace-nowrap font-normal"
                            >
                              查看记录
                            </Button>
                            {canWrite && !t.ended && (
                              <Button
                                variant="secondary"
                                size="xs"
                                disabled={rowBusy}
                                aria-label={`停止任务 ${t.title}`}
                                onClick={() => onStopTicket(t)}
                                className="gap-1 whitespace-nowrap font-normal text-status-warn-fg"
                              >
                                <StopCircle className="h-3 w-3" />
                                <span>停止</span>
                              </Button>
                            )}
                            {canWrite && t.canRetry && botStatus === "active" && (
                              <Button
                                variant="secondary"
                                size="xs"
                                disabled={rowBusy}
                                aria-label={`重试任务 ${t.title}`}
                                onClick={() => onRetryTicket(t)}
                                className="gap-1 whitespace-nowrap font-normal text-accent"
                              >
                                <RotateCcw className="h-3 w-3" />
                                <span>重试</span>
                              </Button>
                            )}
                          </div>
                        </div>

                        {/* 工作成果摘要 / 待回答 / 报错 */}
                        {t.deliveryError ? (
                          <div className="mt-2.5 rounded-lg border border-danger/25 bg-danger/10 px-3 py-2 font-code text-[11px] text-danger">
                            {t.deliveryError.error}
                          </div>
                        ) : t.attention ? (
                          <div className="mt-2.5 rounded-lg border border-warn/30 bg-warn/10 px-3 py-2 text-fg">
                            <span className="font-medium text-status-warn-fg">待确认：</span>
                            <span>{t.attention.question}</span>
                          </div>
                        ) : t.lastAssignmentReport?.summary ? (
                          <div className="mt-2.5 rounded-lg border border-subtle bg-sidebar px-3 py-2 leading-relaxed text-fg-secondary">
                            <span className="font-medium text-fg">工作成果：</span>
                            <span className="whitespace-pre-wrap">
                              {t.lastAssignmentReport.summary}
                            </span>
                          </div>
                        ) : t.preview ? (
                          <div className="mt-2 text-fg-secondary">{t.preview}</div>
                        ) : null}

                        {/* 关联产物直达标签 */}
                        {ticketDeliverables.length > 0 && (
                          <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
                            {ticketDeliverables.map((d) => (
                              <button
                                key={d.id}
                                type="button"
                                onClick={() => onOpenDeliverable(d)}
                                className="inline-flex max-w-xs cursor-pointer items-center gap-1 rounded-full border border-subtle bg-sidebar px-2.5 py-0.5 text-[11px] text-fg-secondary transition hover:border-accent hover:text-accent"
                                title={`查看产物：${d.title}`}
                              >
                                <Package className="h-3 w-3 shrink-0" aria-hidden="true" />
                                <span className="truncate">{d.title}</span>
                              </button>
                            ))}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>
            ))}
          </div>
        )}

        <TablePagination
          testId="bot-activity-pagination"
          page={safePage}
          pageSize={ACTIVITY_PAGE_SIZE}
          total={timelineEntries.length}
          itemCount={pagedEntries.length}
          onPageChange={setPage}
        />
      </PanelCard>
    </div>
  );
};
