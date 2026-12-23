import React, { useEffect, useRef, useState } from "react";
import {
  Activity,
  AlertTriangle,
  ArrowLeft,
  ArrowUpRight,
  Bot,
  Check,
  Compass,
  Copy,
  Cpu,
  Feather,
  ListChecks,
  MoreHorizontal,
  Orbit,
  Power,
  PowerOff,
  RefreshCw,
  RotateCcw,
  Sparkles,
  Square,
  StopCircle,
  Terminal,
  Trash2
} from "lucide-react";
import {
  formatRoutineTimezoneLabel,
  type AdminBotDeliverableItem,
  type AdminBotEffectItem,
  type AdminBotRuntimeDetail,
  type AdminBotSummary,
  type AdminBotTicketDetail,
  type AdminBotTicketItem,
  type BotAvatar,
  type ControlModelSummary
} from "@tracking-harness/protocol";
import { Button, DropdownButton, Switch } from "@tracking-harness/ui/primitives";
import type { AdminControlCenterClient } from "../api/admin-client.js";
import {
  formatAdminBotHealthIssueLabel,
  formatAdminBotStatusLabel,
  formatBotAssignmentStateLabel,
  formatBotBgJobKindLabel,
  formatBotBgJobStatusLabel,
  formatBotDecisionKindLabel,
  formatBotEffectKindLabel,
  formatBotOutboxKindLabel,
  formatBotOutboxStatusLabel,
  formatBotReportStateLabel,
  formatBotRoutineStatusLabel,
  formatBotTicketStateLabel,
  formatBotTraceLevelLabel,
  formatBotTraceRoleLabel,
  formatLlmLogStatusLabel,
  formatRuntimeModeLabel,
  formatSandboxStatusLabel,
  getBotTicketStateTone
} from "../utils/labels.js";
import {
  AdminModal,
  PanelCard,
  StatusBadge,
  TablePagination,
  formatDateTime,
  formatTokens,
  useBusyGuard
} from "./AdminPrimitives.js";
import { useAdminToast } from "./AdminToast.js";
import {
  BotActivityTimelinePanel,
  type ActivityFilterGroup
} from "./BotActivityTimelinePanel.js";
import { BotDeliverablesPanel } from "./BotDeliverablesPanel.js";
import { BotEmployeeDesk, resolveBotMoodMeta } from "./BotEmployeeDesk.js";

const AUTO_REFRESH_INTERVAL_MS = 10_000;
const EFFECTS_PAGE_SIZE = 20;
const LLM_LOGS_PAGE_SIZE = 20;

const PRESET_ICON_MAP = {
  spark: Sparkles,
  bot: Bot,
  compass: Compass,
  feather: Feather,
  terminal: Terminal,
  planet: Orbit
} as const;

const AVATAR_TONE_CLASS_MAP: Record<string, string> = {
  terracotta: "bot-avatar-tone-terracotta",
  ocean: "bot-avatar-tone-ocean",
  sage: "bot-avatar-tone-sage",
  amber: "bot-avatar-tone-amber",
  plum: "bot-avatar-tone-plum",
  slate: "bot-avatar-tone-slate"
};

export const BotBadgeIcon: React.FC<{ avatar?: BotAvatar | null }> = ({ avatar }) => {
  const presetId = avatar?.kind === "preset" ? avatar.presetId : "bot";
  const colorId = avatar?.kind === "preset" ? avatar.color : "slate";
  const Icon = PRESET_ICON_MAP[presetId] ?? Bot;
  const toneClass = AVATAR_TONE_CLASS_MAP[colorId] ?? "bg-accent-soft text-accent";
  return (
    <span
      aria-hidden="true"
      className={`inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-full ${toneClass}`}
    >
      <Icon className="h-3.5 w-3.5" />
    </span>
  );
};

export interface BotDangerConfirmState {
  kind: "stop_ticket" | "discard_effect" | "restart_sandbox" | "stop_sandbox" | "stop_router";
  title: string;
  description: string;
  confirmLabel: string;
  busyKey: string;
  onConfirm: () => Promise<void>;
}

/**
 * Bot 高危运行控制与破坏性操作两步确认弹窗（强停任务、丢弃队列项、停/重启沙箱、中止 Router）。
 * @author ding.shichen
 */
export const BotActionConfirmModal: React.FC<{
  confirm: BotDangerConfirmState | null;
  busy: boolean;
  onClose: () => void;
}> = ({ confirm, busy, onClose }) => (
  <AdminModal
    open={Boolean(confirm)}
    data-testid="bot-action-confirm-modal"
    maxWidthClass="max-w-md"
    title={confirm?.title ?? "确认操作"}
    onClose={() => {
      if (!busy) onClose();
    }}
  >
    {confirm && (
      <div className="space-y-4 text-xs">
        <p className="leading-relaxed text-fg-secondary">{confirm.description}</p>
        <div className="flex justify-end gap-2 border-t border-subtle pt-3">
          <Button
            variant="secondary"
            size="sm"
            disabled={busy}
            onClick={onClose}
            className="whitespace-nowrap font-normal"
          >
            取消
          </Button>
          <Button
            variant="dangerSolid"
            size="sm"
            disabled={busy}
            data-testid="bot-action-confirm-submit"
            onClick={() => {
              void confirm.onConfirm().finally(() => {
                onClose();
              });
            }}
            className="whitespace-nowrap"
          >
            {busy ? "执行中..." : confirm.confirmLabel}
          </Button>
        </div>
      </div>
    )}
  </AdminModal>
);

export interface InlineBotConfirmBarProps {
  bot: Pick<AdminBotSummary, "id" | "name" | "ownerDisplayName">;
  action: "disable" | "delete";
  busy: boolean;
  testId: string;
  onConfirm: () => void;
  onCancel: () => void;
}

export const InlineBotConfirmBar: React.FC<InlineBotConfirmBarProps> = ({
  bot,
  action,
  busy,
  testId,
  onConfirm,
  onCancel
}) => {
  const isDelete = action === "delete";
  const message = isDelete
    ? `删除 Bot「${bot.name}」（所属人：${bot.ownerDisplayName}）：将永久删除该 Bot 定义，不可恢复；与它的一对一对话会一并删除，并从所在群聊移出。`
    : `停用「${bot.name}」（所属人：${bot.ownerDisplayName}）后，成员不能再与它聊天，群聊也不再处理它的新消息，创建者不能自行解除停用。`;

  return (
    <div
      data-testid={testId}
      className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-subtle bg-sidebar px-3 py-2 text-xs"
    >
      <span className="text-fg-secondary">{message}</span>
      <div className="flex shrink-0 items-center gap-1.5">
        <Button
          variant="dangerSolid"
          size="xs"
          disabled={busy}
          aria-label={isDelete ? `确认删除 Bot ${bot.name}` : `确认停用 Bot ${bot.name}`}
          onClick={onConfirm}
          className="whitespace-nowrap"
        >
          {isDelete ? "删除 Bot" : "确认停用"}
        </Button>
        <Button
          variant="secondary"
          size="xs"
          disabled={busy}
          onClick={onCancel}
          className="whitespace-nowrap font-normal"
        >
          取消
        </Button>
      </div>
    </div>
  );
};

/**
 * 单个任务工单的完整排障详情卡片（含触发原文、任务目标、执行轮次汇报、投递错误、关联队列与发件箱）。
 * @author ding.shichen
 */
export const BotTicketDetailPanel: React.FC<{
  detail: AdminBotTicketDetail | null;
  loading: boolean;
  canWrite: boolean;
  busy: boolean;
  onClose: () => void;
  onStop?: (ticket: AdminBotTicketDetail) => void;
  onRetry?: (ticket: AdminBotTicketDetail) => void;
  onRetryEffect?: (effect: AdminBotEffectItem) => void;
  onDiscardEffect?: (effect: AdminBotEffectItem) => void;
}> = ({
  detail,
  loading,
  canWrite,
  busy,
  onClose,
  onStop,
  onRetry,
  onRetryEffect,
  onDiscardEffect
}) => {
  const isOpen = loading || Boolean(detail);
  if (!isOpen) return null;

  const isEnded = Boolean(detail?.ended);
  return (
    <AdminModal
      open={isOpen}
      data-testid="admin-bot-ticket-detail-panel"
      maxWidthClass="max-w-3xl"
      title={detail ? `任务排障详情 · ${detail.title}` : "任务排障详情"}
      subtitle={detail ? `${detail.botName} · ${detail.shortName}` : undefined}
      onClose={onClose}
    >
      {loading && !detail ? (
        <div className="py-8 text-center text-xs text-fg-muted">加载任务详情中...</div>
      ) : (
        detail && (
          <div className="space-y-4 text-xs">
            {canWrite && ((!isEnded && onStop) || (detail.canRetry && detail.botStatus === "active" && onRetry)) && (
              <div className="flex flex-wrap items-center justify-end gap-1.5 border-b border-subtle pb-3">
                {!isEnded && onStop && (
                  <Button
                    variant="secondary"
                    size="xs"
                    disabled={busy}
                    aria-label={`停止任务 ${detail.title}`}
                    onClick={() => onStop(detail)}
                    className="gap-1 whitespace-nowrap font-normal text-status-warn-fg"
                  >
                    <StopCircle className="h-3 w-3" />
                    <span>停止任务</span>
                  </Button>
                )}
                {detail.canRetry && detail.botStatus === "active" && onRetry && (
                  <Button
                    variant="secondary"
                    size="xs"
                    disabled={busy}
                    aria-label={`重试任务 ${detail.title}`}
                    onClick={() => onRetry(detail)}
                    className="gap-1 whitespace-nowrap font-normal text-accent"
                  >
                    <RotateCcw className="h-3 w-3" />
                    <span>重试任务</span>
                  </Button>
                )}
              </div>
            )}
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
              <div>
                <div className="text-[11px] text-fg-muted">任务状态</div>
                <div className="mt-1 flex flex-wrap items-center gap-1.5">
                  <StatusBadge
                    tone={getBotTicketStateTone(detail.state)}
                    label={formatBotTicketStateLabel(detail.state)}
                  />
                  <span className="font-code text-[11px] text-fg-muted">{detail.shortName}</span>
                </div>
              </div>
              <div>
                <div className="text-[11px] text-fg-muted">所属 Bot / 发起人</div>
                <div className="mt-1 font-medium text-fg">{detail.botName}</div>
                <div className="text-[11px] text-fg-muted">发起人：{detail.requestedBy || "未知"}</div>
              </div>
              <div>
                <div className="text-[11px] text-fg-muted">创建 / 更新时间</div>
                <div className="mt-1 text-fg-secondary">{formatDateTime(detail.createdAt)}</div>
                <div className="text-[11px] text-fg-muted">{formatDateTime(detail.updatedAt)}</div>
              </div>
              <div>
                <div className="text-[11px] text-fg-muted">任务标识 / 待投递输入</div>
                <div className="font-code mt-1 truncate text-[11px] text-fg-secondary" title={detail.ticketId}>
                  {detail.ticketId}
                </div>
                <div className="text-[11px] text-fg-muted">待投递输入：{detail.undeliveredCount} 条</div>
              </div>
            </div>

            {detail.deliveryError && (
              <div
                data-testid="ticket-delivery-error-box"
                className="rounded-xl border border-danger/30 bg-danger/10 px-3 py-2 text-danger"
              >
                <div className="font-medium">
                  投递异常（{formatDateTime(detail.deliveryError.at)}）
                </div>
                <div className="mt-1 whitespace-pre-wrap break-all font-code text-[11px]">
                  {detail.deliveryError.error}
                </div>
              </div>
            )}

            {detail.attention && (
              <div className="rounded-xl border border-warn/30 bg-warn/10 px-3 py-2">
                <div className="font-medium text-warn">待回答问题</div>
                <div className="mt-1 whitespace-pre-wrap text-fg">{detail.attention.question}</div>
              </div>
            )}

            {detail.ended && (
              <div className="rounded-xl border border-subtle bg-sidebar px-3 py-2 text-fg-secondary">
                <span className="font-medium text-fg">
                  已结束（{formatBotTicketStateLabel(detail.ended.outcome)}）
                </span>
                <span className="ml-2 text-[11px] text-fg-muted">
                  {formatDateTime(detail.ended.at)} · 来源：{detail.ended.by === "human" ? "人工" : "执行器"}
                </span>
                {detail.ended.reason && (
                  <div className="mt-1 text-fg-secondary">原因：{detail.ended.reason}</div>
                )}
              </div>
            )}

            <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
              <div>
                <div className="text-[11px] text-fg-muted">任务目标</div>
                <div
                  data-testid="ticket-detail-scope"
                  className="mt-1 whitespace-pre-wrap rounded-xl border border-subtle bg-sidebar px-3 py-2 leading-relaxed text-fg"
                >
                  {detail.scope || "—"}
                </div>
              </div>
              <div>
                <div className="text-[11px] text-fg-muted">触发原文</div>
                <div
                  data-testid="ticket-detail-origin-text"
                  className="mt-1 whitespace-pre-wrap rounded-xl border border-subtle bg-sidebar px-3 py-2 leading-relaxed text-fg"
                >
                  {detail.originText || "—"}
                </div>
              </div>
            </div>

            <div>
              <div className="mb-1.5 text-[11px] font-medium text-fg-muted">
                执行轮次与 Worker 汇报（{detail.assignments.length}）
              </div>
              {detail.assignments.length === 0 ? (
                <div className="text-fg-muted">暂无执行轮次记录</div>
              ) : (
                <div className="space-y-2">
                  {detail.assignments.map((a, idx) => (
                    <div
                      key={a.id}
                      className="rounded-xl border border-subtle bg-sidebar px-3 py-2"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex items-center gap-2">
                          <span className="font-code text-[11px] font-medium text-fg">
                            第 {idx + 1} 轮 · {a.id}
                          </span>
                          <StatusBadge
                            tone={
                              a.state === "running"
                                ? "accent"
                                : a.report?.state === "failed" || a.report?.state === "blocked"
                                  ? "danger"
                                  : a.report?.state === "ready"
                                    ? "success"
                                    : "neutral"
                            }
                            label={formatBotAssignmentStateLabel(a.state)}
                          />
                          {a.report && (
                            <StatusBadge
                              tone={
                                a.report.state === "failed" || a.report.state === "blocked"
                                  ? "danger"
                                  : a.report.state === "ready"
                                    ? "success"
                                    : a.report.state === "waiting"
                                      ? "warn"
                                      : "neutral"
                              }
                              label={`汇报：${formatBotReportStateLabel(a.report.state)}`}
                            />
                          )}
                        </div>
                        <div className="text-[11px] text-fg-muted">
                          创建 {formatDateTime(a.createdAt)}
                          {a.startedAt ? ` · 开始 ${formatDateTime(a.startedAt)}` : ""}
                          {a.endedAt ? ` · 结束 ${formatDateTime(a.endedAt)}` : ""}
                        </div>
                      </div>
                      {a.endedReason && (
                        <div className="mt-1 text-[11px] text-fg-secondary">
                          结束原因：{a.endedReason}
                        </div>
                      )}
                      {a.report?.summary && (
                        <div className="mt-1.5 whitespace-pre-wrap rounded-lg bg-elevated px-2.5 py-1.5 text-fg">
                          {a.report.summary}
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </div>

            {detail.relatedEffects.length > 0 && (
              <div>
                <div className="mb-1.5 text-[11px] font-medium text-fg-muted">
                  关联副作用队列（{detail.relatedEffects.length}）
                </div>
                <div className="space-y-1.5">
                  {detail.relatedEffects.map((eff) => (
                    <div
                      key={`${eff.kind}:${eff.key}`}
                      className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-subtle bg-sidebar px-3 py-2"
                    >
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <StatusBadge
                            tone={eff.exhausted ? "danger" : eff.lastError ? "warn" : "neutral"}
                            label={formatBotEffectKindLabel(eff.kind)}
                          />
                          <span className="font-code text-[11px] text-fg-secondary">{eff.key}</span>
                          <span className="font-code text-[11px] text-fg-muted">
                            尝试 {eff.attempts}/{eff.maxAttempts}
                          </span>
                          {eff.exhausted && <StatusBadge tone="danger" label="已耗尽" />}
                        </div>
                        {eff.lastError && (
                          <div className="mt-1 break-all font-code text-[11px] text-danger">
                            {eff.lastError}
                          </div>
                        )}
                      </div>
                      {canWrite && onRetryEffect && onDiscardEffect && (
                        <div className="flex shrink-0 items-center gap-1.5 whitespace-nowrap">
                          <Button
                            variant="secondary"
                            size="xs"
                            disabled={busy}
                            onClick={() => onRetryEffect(eff)}
                            className="whitespace-nowrap font-normal"
                          >
                            重试
                          </Button>
                          <Button
                            variant="danger"
                            size="xs"
                            disabled={busy}
                            onClick={() => onDiscardEffect(eff)}
                            className="whitespace-nowrap border border-danger/30 font-normal"
                          >
                            丢弃
                          </Button>
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              </div>
            )}

            {detail.relatedOutbox.length > 0 && (
              <div>
                <div className="mb-1.5 text-[11px] font-medium text-fg-muted">
                  关联发件箱消息（{detail.relatedOutbox.length}）
                </div>
                <div className="space-y-1.5">
                  {detail.relatedOutbox.map((item) => (
                    <div
                      key={item.id}
                      className="rounded-xl border border-subtle bg-sidebar px-3 py-2"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex items-center gap-1.5">
                          <StatusBadge
                            tone={
                              item.status === "sent"
                                ? "success"
                                : item.status === "dropped"
                                  ? "danger"
                                  : "warn"
                            }
                            label={formatBotOutboxStatusLabel(item.status)}
                          />
                          <span className="text-[11px] text-fg-muted">
                            {formatBotOutboxKindLabel(item.kind)}
                          </span>
                        </div>
                        <span className="text-[11px] text-fg-muted">
                          {formatDateTime(item.createdAt)}
                        </span>
                      </div>
                      <div className="mt-1 whitespace-pre-wrap text-fg">{item.text}</div>
                      {item.droppedReason && (
                        <div className="mt-1 font-code text-[11px] text-danger">
                          丢弃原因：{item.droppedReason}
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
        )
      )}
    </AdminModal>
  );
};

export type BotDetailTabId = "activity" | "deliverables" | "profile" | "ops";

function isCompletedState(state: string): boolean {
  return state === "completed" || state === "merged";
}

/**
 * 单个 Bot 拟人化员工主页与详情视图：
 * - 顶部：放大版卡通员工实时工位横幅 + 职责简介 + 业绩指标卡；
 * - 4 个主题 Tab：工作动态与完成事项（默认）/ 产物库 / 档案与配置 / 运行与排障。
 * @author ding.shichen
 */
export const BotDetailView: React.FC<{
  client: AdminControlCenterClient;
  botId: string;
  initialBotName?: string;
  initialTab?: BotDetailTabId;
  initialTicketId?: string | null;
  canWrite: boolean;
  onBack: () => void;
  onBotMutated: () => void;
  onBotDeleted: () => void;
}> = ({
  client,
  botId,
  initialBotName,
  initialTab = "activity",
  initialTicketId = null,
  canWrite,
  onBack,
  onBotMutated,
  onBotDeleted
}) => {
  const [detail, setDetail] = useState<AdminBotRuntimeDetail | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [activeTab, setActiveTab] = useState<BotDetailTabId>(initialTab);
  const [activityFilter, setActivityFilter] = useState<ActivityFilterGroup>("all");
  const [pendingDeliverablePreviewId, setPendingDeliverablePreviewId] = useState<string | null>(null);
  const [autoRefresh, setAutoRefresh] = useState(true);
  const [traceOnlyErrors, setTraceOnlyErrors] = useState(false);
  const [effectsPage, setEffectsPage] = useState(1);
  const [llmLogsPage, setLlmLogsPage] = useState(1);

  const [selectedTicketDetail, setSelectedTicketDetail] = useState<AdminBotTicketDetail | null>(null);
  const [ticketDetailLoading, setTicketDetailLoading] = useState(false);
  const [pendingConfirm, setPendingConfirm] = useState<"disable" | "delete" | null>(null);
  const [dangerConfirm, setDangerConfirm] = useState<BotDangerConfirmState | null>(null);
  const [orgModels, setOrgModels] = useState<ControlModelSummary[]>([]);
  const [copiedSpaceId, setCopiedSpaceId] = useState(false);

  const reqSeqRef = useRef(0);
  const ticketReqSeqRef = useRef(0);
  const busy = useBusyGuard();
  const toast = useAdminToast();

  const loadDetail = async (silent = false, isRefresh = false) => {
    const seq = ++reqSeqRef.current;
    if (!silent) {
      setLoading(true);
      setError(null);
    }
    try {
      const res = isRefresh
        ? await client.getBotRuntimeDetail(botId, { refresh: true })
        : await client.getBotRuntimeDetail(botId);
      if (seq !== reqSeqRef.current) return;
      setDetail(res);
      setError(null);
    } catch (err) {
      if (seq !== reqSeqRef.current) return;
      if (!silent) {
        setError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (seq === reqSeqRef.current && !silent) {
        setLoading(false);
      }
    }
  };

  const openTicketDetail = async (ticketId: string) => {
    const seq = ++ticketReqSeqRef.current;
    setTicketDetailLoading(true);
    try {
      const res = await client.getBotTicketDetail(botId, ticketId);
      if (seq !== ticketReqSeqRef.current) return;
      setSelectedTicketDetail(res);
    } catch (err) {
      if (seq !== ticketReqSeqRef.current) return;
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      if (seq === ticketReqSeqRef.current) {
        setTicketDetailLoading(false);
      }
    }
  };

  useEffect(() => {
    setSelectedTicketDetail(null);
    setPendingConfirm(null);
    setDangerConfirm(null);
    setPendingDeliverablePreviewId(null);
    setActivityFilter("all");
    setEffectsPage(1);
    setLlmLogsPage(1);
    setActiveTab(initialTab);
    void loadDetail(false, false);
    if (typeof client.listModels === "function") {
      void client
        .listModels()
        .then((list) => setOrgModels(Array.isArray(list) ? list : []))
        .catch(() => {});
    }
    if (initialTicketId) {
      setActiveTab("activity");
      void openTicketDetail(initialTicketId);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [botId, initialTicketId]);

  useEffect(() => {
    if (!autoRefresh) return;
    const timer = window.setInterval(() => {
      if (pendingConfirm || dangerConfirm || busy.isKeyBusyLive(botId) || busy.hasAnyBusyLive()) return;
      void loadDetail(true, true);
    }, AUTO_REFRESH_INTERVAL_MS);
    return () => window.clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autoRefresh, botId, pendingConfirm, dangerConfirm]);

  useEffect(() => {
    if (!pendingConfirm) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        setPendingConfirm(null);
      }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [pendingConfirm]);

  const handleStopTicket = async (ticket: Pick<AdminBotTicketItem, "ticketId" | "title">) => {
    if (!canWrite) return;
    await busy.run(`ticket:${ticket.ticketId}`, async () => {
      try {
        await client.stopBotTicket(botId, ticket.ticketId);
        toast.success(`已停止任务「${ticket.title}」`);
        await loadDetail(true, true);
        if (selectedTicketDetail?.ticketId === ticket.ticketId) {
          await openTicketDetail(ticket.ticketId);
        }
        onBotMutated();
      } catch (err) {
        toast.error(err instanceof Error ? err.message : String(err));
      }
    });
  };

  const handleRetryTicket = async (ticket: Pick<AdminBotTicketItem, "ticketId" | "title">) => {
    if (!canWrite) return;
    await busy.run(`ticket:${ticket.ticketId}`, async () => {
      try {
        await client.retryBotTicket(botId, ticket.ticketId);
        toast.success(`已重新调度任务「${ticket.title}」`);
        await loadDetail(true, true);
        if (selectedTicketDetail?.ticketId === ticket.ticketId) {
          await openTicketDetail(ticket.ticketId);
        }
        onBotMutated();
      } catch (err) {
        toast.error(err instanceof Error ? err.message : String(err));
      }
    });
  };

  const handleRetryEffect = async (eff: AdminBotEffectItem) => {
    if (!canWrite) return;
    await busy.run(`effect:${eff.kind}:${eff.key}`, async () => {
      try {
        await client.retryBotEffect(botId, eff.kind, eff.key);
        toast.success(`已重置并重试队列项（${formatBotEffectKindLabel(eff.kind)}）`);
        await loadDetail(true, true);
        if (selectedTicketDetail) {
          await openTicketDetail(selectedTicketDetail.ticketId);
        }
        onBotMutated();
      } catch (err) {
        toast.error(err instanceof Error ? err.message : String(err));
      }
    });
  };

  const handleDiscardEffect = async (eff: AdminBotEffectItem) => {
    if (!canWrite) return;
    await busy.run(`effect:${eff.kind}:${eff.key}`, async () => {
      try {
        await client.discardBotEffect(botId, eff.kind, eff.key);
        toast.success(`已丢弃队列项（${formatBotEffectKindLabel(eff.kind)}）`);
        await loadDetail(true, true);
        if (selectedTicketDetail) {
          await openTicketDetail(selectedTicketDetail.ticketId);
        }
        onBotMutated();
      } catch (err) {
        toast.error(err instanceof Error ? err.message : String(err));
      }
    });
  };

  const handleStopSandbox = async () => {
    if (!canWrite) return;
    await busy.run("sandbox:stop", async () => {
      try {
        await client.stopBotSandbox(botId);
        toast.success("已停止 Bot 沙箱实例");
        await loadDetail(true, true);
        onBotMutated();
      } catch (err) {
        toast.error(err instanceof Error ? err.message : String(err));
      }
    });
  };

  const handleRestartSandbox = async () => {
    if (!canWrite) return;
    await busy.run("sandbox:restart", async () => {
      try {
        await client.restartBotSandbox(botId);
        toast.success("已重启 Bot 沙箱实例");
        await loadDetail(true, true);
        onBotMutated();
      } catch (err) {
        toast.error(err instanceof Error ? err.message : String(err));
      }
    });
  };

  const handleStopRouter = async () => {
    if (!canWrite) return;
    await busy.run("router:stop", async () => {
      try {
        const res = await client.stopBotRouter(botId);
        toast.success(res.stopped ? "已中止正在运行的 Router 会话" : "当前无运行中的 Router 会话");
        await loadDetail(true, true);
        onBotMutated();
      } catch (err) {
        toast.error(err instanceof Error ? err.message : String(err));
      }
    });
  };

  const requestStopTicketConfirm = (ticket: Pick<AdminBotTicketItem, "ticketId" | "title">) => {
    if (!canWrite) return;
    setDangerConfirm({
      kind: "stop_ticket",
      title: "确认停止任务",
      description: `确定要强制停止任务「${ticket.title}」吗？停止后当前执行轮次将立即中断。`,
      confirmLabel: "确认停止",
      busyKey: `ticket:${ticket.ticketId}`,
      onConfirm: () => handleStopTicket(ticket)
    });
  };

  const requestDiscardEffectConfirm = (eff: AdminBotEffectItem) => {
    if (!canWrite) return;
    setDangerConfirm({
      kind: "discard_effect",
      title: "确认丢弃队列项",
      description: `确定要永久丢弃队列项「${formatBotEffectKindLabel(eff.kind)} · ${eff.key}」吗？丢弃后不可恢复，相关投递或调度将不再重试。`,
      confirmLabel: "确认丢弃",
      busyKey: `effect:${eff.kind}:${eff.key}`,
      onConfirm: () => handleDiscardEffect(eff)
    });
  };

  const requestRestartSandboxConfirm = () => {
    if (!canWrite || !detail) return;
    setDangerConfirm({
      kind: "restart_sandbox",
      title: "确认重启沙箱",
      description: `确定要重启「${detail.profile.name}」的沙箱实例吗？重启期间运行中的会话与任务将被中断。`,
      confirmLabel: "确认重启",
      busyKey: "sandbox:restart",
      onConfirm: handleRestartSandbox
    });
  };

  const requestStopSandboxConfirm = () => {
    if (!canWrite || !detail) return;
    setDangerConfirm({
      kind: "stop_sandbox",
      title: "确认停止沙箱",
      description: `确定要停止「${detail.profile.name}」的沙箱实例吗？停止后当前在线会话与后台任务将立即终止。`,
      confirmLabel: "确认停止",
      busyKey: "sandbox:stop",
      onConfirm: handleStopSandbox
    });
  };

  const requestStopRouterConfirm = () => {
    if (!canWrite || !detail) return;
    setDangerConfirm({
      kind: "stop_router",
      title: "确认中止 Router",
      description: `确定要中止「${detail.profile.name}」正在运行的 Router 会话吗？当前正在进行的调度思考将被中断。`,
      confirmLabel: "确认中止",
      busyKey: "router:stop",
      onConfirm: handleStopRouter
    });
  };

  const handleDisable = async () => {
    if (!canWrite || !detail) return;
    await busy.run(botId, async () => {
      try {
        await client.disableBot(botId);
        setPendingConfirm(null);
        toast.success(`已停用 Bot「${detail.profile.name}」`);
        await loadDetail(true, true);
        onBotMutated();
      } catch (err) {
        toast.error(err instanceof Error ? err.message : String(err));
      }
    });
  };

  const handleEnable = async () => {
    if (!canWrite || !detail) return;
    await busy.run(botId, async () => {
      try {
        await client.enableBot(botId);
        toast.success(`已重新启用 Bot「${detail.profile.name}」`);
        await loadDetail(true, true);
        onBotMutated();
      } catch (err) {
        toast.error(err instanceof Error ? err.message : String(err));
      }
    });
  };

  const handleDelete = async () => {
    if (!canWrite || !detail) return;
    await busy.run(botId, async () => {
      try {
        await client.deleteBot(botId);
        setPendingConfirm(null);
        toast.success(`已删除 Bot「${detail.profile.name}」`);
        onBotDeleted();
      } catch (err) {
        toast.error(err instanceof Error ? err.message : String(err));
      }
    });
  };

  const botName = detail?.profile.name ?? initialBotName ?? "Bot 详情";
  const deliverables: AdminBotDeliverableItem[] = detail?.deliverables ?? [];
  const finalDeliverableCount = deliverables.filter((d) => d.deliveryRole === "final").length;
  const completedCount =
    detail?.runtime.completedTicketCount ??
    (detail?.tickets ?? []).filter((t) => isCompletedState(t.state)).length;
  const activeTaskCount =
    (detail?.runtime.workingTicketCount ?? 0) + (detail?.runtime.queuedTicketCount ?? 0);
  const droppedOutboxCount = detail?.runtime.droppedOutboxCount ?? 0;
  const alertCount =
    (detail?.runtime.errorTicketCount ?? 0) +
    (detail?.runtime.failedEffectCount ?? 0) +
    droppedOutboxCount;

  const filteredTraces = (detail?.sandboxDiagnostics.recentEvents ?? []).filter((ev) =>
    traceOnlyErrors ? ev.level === "error" || ev.level === "warn" : true
  );

  const effectsList = detail?.effects ?? [];
  const effectsTotalPages = Math.max(1, Math.ceil(effectsList.length / EFFECTS_PAGE_SIZE));
  const safeEffectsPage = Math.min(effectsPage, effectsTotalPages);
  const pagedEffects = effectsList.slice(
    (safeEffectsPage - 1) * EFFECTS_PAGE_SIZE,
    safeEffectsPage * EFFECTS_PAGE_SIZE
  );

  const llmLogsList = detail?.llmLogs ?? [];
  const llmLogsTotalPages = Math.max(1, Math.ceil(llmLogsList.length / LLM_LOGS_PAGE_SIZE));
  const safeLlmLogsPage = Math.min(llmLogsPage, llmLogsTotalPages);
  const pagedLlmLogs = llmLogsList.slice(
    (safeLlmLogsPage - 1) * LLM_LOGS_PAGE_SIZE,
    safeLlmLogsPage * LLM_LOGS_PAGE_SIZE
  );

  const tabs: Array<{ id: BotDetailTabId; label: string; count?: number }> = [
    { id: "activity", label: "工作动态与完成事项", count: detail?.tickets.length },
    { id: "deliverables", label: "产物库", count: finalDeliverableCount },
    { id: "profile", label: "档案与配置" },
    {
      id: "ops",
      label: "运行与排障",
      count: detail
        ? detail.effects.length + detail.outbox.filter((o) => o.status !== "sent").length
        : undefined
    }
  ];

  const handleOpenDeliverableFromTimeline = (item: AdminBotDeliverableItem) => {
    setPendingDeliverablePreviewId(item.id);
    setActiveTab("deliverables");
  };

  const heroMoodMeta = detail
    ? resolveBotMoodMeta({
        status: detail.profile.status,
        healthIssue: detail.profile.healthIssue,
        runtime: detail.runtime
      })
    : null;

  return (
    <div className="space-y-4" data-testid="admin-bot-detail-view">
      {/* 顶部面包屑与控制栏 */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <Button
            variant="ghost"
            size="sm"
            aria-label="返回 Bot 列表"
            onClick={onBack}
            className="gap-1 bg-elevated px-2.5 font-normal text-fg"
          >
            <ArrowLeft className="h-3.5 w-3.5" />
            <span>返回</span>
          </Button>
          <span className="text-xs text-fg-muted">/</span>
          {detail && <BotBadgeIcon avatar={detail.profile.avatar} />}
          <h1 className="font-editorial truncate text-xl font-semibold">{botName}</h1>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <label className="flex items-center gap-1.5 rounded-lg border border-subtle bg-elevated px-2.5 py-1 text-xs text-fg-secondary">
            <Switch
              checked={autoRefresh}
              onCheckedChange={setAutoRefresh}
              aria-label="开启详情页自动刷新"
            />
            <span>自动刷新</span>
          </label>
          <Button
            variant="secondary"
            size="md"
            disabled={loading}
            onClick={() => void loadDetail(false, true)}
            className="px-3 py-1.5 font-normal"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
            <span>刷新</span>
          </Button>
        </div>
      </div>

      {error && (
        <div role="alert" className="rounded-xl bg-danger/10 px-3 py-2 text-xs text-danger">
          {error}
        </div>
      )}

      {loading && !detail ? (
        <PanelCard>
          <div className="py-8 text-center text-xs text-fg-muted">加载 Bot 员工档案与工作记录中...</div>
        </PanelCard>
      ) : (
        detail && (
          <>
            {canWrite && pendingConfirm && (
              <InlineBotConfirmBar
                bot={detail.profile}
                action={pendingConfirm}
                busy={busy.isBusy(botId)}
                testId={`bot-detail-${pendingConfirm}-confirm-${botId}`}
                onConfirm={() => {
                  if (pendingConfirm === "delete") void handleDelete();
                  else void handleDisable();
                }}
                onCancel={() => setPendingConfirm(null)}
              />
            )}

            {/* 拟人化员工主页头部横幅 */}
            <div
              data-testid="bot-detail-hero"
              className="grid grid-cols-1 gap-4 rounded-2xl border border-subtle bg-elevated p-4 lg:grid-cols-12"
            >
              <div className="lg:col-span-5">
                <BotEmployeeDesk
                  botId={detail.profile.id}
                  botName={detail.profile.name}
                  avatar={detail.profile.avatar}
                  status={detail.profile.status}
                  healthIssue={detail.profile.healthIssue}
                  runtime={detail.runtime}
                  variant="hero"
                />
              </div>

              <div className="flex flex-col justify-between gap-4 lg:col-span-7">
                <div className="space-y-2">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-2">
                      {heroMoodMeta && (
                        <StatusBadge tone={heroMoodMeta.badgeTone} label={heroMoodMeta.label} />
                      )}
                      <span className="text-xs text-fg-secondary">
                        所属人：<span className="font-medium text-fg">{detail.profile.ownerDisplayName}</span>
                      </span>
                      <span className="text-xs text-fg-muted">
                        · 沙箱 {formatSandboxStatusLabel(detail.runtime.sandboxStatus)}
                      </span>
                    </div>
                    {detail.runtime.lastActivityAt && (
                      <span className="text-[11px] text-fg-muted">
                        最近活跃：{formatDateTime(detail.runtime.lastActivityAt)}
                      </span>
                    )}
                  </div>

                  {detail.profile.instructions?.trim() && (
                    <p className="line-clamp-2 text-xs leading-relaxed text-fg-secondary">
                      {detail.profile.instructions.trim()}
                    </p>
                  )}
                </div>

                {/* 4 项业绩与运行指标栏（无边框分段布局，动静清晰区分） */}
                <div className="grid grid-cols-2 divide-y divide-subtle overflow-hidden rounded-xl bg-sidebar sm:grid-cols-4 sm:divide-x sm:divide-y-0">
                  <button
                    type="button"
                    onClick={() => {
                      setActivityFilter("completed");
                      setActiveTab("activity");
                    }}
                    className="group flex h-full cursor-pointer flex-col px-3.5 py-2.5 text-left transition hover:bg-hover"
                  >
                    <div className="flex items-center justify-between gap-1 text-[11px] text-fg-muted">
                      <span>累计完成</span>
                      <ArrowUpRight className="h-3.5 w-3.5 shrink-0 text-fg-muted transition group-hover:text-fg" />
                    </div>
                    <div className="font-code mt-1 text-xl font-semibold text-status-success-fg">
                      {completedCount}
                    </div>
                  </button>

                  <button
                    type="button"
                    onClick={() => setActiveTab("deliverables")}
                    className="group flex h-full cursor-pointer flex-col px-3.5 py-2.5 text-left transition hover:bg-hover"
                  >
                    <div className="flex items-center justify-between gap-1 text-[11px] text-fg-muted">
                      <span>交付产物</span>
                      <ArrowUpRight className="h-3.5 w-3.5 shrink-0 text-fg-muted transition group-hover:text-fg" />
                    </div>
                    <div className="font-code mt-1 text-xl font-semibold text-fg">
                      {finalDeliverableCount}
                    </div>
                    {deliverables.length > finalDeliverableCount && (
                      <div className="mt-0.5 text-[10px] text-fg-muted">
                        含过程文件共 {deliverables.length}
                      </div>
                    )}
                  </button>

                  {detail.runtime.attentionTicketCount > 0 ? (
                    <div className="flex h-full flex-col justify-between text-left">
                      <button
                        type="button"
                        data-testid="bot-detail-active-metric"
                        onClick={() => {
                          setActivityFilter(activeTaskCount > 0 ? "active" : "attention_error");
                          setActiveTab("activity");
                        }}
                        className="group flex flex-1 cursor-pointer flex-col px-3.5 pt-2.5 pb-1 text-left transition hover:bg-hover"
                      >
                        <div className="flex items-center justify-between gap-1 text-[11px] text-fg-muted">
                          <span>进行中任务</span>
                          <ArrowUpRight className="h-3.5 w-3.5 shrink-0 text-fg-muted transition group-hover:text-fg" />
                        </div>
                        <div
                          className={`font-code mt-1 text-xl font-semibold ${
                            activeTaskCount > 0 ? "text-status-accent-fg" : "text-fg"
                          }`}
                        >
                          {activeTaskCount}
                        </div>
                      </button>
                      <button
                        type="button"
                        data-testid="bot-detail-attention-metric"
                        onClick={() => {
                          setActivityFilter("attention_error");
                          setActiveTab("activity");
                        }}
                        className="cursor-pointer px-3.5 pt-0.5 pb-2.5 text-left text-[10px] font-medium text-status-warn-fg transition hover:bg-hover hover:underline"
                      >
                        待你确认 {detail.runtime.attentionTicketCount}
                      </button>
                    </div>
                  ) : (
                    <button
                      type="button"
                      data-testid="bot-detail-active-metric"
                      onClick={() => {
                        setActivityFilter("active");
                        setActiveTab("activity");
                      }}
                      className="group flex h-full cursor-pointer flex-col px-3.5 py-2.5 text-left transition hover:bg-hover"
                    >
                      <div className="flex items-center justify-between gap-1 text-[11px] text-fg-muted">
                        <span>进行中任务</span>
                        <ArrowUpRight className="h-3.5 w-3.5 shrink-0 text-fg-muted transition group-hover:text-fg" />
                      </div>
                      <div
                        className={`font-code mt-1 text-xl font-semibold ${
                          activeTaskCount > 0 ? "text-status-accent-fg" : "text-fg"
                        }`}
                      >
                        {activeTaskCount}
                      </div>
                    </button>
                  )}

                  {alertCount > 0 ? (
                    <button
                      type="button"
                      data-testid="bot-detail-alert-metric"
                      onClick={() => setActiveTab("ops")}
                      className="group flex h-full cursor-pointer flex-col px-3.5 py-2.5 text-left transition hover:bg-hover"
                    >
                      <div className="flex items-center justify-between gap-1 text-[11px] text-fg-muted">
                        <span>异常告警</span>
                        <ArrowUpRight className="h-3.5 w-3.5 shrink-0 text-danger transition group-hover:text-danger" />
                      </div>
                      <div className="font-code mt-1 text-xl font-semibold text-danger">
                        {alertCount}
                      </div>
                      <div className="mt-0.5 text-[10px] text-fg-muted">
                        异常任务 {detail.runtime.errorTicketCount} · 队列 {detail.runtime.failedEffectCount}
                        {droppedOutboxCount > 0 ? ` · 投递丢弃 ${droppedOutboxCount}` : ""}
                      </div>
                    </button>
                  ) : (
                    <div
                      data-testid="bot-detail-alert-metric"
                      className="flex h-full flex-col px-3.5 py-2.5 text-left"
                    >
                      <div className="text-[11px] text-fg-muted">异常告警</div>
                      <div className="font-code mt-1 text-xl font-semibold text-fg">0</div>
                    </div>
                  )}
                </div>
              </div>
            </div>

            {detail.runtime.lastError && (
              <div
                data-testid="bot-detail-last-error-banner"
                className="flex items-start gap-2 rounded-xl border border-danger/30 bg-danger/10 px-3 py-2 text-xs text-danger"
              >
                <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                <div className="min-w-0 flex-1">
                  <div className="font-medium">
                    最近故障摘要
                    {detail.runtime.lastErrorAt && (
                      <span className="ml-2 font-normal text-[11px]">
                        {formatDateTime(detail.runtime.lastErrorAt)}
                      </span>
                    )}
                  </div>
                  <div className="mt-0.5 break-all font-code text-[11px]">
                    {detail.runtime.lastError}
                  </div>
                </div>
              </div>
            )}

            {/* 4 个主题 Tab */}
            <div
              role="tablist"
              aria-label="Bot 详情分区"
              className="flex flex-wrap items-center gap-1.5 border-b border-subtle pb-2"
            >
              {tabs.map((tab) => {
                const active = activeTab === tab.id;
                return (
                  <button
                    key={tab.id}
                    type="button"
                    role="tab"
                    aria-selected={active}
                    data-testid={`bot-detail-tab-${tab.id}`}
                    onClick={() => setActiveTab(tab.id)}
                    className={`cursor-pointer rounded-lg px-3 py-1.5 text-xs font-medium transition-colors ${
                      active
                        ? "bg-accent-soft text-accent"
                        : "text-fg-secondary hover:bg-hover hover:text-fg"
                    }`}
                  >
                    <span>{tab.label}</span>
                    {tab.count !== undefined && tab.count > 0 && (
                      <span className="font-code ml-1.5 text-[11px] opacity-80">{tab.count}</span>
                    )}
                  </button>
                );
              })}
            </div>

            {/* Tab 1: 工作动态与完成事项（默认首屏） */}
            {activeTab === "activity" && (
              <BotActivityTimelinePanel
                botStatus={detail.profile.status}
                tickets={detail.tickets}
                deliverables={deliverables}
                routines={detail.routines}
                outbox={detail.outbox}
                canWrite={canWrite}
                isBusy={(key) => busy.isBusy(key)}
                filter={activityFilter}
                onFilterChange={setActivityFilter}
                onInspectTicket={(ticketId) => void openTicketDetail(ticketId)}
                onStopTicket={(t) => requestStopTicketConfirm(t)}
                onRetryTicket={(t) => void handleRetryTicket(t)}
                onOpenDeliverable={handleOpenDeliverableFromTimeline}
              />
            )}

            {/* Tab 2: 产物库 */}
            {activeTab === "deliverables" && (
              <BotDeliverablesPanel
                client={client}
                botId={botId}
                deliverables={deliverables}
                sandboxStatus={detail.runtime.sandboxStatus}
                initialPreviewItemId={pendingDeliverablePreviewId}
                onInitialPreviewConsumed={() => setPendingDeliverablePreviewId(null)}
                onInspectTicket={(ticketId) => void openTicketDetail(ticketId)}
              />
            )}

            {/* Tab 3: 档案与配置 */}
            {activeTab === "profile" && (() => {
              const resolveModelLabel = (rawId: string | null | undefined): { display: string; raw: string } => {
                if (!rawId) return { display: "默认", raw: "默认" };
                const matched = orgModels.find(
                  (m) => m.id === rawId || m.modelKey === rawId
                );
                if (matched) {
                  return { display: matched.label, raw: matched.modelKey };
                }
                const shortName = rawId.includes("/") ? rawId.split("/").pop() || rawId : rawId;
                return { display: shortName, raw: rawId };
              };
              const routerModel = resolveModelLabel(detail.runtimeConfig.routerModelId);
              const workerModel = resolveModelLabel(detail.runtimeConfig.workerModelId);

              const handleCopySpaceId = async () => {
                let copied = false;
                if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
                  try {
                    await navigator.clipboard.writeText(detail.runtimeSpaceId);
                    copied = true;
                  } catch {
                    // 降级尝试 execCommand
                  }
                }
                if (!copied && typeof document !== "undefined" && typeof document.execCommand === "function") {
                  const textarea = document.createElement("textarea");
                  textarea.value = detail.runtimeSpaceId;
                  textarea.setAttribute("readonly", "");
                  textarea.style.position = "fixed";
                  textarea.style.top = "-9999px";
                  textarea.style.left = "-9999px";
                  textarea.style.opacity = "0";
                  document.body.appendChild(textarea);
                  try {
                    textarea.focus();
                    textarea.select();
                    copied = document.execCommand("copy");
                  } catch {
                    copied = false;
                  } finally {
                    textarea.remove();
                  }
                }
                if (!copied) {
                  toast.error("复制失败，请手动选中复制");
                  return;
                }
                setCopiedSpaceId(true);
                toast.success("已复制运行空间 ID");
                window.setTimeout(() => setCopiedSpaceId(false), 1800);
              };

              return (
              <div className="space-y-4" data-testid="admin-bot-profile-panel">
                <PanelCard
                  title="基础资料与运行配置"
                  actions={
                    canWrite ? (
                      <div className="flex items-center gap-1.5 whitespace-nowrap">
                        {detail.profile.status === "active" && (
                          <Button
                            variant="secondary"
                            size="xs"
                            disabled={busy.isBusy("sandbox:restart")}
                            aria-label={`重启沙箱 ${detail.profile.name}`}
                            onClick={requestRestartSandboxConfirm}
                            className="gap-1 whitespace-nowrap font-normal"
                          >
                            <RotateCcw className="h-3 w-3" />
                            <span>重启沙箱</span>
                          </Button>
                        )}
                        <DropdownButton
                          variant="secondary"
                          size="xs"
                          hideChevron
                          placement="bottom-end"
                          data-testid="bot-detail-more-actions"
                          menuTestId="bot-detail-more-actions-menu"
                          aria-label={`更多操作 ${detail.profile.name}`}
                          menuAriaLabel={`Bot ${detail.profile.name} 更多操作`}
                          triggerClassName="gap-1 whitespace-nowrap font-normal"
                          icon={<MoreHorizontal className="h-3.5 w-3.5" />}
                          label="更多操作"
                          groups={[
                            {
                              id: "runtime-ops",
                              label: "运行控制",
                              items: [
                                {
                                  id: "stop-router",
                                  label: "中止 Router",
                                  ariaLabel: `中止 Router ${detail.profile.name}`,
                                  icon: <Square className="h-3.5 w-3.5" />,
                                  disabled: busy.isBusy("router:stop"),
                                  onSelect: requestStopRouterConfirm
                                },
                                {
                                  id: "stop-sandbox",
                                  label: "停止沙箱",
                                  ariaLabel: `停止沙箱 ${detail.profile.name}`,
                                  icon: <StopCircle className="h-3.5 w-3.5" />,
                                  disabled: busy.isBusy("sandbox:stop"),
                                  onSelect: requestStopSandboxConfirm
                                }
                              ]
                            },
                            {
                              id: "lifecycle-ops",
                              label: "状态与危险操作",
                              items: [
                                detail.profile.status === "active"
                                  ? {
                                      id: "disable-bot",
                                      label: "停用 Bot",
                                      ariaLabel: `在资料页停用 Bot ${detail.profile.name}`,
                                      icon: <PowerOff className="h-3.5 w-3.5" />,
                                      tone: "danger" as const,
                                      disabled: busy.isBusy(botId),
                                      onSelect: () => setPendingConfirm("disable")
                                    }
                                  : {
                                      id: "enable-bot",
                                      label: "启用 Bot",
                                      ariaLabel: `在资料页启用 Bot ${detail.profile.name}`,
                                      icon: <Power className="h-3.5 w-3.5" />,
                                      disabled: busy.isBusy(botId),
                                      onSelect: () => void handleEnable()
                                    },
                                {
                                  id: "delete-bot",
                                  label: "删除 Bot",
                                  ariaLabel: `在资料页删除 Bot ${detail.profile.name}`,
                                  icon: <Trash2 className="h-3.5 w-3.5" />,
                                  tone: "danger" as const,
                                  disabled: busy.isBusy(botId),
                                  onSelect: () => setPendingConfirm("delete")
                                }
                              ]
                            }
                          ]}
                        />
                      </div>
                    ) : undefined
                  }
                >
                  <div className="grid grid-cols-1 gap-3 text-xs sm:grid-cols-2 lg:grid-cols-3">
                    <div>
                      <div className="text-[11px] text-fg-muted">所属人</div>
                      <div className="mt-1 font-medium text-fg">{detail.profile.ownerDisplayName}</div>
                      <div className="font-code text-[11px] text-fg-muted">
                        {detail.profile.ownerEmail} · 共 {detail.profile.ownerBotCount} 只 Bot
                      </div>
                    </div>
                    <div className="min-w-0">
                      <div className="text-[11px] text-fg-muted">运行空间 ID / 策略版本</div>
                      <div className="mt-1 flex items-center gap-1.5">
                        <span
                          className="font-code min-w-0 truncate text-[11px] text-fg"
                          title={detail.runtimeSpaceId}
                        >
                          {detail.runtimeSpaceId}
                        </span>
                        <button
                          type="button"
                          aria-label="复制运行空间 ID"
                          title="复制运行空间 ID"
                          onClick={() => void handleCopySpaceId()}
                          className="shrink-0 rounded p-0.5 text-fg-muted transition hover:bg-hover hover:text-fg"
                        >
                          {copiedSpaceId ? (
                            <Check className="h-3 w-3 text-status-success-fg" />
                          ) : (
                            <Copy className="h-3 w-3" />
                          )}
                        </button>
                      </div>
                      <div className="text-[11px] text-fg-muted">
                        策略 {detail.runtimeConfig.policyVersion} · 个人连接
                        {detail.allowOwnerConnections ? "允许" : "关闭"}
                      </div>
                    </div>
                    <div className="min-w-0">
                      <div className="text-[11px] text-fg-muted">Router / Worker 模型</div>
                      <div
                        className="mt-1 truncate text-xs text-fg"
                        title={`Router：${routerModel.raw}`}
                      >
                        <span className="text-[11px] text-fg-muted">Router：</span>
                        <span className="font-medium">{routerModel.display}</span>
                      </div>
                      <div
                        className="truncate text-[11px] text-fg-secondary"
                        title={`Worker：${workerModel.raw}`}
                      >
                        <span className="text-fg-muted">Worker：</span>
                        <span>{workerModel.display}</span>
                        <span className="text-fg-muted">（并发上限 {detail.runtimeConfig.maxWorkers}）</span>
                      </div>
                    </div>
                    <div>
                      <div className="text-[11px] text-fg-muted">创建时间</div>
                      <div className="mt-1 text-fg-secondary">{formatDateTime(detail.profile.createdAt)}</div>
                    </div>
                    <div>
                      <div className="text-[11px] text-fg-muted">最近更新 / 最近活跃</div>
                      <div className="mt-1 text-fg-secondary">{formatDateTime(detail.profile.updatedAt)}</div>
                      {detail.runtime.lastActivityAt && (
                        <div className="text-[11px] text-fg-muted">
                          活跃于 {formatDateTime(detail.runtime.lastActivityAt)}
                        </div>
                      )}
                    </div>
                    {detail.profile.status === "disabled" && detail.profile.disabledAt && (
                      <div>
                        <div className="text-[11px] text-fg-muted">停用时间</div>
                        <div className="mt-1 text-fg-secondary">
                          {formatDateTime(detail.profile.disabledAt)}
                        </div>
                      </div>
                    )}
                  </div>

                  {detail.profile.instructions?.trim() && (
                    <div className="mt-4" data-testid="admin-bot-profile-instructions">
                      <div className="text-[11px] text-fg-muted">职责</div>
                      <div className="mt-1 whitespace-pre-wrap rounded-xl border border-subtle bg-sidebar px-3 py-2.5 text-xs leading-relaxed text-fg">
                        {detail.profile.instructions.trim()}
                      </div>
                    </div>
                  )}

                  {detail.memoryContent?.trim() && (
                    <div className="mt-4" data-testid="admin-bot-profile-memory">
                      <div className="text-[11px] text-fg-muted">长期记忆</div>
                      <div className="mt-1 whitespace-pre-wrap rounded-xl border border-subtle bg-sidebar px-3 py-2.5 text-xs leading-relaxed text-fg">
                        {detail.memoryContent.trim()}
                      </div>
                    </div>
                  )}
                </PanelCard>

                <PanelCard title={`绑定的例行任务（${detail.routines.length}）`}>
                  {detail.routines.length === 0 ? (
                    <div className="py-3 text-xs text-fg-muted">暂无绑定的例行任务</div>
                  ) : (
                    <div className="space-y-2 text-xs">
                      {detail.routines.map((r) => (
                        <div
                          key={r.id}
                          className="rounded-xl border border-subtle bg-sidebar px-3 py-2"
                        >
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <span className="font-medium text-fg">{r.name}</span>
                            <div className="flex items-center gap-1.5">
                              <StatusBadge
                                tone={r.enabled ? "success" : "neutral"}
                                label={r.enabled ? "已启用" : "已停用"}
                              />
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
                          </div>
                          <div className="mt-1 text-[11px] text-fg-muted">
                            {r.scheduleCron
                              ? `Cron：${r.scheduleCron}（${formatRoutineTimezoneLabel(r.scheduleTimezone ?? undefined)}）`
                              : "一次性 / 手动触发"}
                            {r.webhookEnabled ? " · 已开启 Webhook" : ""}
                          </div>
                          {r.nextRunAt && (
                            <div className="mt-0.5 text-[11px] text-fg-muted">
                              下次运行：{formatDateTime(r.nextRunAt)}
                            </div>
                          )}
                        </div>
                      ))}
                    </div>
                  )}
                </PanelCard>
              </div>
              );
            })()}

            {/* Tab 4: 运行与排障（合并队列、发件箱、Router 决策与沙箱/LLM 诊断） */}
            {activeTab === "ops" && (
              <div className="space-y-4" data-testid="admin-bot-ops-tab">
                <PanelCard title={`副作用队列（${detail.effects.length}）`}>
                  {detail.effects.length === 0 ? (
                    <div className="py-3 text-xs text-fg-muted">队列为空</div>
                  ) : (
                    <div className="overflow-x-auto">
                      <table className="w-full text-left text-xs">
                        <thead>
                          <tr className="border-b border-subtle text-fg-muted">
                            <th className="py-2 pr-3 font-medium">类型 / 键值</th>
                            <th className="py-2 pr-3 font-medium">重试进度</th>
                            <th className="py-2 pr-3 font-medium">最新报错</th>
                            <th className="py-2 pr-4 font-medium whitespace-nowrap">下次调度</th>
                            {canWrite && <th className="py-2 text-right font-medium whitespace-nowrap">操作</th>}
                          </tr>
                        </thead>
                        <tbody>
                          {pagedEffects.map((eff) => {
                            const effBusy = busy.isBusy(`effect:${eff.kind}:${eff.key}`);
                            return (
                              <tr
                                key={`${eff.kind}:${eff.key}`}
                                data-testid={`bot-effect-row-${eff.kind}-${eff.key}`}
                                className="border-b border-subtle last:border-b-0 hover:bg-hover/40 transition-colors"
                              >
                                <td className="py-2 pr-3">
                                  <div className="flex items-center gap-1.5">
                                    <StatusBadge
                                      tone={eff.exhausted ? "danger" : eff.lastError ? "warn" : "neutral"}
                                      label={formatBotEffectKindLabel(eff.kind)}
                                    />
                                    {eff.exhausted && <StatusBadge tone="danger" label="死信" />}
                                  </div>
                                  <div className="font-code mt-0.5 text-[11px] text-fg-muted">
                                    {eff.key}
                                  </div>
                                </td>
                                <td className="font-code py-2 pr-3 text-fg-secondary">
                                  {eff.attempts} / {eff.maxAttempts}
                                  {eff.leaseOwner && (
                                    <div className="text-[11px] text-fg-muted">租约中</div>
                                  )}
                                </td>
                                <td className="max-w-md py-2 pr-3">
                                  {eff.lastError ? (
                                    <div className="break-all font-code text-[11px] text-danger">
                                      {eff.lastError}
                                    </div>
                                  ) : (
                                    <span className="text-fg-muted">—</span>
                                  )}
                                </td>
                                <td className="whitespace-nowrap py-2 pr-4 text-[11px] tabular-nums text-fg-secondary">
                                  {formatDateTime(eff.dueAt)}
                                </td>
                                {canWrite && (
                                  <td className="py-2 text-right whitespace-nowrap">
                                    <div className="inline-flex shrink-0 items-center justify-end gap-1.5 whitespace-nowrap">
                                      <Button
                                        variant="secondary"
                                        size="xs"
                                        disabled={effBusy || detail.profile.status === "disabled"}
                                        aria-label={`重试队列项 ${eff.key}`}
                                        onClick={() => void handleRetryEffect(eff)}
                                        className="whitespace-nowrap font-normal"
                                      >
                                        重试
                                      </Button>
                                      <Button
                                        variant="danger"
                                        size="xs"
                                        disabled={effBusy}
                                        aria-label={`丢弃队列项 ${eff.key}`}
                                        onClick={() => requestDiscardEffectConfirm(eff)}
                                        className="whitespace-nowrap border border-danger/30 font-normal"
                                      >
                                        丢弃
                                      </Button>
                                    </div>
                                  </td>
                                )}
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                      <TablePagination
                        testId="bot-effects-pagination"
                        page={safeEffectsPage}
                        pageSize={EFFECTS_PAGE_SIZE}
                        total={effectsList.length}
                        itemCount={pagedEffects.length}
                        onPageChange={setEffectsPage}
                      />
                    </div>
                  )}
                </PanelCard>

                <PanelCard title={`发件箱消息（最近 ${detail.outbox.length} 条）`}>
                  {detail.outbox.length === 0 ? (
                    <div className="py-3 text-xs text-fg-muted">暂无发件箱记录</div>
                  ) : (
                    <div className="space-y-2 text-xs">
                      {detail.outbox.map((item) => (
                        <div
                          key={item.id}
                          className="rounded-xl border border-subtle bg-sidebar px-3 py-2"
                        >
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <div className="flex items-center gap-1.5">
                              <StatusBadge
                                tone={
                                  item.status === "sent"
                                    ? "success"
                                    : item.status === "dropped"
                                      ? "danger"
                                      : "warn"
                                }
                                label={formatBotOutboxStatusLabel(item.status)}
                              />
                              <span className="text-fg-secondary">
                                {formatBotOutboxKindLabel(item.kind)}
                              </span>
                              {item.ticketId && (
                                <span className="font-code text-[11px] text-fg-muted">
                                  工单 {item.ticketId}
                                </span>
                              )}
                            </div>
                            <span className="text-[11px] text-fg-muted">
                              {formatDateTime(item.createdAt)} · 尝试 {item.attempts} 次
                            </span>
                          </div>
                          <div className="mt-1 whitespace-pre-wrap text-fg">{item.text}</div>
                          {item.droppedReason && (
                            <div className="mt-1 font-code text-[11px] text-danger">
                              丢弃原因：{item.droppedReason}
                            </div>
                          )}
                        </div>
                      ))}
                    </div>
                  )}
                </PanelCard>

                <PanelCard title={`Router 近期决策（${detail.decisions.length}）`}>
                  {detail.decisions.length === 0 ? (
                    <div className="py-3 text-xs text-fg-muted">暂无决策记录</div>
                  ) : (
                    <div className="space-y-2 text-xs">
                      {detail.decisions.map((d) => (
                        <div
                          key={d.id}
                          className="rounded-xl border border-subtle bg-sidebar px-3 py-2"
                        >
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <div className="flex items-center gap-1.5">
                              <StatusBadge
                                tone={
                                  d.kind === "accept"
                                    ? "accent"
                                    : d.kind === "unavailable"
                                      ? "danger"
                                      : d.kind === "stop"
                                        ? "warn"
                                        : "neutral"
                                }
                                label={formatBotDecisionKindLabel(d.kind)}
                              />
                              <span className="font-code truncate text-[11px] text-fg-muted">
                                {d.threadKey}
                              </span>
                            </div>
                            <span className="text-[11px] text-fg-muted">{formatDateTime(d.at)}</span>
                          </div>
                          {(d.summary || d.reason) && (
                            <div className="mt-1 text-fg-secondary">
                              {d.summary || d.reason}
                            </div>
                          )}
                        </div>
                      ))}
                    </div>
                  )}
                </PanelCard>

                <PanelCard
                  title="沙箱实时快照"
                  actions={
                    <div className="flex items-center gap-1.5 text-xs">
                      <StatusBadge
                        tone={detail.sandboxDiagnostics.reachable ? "success" : "neutral"}
                        label={detail.sandboxDiagnostics.reachable ? "诊断在线" : "沙箱未运行或不可达"}
                      />
                      {detail.sandboxDiagnostics.mode && (
                        <StatusBadge
                          tone="neutral"
                          label={formatRuntimeModeLabel(detail.sandboxDiagnostics.mode)}
                        />
                      )}
                    </div>
                  }
                >
                  {detail.sandboxDiagnostics.error && (
                    <div className="mb-3 rounded-xl bg-danger/10 px-3 py-2 font-code text-[11px] text-danger">
                      {detail.sandboxDiagnostics.error}
                    </div>
                  )}

                  <div className="grid grid-cols-1 gap-4 text-xs lg:grid-cols-2">
                    <div>
                      <div className="mb-1.5 flex items-center gap-1.5 text-[11px] font-medium text-fg-muted">
                        <Activity className="h-3.5 w-3.5" />
                        <span>活跃 Router（{detail.sandboxDiagnostics.routers.length}）</span>
                      </div>
                      {detail.sandboxDiagnostics.routers.length === 0 ? (
                        <div className="rounded-xl border border-subtle bg-sidebar px-3 py-2 text-fg-muted">
                          当前沙箱无常驻 Router 实例
                        </div>
                      ) : (
                        <div className="space-y-1.5">
                          {detail.sandboxDiagnostics.routers.map((r) => (
                            <div
                              key={r.sessionId}
                              className="rounded-xl border border-subtle bg-sidebar px-3 py-2"
                            >
                              <div className="flex items-center justify-between gap-2">
                                <span className="font-code font-medium text-fg">{r.sessionId}</span>
                                <StatusBadge
                                  tone={r.running ? "accent" : "neutral"}
                                  label={r.running ? "思考中" : "待命"}
                                />
                              </div>
                              <div className="mt-1 text-[11px] text-fg-muted">
                                模型：{r.modelId || "默认"} · 排队批次：{r.queuedCount}
                              </div>
                              {r.lastError && (
                                <div className="mt-1 break-all font-code text-[11px] text-danger">
                                  最近报错：{r.lastError}
                                </div>
                              )}
                            </div>
                          ))}
                        </div>
                      )}
                    </div>

                    <div>
                      <div className="mb-1.5 flex items-center gap-1.5 text-[11px] font-medium text-fg-muted">
                        <Cpu className="h-3.5 w-3.5" />
                        <span>活跃 Worker（{detail.sandboxDiagnostics.workers.length}）</span>
                      </div>
                      {detail.sandboxDiagnostics.workers.length === 0 ? (
                        <div className="rounded-xl border border-subtle bg-sidebar px-3 py-2 text-fg-muted">
                          当前沙箱无活跃 Worker 会话
                        </div>
                      ) : (
                        <div className="space-y-1.5">
                          {detail.sandboxDiagnostics.workers.map((w) => (
                            <div
                              key={w.sessionId}
                              className="rounded-xl border border-subtle bg-sidebar px-3 py-2"
                            >
                              <div className="flex items-center justify-between gap-2">
                                <span className="font-medium text-fg">
                                  {w.title || w.shortName || w.ticketId}
                                </span>
                                <StatusBadge
                                  tone={w.running ? "accent" : w.settling ? "warn" : "neutral"}
                                  label={w.running ? "执行中" : w.settling ? "等待后台作业" : "空闲"}
                                />
                              </div>
                              <div className="font-code mt-1 text-[11px] text-fg-muted">
                                工单 {w.ticketId} · 模型 {w.modelId || "默认"} · 后台作业 {w.runningJobs} 个
                              </div>
                              {w.lastError && (
                                <div className="mt-1 break-all font-code text-[11px] text-danger">
                                  最近报错：{w.lastError}
                                </div>
                              )}
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  </div>

                  {detail.sandboxDiagnostics.backgroundJobs.length > 0 && (
                    <div className="mt-4">
                      <div className="mb-1.5 flex items-center gap-1.5 text-[11px] font-medium text-fg-muted">
                        <ListChecks className="h-3.5 w-3.5" />
                        <span>后台命令与子代理作业（{detail.sandboxDiagnostics.backgroundJobs.length}）</span>
                      </div>
                      <div className="space-y-2 text-xs">
                        {detail.sandboxDiagnostics.backgroundJobs.map((job) => (
                          <div
                            key={job.jobId}
                            className="rounded-xl border border-subtle bg-sidebar px-3 py-2"
                          >
                            <div className="flex flex-wrap items-center justify-between gap-2">
                              <div className="flex items-center gap-1.5">
                                <StatusBadge
                                  tone={
                                    job.status === "running"
                                      ? "accent"
                                      : job.status === "completed"
                                        ? "success"
                                        : job.status === "failed"
                                          ? "danger"
                                          : "neutral"
                                  }
                                  label={formatBotBgJobStatusLabel(job.status)}
                                />
                                <span className="text-[11px] text-fg-muted">
                                  {formatBotBgJobKindLabel(job.kind)}
                                </span>
                                <span className="font-code text-[11px] font-medium text-fg">
                                  {job.label}
                                </span>
                              </div>
                              <span className="text-[11px] text-fg-muted">
                                {formatDateTime(job.startedAt)}
                                {job.exitCode !== undefined ? ` · 退出码 ${job.exitCode}` : ""}
                              </span>
                            </div>
                            {job.error && (
                              <div className="mt-1 break-all font-code text-[11px] text-danger">
                                {job.error}
                              </div>
                            )}
                            {job.outputPreview && (
                              <pre className="mt-1 max-h-32 overflow-auto whitespace-pre-wrap rounded-lg bg-elevated p-2 font-code text-[11px] text-fg-secondary">
                                {job.outputPreview}
                              </pre>
                            )}
                          </div>
                        ))}
                      </div>
                    </div>
                  )}
                </PanelCard>

                <PanelCard
                  title={`沙箱运行轨迹（${filteredTraces.length}）`}
                  actions={
                    <label className="flex items-center gap-1.5 text-xs text-fg-secondary">
                      <Switch
                        checked={traceOnlyErrors}
                        onCheckedChange={setTraceOnlyErrors}
                        aria-label="仅查看警告与错误轨迹"
                      />
                      <span>仅看异常</span>
                    </label>
                  }
                >
                  {filteredTraces.length === 0 ? (
                    <div className="py-3 text-xs text-fg-muted">暂无运行轨迹事件</div>
                  ) : (
                    <div className="max-h-80 space-y-1.5 overflow-y-auto text-xs">
                      {filteredTraces.map((ev) => (
                        <div
                          key={ev.id}
                          className="rounded-xl border border-subtle bg-sidebar px-3 py-2"
                        >
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <StatusBadge
                                tone={
                                  ev.level === "error"
                                    ? "danger"
                                    : ev.level === "warn"
                                      ? "warn"
                                      : "neutral"
                                }
                                label={formatBotTraceLevelLabel(ev.level)}
                              />
                              <span className="text-[11px] font-medium text-fg-secondary">
                                {formatBotTraceRoleLabel(ev.role)}
                              </span>
                              <span className="text-fg">{ev.summary}</span>
                            </div>
                            <span className="font-code text-[11px] text-fg-muted">
                              {formatDateTime(ev.at)}
                            </span>
                          </div>
                          {ev.detail && (
                            <pre className="mt-1 max-h-28 overflow-auto whitespace-pre-wrap break-all rounded-lg bg-elevated p-2 font-code text-[11px] text-danger">
                              {ev.detail}
                            </pre>
                          )}
                        </div>
                      ))}
                    </div>
                  )}
                </PanelCard>

                <PanelCard
                  title="近期模型调用流水"
                  actions={
                    llmLogsList.length > 0 ? (
                      <span className="text-[11px] text-fg-muted">
                        最近 {llmLogsList.length} 条记录
                      </span>
                    ) : undefined
                  }
                >
                  {llmLogsList.length === 0 ? (
                    <div className="py-3 text-xs text-fg-muted">暂无模型调用记录</div>
                  ) : (
                    <div className="overflow-x-auto">
                      <table className="w-full text-left text-xs">
                        <thead>
                          <tr className="border-b border-subtle text-fg-muted">
                            <th className="py-2 pr-3 font-medium">时间</th>
                            <th className="py-2 pr-3 font-medium">模型</th>
                            <th className="py-2 pr-3 font-medium">状态</th>
                            <th className="py-2 pr-3 font-medium">Token</th>
                            <th className="py-2 pr-3 font-medium">耗时</th>
                            <th className="py-2 font-medium">错误信息</th>
                          </tr>
                        </thead>
                        <tbody>
                          {pagedLlmLogs.map((log) => (
                            <tr
                              key={log.requestId}
                              className="border-b border-subtle last:border-b-0 hover:bg-hover/40 transition-colors"
                            >
                              <td className="whitespace-nowrap py-2 pr-4 text-[11px] tabular-nums text-fg-secondary">
                                {formatDateTime(log.createdAt)}
                              </td>
                              <td className="font-code py-2 pr-3 text-fg">{log.modelKey}</td>
                              <td className="py-2 pr-3">
                                <StatusBadge
                                  tone={
                                    log.status === "ok"
                                      ? "success"
                                      : log.status === "quota_rejected"
                                        ? "warn"
                                        : "danger"
                                  }
                                  label={formatLlmLogStatusLabel(log.status)}
                                />
                              </td>
                              <td className="font-code whitespace-nowrap py-2 pr-3 tabular-nums text-fg-secondary">
                                {formatTokens(log.totalTokens)}
                              </td>
                              <td className="font-code whitespace-nowrap py-2 pr-3 tabular-nums text-fg-secondary">
                                {Math.round(log.latencyMs)} ms
                              </td>
                              <td className="max-w-md py-2">
                                {log.errorCode ? (
                                  <div className="break-all font-code text-[11px] text-danger">
                                    HTTP {log.httpStatus} · {log.errorCode}
                                  </div>
                                ) : log.status !== "ok" ? (
                                  <div className="font-code text-[11px] text-danger">
                                    HTTP {log.httpStatus}
                                  </div>
                                ) : (
                                  <span className="text-fg-muted">—</span>
                                )}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                      <TablePagination
                        testId="bot-llm-logs-pagination"
                        page={safeLlmLogsPage}
                        pageSize={LLM_LOGS_PAGE_SIZE}
                        total={llmLogsList.length}
                        itemCount={pagedLlmLogs.length}
                        onPageChange={setLlmLogsPage}
                      />
                    </div>
                  )}
                </PanelCard>
              </div>
            )}

            {/* 全局任务排障详情弹窗（工作动态与产物库均可触发） */}
            <BotTicketDetailPanel
              detail={selectedTicketDetail}
              loading={ticketDetailLoading}
              canWrite={canWrite}
              busy={
                selectedTicketDetail
                  ? busy.isBusy(`ticket:${selectedTicketDetail.ticketId}`)
                  : false
              }
              onClose={() => {
                if (!dangerConfirm) setSelectedTicketDetail(null);
              }}
              onStop={(t) => requestStopTicketConfirm(t)}
              onRetry={(t) => void handleRetryTicket(t)}
              onRetryEffect={(e) => void handleRetryEffect(e)}
              onDiscardEffect={(e) => requestDiscardEffectConfirm(e)}
            />

            <BotActionConfirmModal
              confirm={dangerConfirm}
              busy={dangerConfirm ? busy.isBusy(dangerConfirm.busyKey) : false}
              onClose={() => setDangerConfirm(null)}
            />
          </>
        )
      )}
    </div>
  );
};
