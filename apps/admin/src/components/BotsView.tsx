import React, { useEffect, useRef, useState } from "react";
import {
  Activity,
  ArrowUpRight,
  CheckCircle2,
  LayoutGrid,
  List,
  MoreHorizontal,
  Package,
  Power,
  PowerOff,
  RefreshCw,
  RotateCcw,
  StopCircle,
  Trash2,
  X
} from "lucide-react";
import type {
  AdminBotEffectItem,
  AdminBotOption,
  AdminBotProfile,
  AdminBotsOverview,
  AdminBotStatus,
  AdminBotSummary,
  AdminBotTicketDetail,
  AdminBotTicketItem,
  OrgMemberSummary
} from "@tracking-harness/protocol";
import { Button, DropdownButton, Input, Select, Switch } from "@tracking-harness/ui/primitives";
import type { AdminControlCenterClient } from "../api/admin-client.js";
import {
  formatAdminBotHealthIssueLabel,
  formatAdminBotStatusLabel,
  formatBotEffectKindLabel,
  formatBotTicketStateLabel,
  formatSandboxStatusLabel,
  getBotTicketStateTone
} from "../utils/labels.js";
import {
  PanelCard,
  SegmentedControl,
  StatusBadge,
  TableEmptyState,
  TablePagination,
  formatDateTime,
  formatPaginatedTitle,
  normalizePaginatedResult,
  useBusyGuard
} from "./AdminPrimitives.js";
import { useAdminToast } from "./AdminToast.js";
import {
  BotActionConfirmModal,
  BotBadgeIcon,
  BotDetailView,
  BotTicketDetailPanel,
  InlineBotConfirmBar,
  type BotDangerConfirmState,
  type BotDetailTabId
} from "./BotDetailView.js";
import { BotEmployeeDesk, resolveBotMoodMeta } from "./BotEmployeeDesk.js";

const BOT_PAGE_SIZE = 20;
const TICKET_PAGE_SIZE = 20;
const AUTO_REFRESH_INTERVAL_MS = 10_000;

type BotsViewMode = "bots" | "tickets";
type BotsLayoutMode = "office" | "table";
type BotRuntimeFilter = "all" | "working" | "error";
type TicketStateGroup = "all" | "active" | "attention" | "error" | "ended";

interface PendingConfirmState {
  botId: string;
  action: "disable" | "delete";
}

interface SelectedDetailTarget {
  botId: string;
  botName?: string;
  initialTab?: BotDetailTabId;
  initialTicketId?: string | null;
}

/**
 * 中控「Bot」运行态监控、任务管理与故障排查视图：
 * - 顶部提供运行概览指标与 10s 自动轮询；
 * - 主区支持「按 Bot 查看」与「全部任务 / 异常」双视角；
 * - 点击具体 Bot 进入宽屏二级详情页（概览与资料 / 任务工单 / 队列与决策 / 沙箱与模型诊断）。
 * @author ding.shichen
 */
export const BotsView: React.FC<{
  client: AdminControlCenterClient;
  canWrite: boolean;
  initialOwner?: { userId: string; displayName: string; email: string } | null;
  initialViewMode?: BotsViewMode;
  initialRuntimeFilter?: BotRuntimeFilter;
  initialTicketStateGroup?: TicketStateGroup;
  resetVersion?: number;
  selectedBotId?: string | null;
  onSelectedBotIdChange?: (botId: string | null, options?: { replace?: boolean }) => void;
}> = ({
  client,
  canWrite,
  initialOwner = null,
  initialViewMode = "bots",
  initialRuntimeFilter = "all",
  initialTicketStateGroup = "all",
  resetVersion = 0,
  selectedBotId,
  onSelectedBotIdChange
}) => {
  const [viewMode, setViewMode] = useState<BotsViewMode>(initialViewMode);
  const lastResetVersionRef = useRef(resetVersion);
  const [layoutMode, setLayoutMode] = useState<BotsLayoutMode>("office");
  const [autoRefresh, setAutoRefresh] = useState(true);

  const [overview, setOverview] = useState<AdminBotsOverview | null>(null);
  const [bots, setBots] = useState<AdminBotSummary[]>([]);
  const [botOptions, setBotOptions] = useState<AdminBotOption[]>([]);
  const [knownBots, setKnownBots] = useState<Array<{ id: string; name: string }>>([]);
  const [total, setTotal] = useState<number | null>(null);
  const [page, setPage] = useState(1);
  const [query, setQuery] = useState("");
  const [appliedQuery, setAppliedQuery] = useState("");
  const [ownerFilter, setOwnerFilter] = useState(() => initialOwner?.userId ?? "");
  const [statusFilter, setStatusFilter] = useState<"" | AdminBotStatus>("");
  const [runtimeFilter, setRuntimeFilter] = useState<BotRuntimeFilter>(initialRuntimeFilter);
  const [owners, setOwners] = useState<OrgMemberSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  // 跨 Bot 任务视角状态
  const [tickets, setTickets] = useState<AdminBotTicketItem[]>([]);
  const [ticketsTotal, setTicketsTotal] = useState<number | null>(null);
  const [ticketsPage, setTicketsPage] = useState(1);
  const [ticketQuery, setTicketQuery] = useState("");
  const [appliedTicketQuery, setAppliedTicketQuery] = useState("");
  const [ticketBotFilter, setTicketBotFilter] = useState("");
  const [ticketStateGroup, setTicketStateGroup] = useState<TicketStateGroup>(initialTicketStateGroup);
  const [ticketsLoading, setTicketsLoading] = useState(false);
  const [hasLoadedTickets, setHasLoadedTickets] = useState(false);
  const [ticketsError, setTicketsError] = useState<string | null>(null);
  const [selectedTicketDetail, setSelectedTicketDetail] = useState<AdminBotTicketDetail | null>(null);
  const [ticketDetailLoading, setTicketDetailLoading] = useState(false);

  // 二级详情页选中目标（若仅 mock getBotProfile 的降级场景则展示 fallbackProfile）
  const [selectedDetail, setSelectedDetail] = useState<SelectedDetailTarget | null>(() =>
    selectedBotId && typeof client.getBotRuntimeDetail === "function"
      ? { botId: selectedBotId, initialTab: "activity", initialTicketId: null }
      : null
  );
  const [fallbackProfile, setFallbackProfile] = useState<AdminBotProfile | null>(null);
  const [pendingConfirm, setPendingConfirm] = useState<PendingConfirmState | null>(null);
  const [dangerConfirm, setDangerConfirm] = useState<BotDangerConfirmState | null>(null);

  const reqSeqRef = useRef(0);
  const ticketReqSeqRef = useRef(0);
  const ticketDetailSeqRef = useRef(0);
  const hasMountedOwnerEffectRef = useRef(false);
  const botBusy = useBusyGuard();
  const toast = useAdminToast();

  const rememberBots = (entries: Array<{ id: string; name: string }>) => {
    if (entries.length === 0) return;
    setKnownBots((prev) => {
      const map = new Map(prev.map((item) => [item.id, item.name]));
      let changed = false;
      for (const entry of entries) {
        if (!entry.id) continue;
        if (map.get(entry.id) !== entry.name) {
          map.set(entry.id, entry.name);
          changed = true;
        }
      }
      if (!changed) return prev;
      return Array.from(map.entries()).map(([id, name]) => ({ id, name }));
    });
  };

  const loadOverview = async () => {
    if (typeof client.getBotsOverview !== "function") return;
    try {
      const res = await client.getBotsOverview();
      setOverview(res);
    } catch {
      // 忽略概览非致命失败
    }
  };

  const loadOwners = async () => {
    try {
      const res = await client.listUsers();
      const normalized = normalizePaginatedResult(res);
      setOwners(normalized.items);
    } catch {
      // 忽略所属人下拉列表非致命加载失败
    }
  };

  const loadBotOptions = async () => {
    if (typeof client.listBotOptions !== "function") return;
    try {
      const list = await client.listBotOptions();
      if (Array.isArray(list)) {
        setBotOptions(list);
      }
    } catch {
      // 忽略 Bot 筛选项非致命加载失败
    }
  };

  const loadBots = async (
    nextPage = page,
    nextQuery = appliedQuery,
    nextOwner = ownerFilter,
    nextStatus = statusFilter,
    nextRuntimeFilter = runtimeFilter,
    silent = false
  ) => {
    const seq = ++reqSeqRef.current;
    if (!silent) {
      setLoading(true);
      setError(null);
    }
    try {
      const params: Parameters<AdminControlCenterClient["listBots"]>[0] = {
        query: nextQuery.trim() || undefined,
        ownerUserId: nextOwner || undefined,
        status: nextStatus || undefined,
        limit: BOT_PAGE_SIZE,
        offset: (nextPage - 1) * BOT_PAGE_SIZE
      };
      if (nextRuntimeFilter !== "all") {
        params.runtimeFilter = nextRuntimeFilter;
      }
      const res = await client.listBots(params);
      if (seq !== reqSeqRef.current) return;
      const normalized = normalizePaginatedResult(res);
      if (
        normalized.items.length === 0 &&
        nextPage > 1 &&
        normalized.total !== null &&
        normalized.total > 0
      ) {
        const fallbackPage = Math.max(1, Math.ceil(normalized.total / BOT_PAGE_SIZE));
        setPage(fallbackPage);
        void loadBots(fallbackPage, nextQuery, nextOwner, nextStatus, nextRuntimeFilter, silent);
        return;
      }
      setBots(normalized.items);
      rememberBots(normalized.items.map((b) => ({ id: b.id, name: b.name })));
      setTotal(normalized.total);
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

  const loadTickets = async (
    nextPage = ticketsPage,
    nextQuery = appliedTicketQuery,
    nextBotId = ticketBotFilter,
    nextGroup = ticketStateGroup,
    silent = false
  ) => {
    if (typeof client.listBotTickets !== "function") {
      setHasLoadedTickets(true);
      return;
    }
    const seq = ++ticketReqSeqRef.current;
    if (!silent) {
      setTicketsLoading(true);
      setTicketsError(null);
    }
    try {
      const res = await client.listBotTickets({
        botId: nextBotId || undefined,
        stateGroup: nextGroup !== "all" ? nextGroup : undefined,
        query: nextQuery.trim() || undefined,
        limit: TICKET_PAGE_SIZE,
        offset: (nextPage - 1) * TICKET_PAGE_SIZE
      });
      if (seq !== ticketReqSeqRef.current) return;
      const normalized = normalizePaginatedResult(res);
      if (normalized.items.length === 0 && nextPage > 1) {
        if (normalized.total !== null && normalized.total > 0) {
          const fallbackPage = Math.max(1, Math.ceil(normalized.total / TICKET_PAGE_SIZE));
          if (fallbackPage < nextPage) {
            setTicketsPage(fallbackPage);
            void loadTickets(fallbackPage, nextQuery, nextBotId, nextGroup, silent);
            return;
          }
        } else if (normalized.total === 0) {
          setTicketsPage(1);
        } else {
          const fallbackPage = Math.max(1, nextPage - 1);
          setTicketsPage(fallbackPage);
          void loadTickets(fallbackPage, nextQuery, nextBotId, nextGroup, silent);
          return;
        }
      }
      setTickets(normalized.items);
      rememberBots(normalized.items.map((t) => ({ id: t.botId, name: t.botName })));
      setTicketsTotal(normalized.total);
      setTicketsError(null);
    } catch (err) {
      if (seq !== ticketReqSeqRef.current) return;
      if (!silent) {
        setTicketsError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (seq === ticketReqSeqRef.current) {
        setHasLoadedTickets(true);
        if (!silent) {
          setTicketsLoading(false);
        }
      }
    }
  };

  const openTicketDetail = async (botId: string, ticketId: string) => {
    if (typeof client.getBotTicketDetail !== "function") return;
    const seq = ++ticketDetailSeqRef.current;
    setTicketDetailLoading(true);
    try {
      const detail = await client.getBotTicketDetail(botId, ticketId);
      if (seq !== ticketDetailSeqRef.current) return;
      setSelectedTicketDetail(detail);
    } catch (err) {
      if (seq !== ticketDetailSeqRef.current) return;
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      if (seq === ticketDetailSeqRef.current) {
        setTicketDetailLoading(false);
      }
    }
  };

  const openBotDetail = async (
    bot: Pick<AdminBotSummary, "id" | "name">,
    opts?: { tab?: BotDetailTabId; ticketId?: string | null }
  ) => {
    setPendingConfirm(null);
    if (typeof client.getBotRuntimeDetail === "function") {
      setFallbackProfile(null);
      setSelectedDetail({
        botId: bot.id,
        botName: bot.name,
        initialTab: opts?.tab ?? "activity",
        initialTicketId: opts?.ticketId ?? null
      });
      onSelectedBotIdChange?.(bot.id);
      return;
    }
    try {
      const profile = await client.getBotProfile(bot.id);
      setFallbackProfile(profile);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    }
  };

  useEffect(() => {
    void loadOwners();
    void loadOverview();
    void loadBotOptions();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (selectedBotId === undefined) return;
    if (!selectedBotId) {
      setSelectedDetail(null);
      return;
    }
    if (typeof client.getBotRuntimeDetail !== "function") return;
    setSelectedDetail((prev) =>
      prev?.botId === selectedBotId
        ? prev
        : { botId: selectedBotId, initialTab: "activity", initialTicketId: null }
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedBotId]);

  useEffect(() => {
    const nextOwnerId = initialOwner?.userId ?? "";
    setOwnerFilter(nextOwnerId);
    setPage(1);
    setPendingConfirm(null);
    if (hasMountedOwnerEffectRef.current) {
      setSelectedDetail(null);
      onSelectedBotIdChange?.(null);
    }
    hasMountedOwnerEffectRef.current = true;
    void loadBots(1, appliedQuery, nextOwnerId, statusFilter, runtimeFilter);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialOwner?.userId]);

  useEffect(() => {
    if (resetVersion === lastResetVersionRef.current) return;
    lastResetVersionRef.current = resetVersion;
    const nextOwnerId = initialOwner?.userId ?? "";
    setViewMode(initialViewMode);
    setRuntimeFilter(initialRuntimeFilter);
    setTicketStateGroup(initialTicketStateGroup);
    setOwnerFilter(nextOwnerId);
    setStatusFilter("");
    setQuery("");
    setAppliedQuery("");
    setTicketQuery("");
    setAppliedTicketQuery("");
    setTicketBotFilter("");
    setPage(1);
    setTicketsPage(1);
    setPendingConfirm(null);
    setSelectedDetail(null);
    onSelectedBotIdChange?.(null);
    if (initialViewMode === "tickets") {
      void loadTickets(1, "", "", initialTicketStateGroup);
    } else {
      void loadBots(1, "", nextOwnerId, "", initialRuntimeFilter);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [resetVersion, initialViewMode, initialRuntimeFilter, initialTicketStateGroup, initialOwner?.userId]);

  useEffect(() => {
    if (viewMode === "tickets") {
      void loadTickets(ticketsPage, appliedTicketQuery, ticketBotFilter, ticketStateGroup);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [viewMode]);

  useEffect(() => {
    if (!autoRefresh || selectedDetail) return;
    const timer = window.setInterval(() => {
      if (pendingConfirm || dangerConfirm) return;
      void loadOverview();
      if (viewMode === "bots") {
        void loadBots(page, appliedQuery, ownerFilter, statusFilter, runtimeFilter, true);
      } else {
        void loadTickets(ticketsPage, appliedTicketQuery, ticketBotFilter, ticketStateGroup, true);
      }
    }, AUTO_REFRESH_INTERVAL_MS);
    return () => window.clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    autoRefresh,
    selectedDetail,
    pendingConfirm,
    dangerConfirm,
    viewMode,
    page,
    appliedQuery,
    ownerFilter,
    statusFilter,
    runtimeFilter,
    ticketsPage,
    appliedTicketQuery,
    ticketBotFilter,
    ticketStateGroup
  ]);

  useEffect(() => {
    if (!pendingConfirm) return;
    if (botBusy.isBusy(pendingConfirm.botId)) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        setPendingConfirm(null);
      }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [pendingConfirm, botBusy]);

  const handleRefreshAll = () => {
    void loadOverview();
    void loadBotOptions();
    if (viewMode === "bots") {
      void loadBots(page, appliedQuery, ownerFilter, statusFilter, runtimeFilter);
    } else {
      void loadTickets(ticketsPage, appliedTicketQuery, ticketBotFilter, ticketStateGroup);
    }
  };

  const handleDisable = async (bot: Pick<AdminBotSummary, "id" | "name">) => {
    if (!canWrite) return;
    await botBusy.run(bot.id, async () => {
      try {
        await client.disableBot(bot.id);
        setPendingConfirm((prev) => (prev?.botId === bot.id ? null : prev));
        await Promise.all([
          loadOverview(),
          loadBotOptions(),
          loadBots(page, appliedQuery, ownerFilter, statusFilter, runtimeFilter)
        ]);
        toast.success(`已停用 Bot「${bot.name}」`);
      } catch (err) {
        toast.error(err instanceof Error ? err.message : String(err));
      }
    });
  };

  const handleEnable = async (bot: Pick<AdminBotSummary, "id" | "name">) => {
    if (!canWrite) return;
    await botBusy.run(bot.id, async () => {
      try {
        await client.enableBot(bot.id);
        setPendingConfirm((prev) => (prev?.botId === bot.id ? null : prev));
        await Promise.all([
          loadOverview(),
          loadBotOptions(),
          loadBots(page, appliedQuery, ownerFilter, statusFilter, runtimeFilter)
        ]);
        toast.success(`已重新启用 Bot「${bot.name}」`);
      } catch (err) {
        toast.error(err instanceof Error ? err.message : String(err));
      }
    });
  };

  const handleDelete = async (bot: Pick<AdminBotSummary, "id" | "name">) => {
    if (!canWrite) return;
    await botBusy.run(bot.id, async () => {
      try {
        await client.deleteBot(bot.id);
        setPendingConfirm((prev) => (prev?.botId === bot.id ? null : prev));
        setKnownBots((prev) => prev.filter((item) => item.id !== bot.id));
        await Promise.all([
          loadOverview(),
          loadBotOptions(),
          loadBots(page, appliedQuery, ownerFilter, statusFilter, runtimeFilter)
        ]);
        toast.success(`已删除 Bot「${bot.name}」`);
      } catch (err) {
        toast.error(err instanceof Error ? err.message : String(err));
      }
    });
  };

  const handleStopTicket = async (
    ticket: Pick<AdminBotTicketItem, "botId" | "ticketId" | "title">
  ) => {
    if (!canWrite) return;
    await botBusy.run(`ticket:${ticket.ticketId}`, async () => {
      try {
        await client.stopBotTicket(ticket.botId, ticket.ticketId);
        toast.success(`已停止任务「${ticket.title}」`);
        await Promise.all([
          loadOverview(),
          loadTickets(ticketsPage, appliedTicketQuery, ticketBotFilter, ticketStateGroup, true)
        ]);
        if (selectedTicketDetail?.ticketId === ticket.ticketId) {
          await openTicketDetail(ticket.botId, ticket.ticketId);
        }
      } catch (err) {
        toast.error(err instanceof Error ? err.message : String(err));
      }
    });
  };

  const handleRetryTicket = async (
    ticket: Pick<AdminBotTicketItem, "botId" | "ticketId" | "title">
  ) => {
    if (!canWrite) return;
    await botBusy.run(`ticket:${ticket.ticketId}`, async () => {
      try {
        await client.retryBotTicket(ticket.botId, ticket.ticketId);
        toast.success(`已重新调度任务「${ticket.title}」`);
        await Promise.all([
          loadOverview(),
          loadTickets(ticketsPage, appliedTicketQuery, ticketBotFilter, ticketStateGroup, true)
        ]);
        if (selectedTicketDetail?.ticketId === ticket.ticketId) {
          await openTicketDetail(ticket.botId, ticket.ticketId);
        }
      } catch (err) {
        toast.error(err instanceof Error ? err.message : String(err));
      }
    });
  };

  const handleRetryEffectFromTicket = async (eff: AdminBotEffectItem) => {
    if (!canWrite) return;
    await botBusy.run(`effect:${eff.kind}:${eff.key}`, async () => {
      try {
        await client.retryBotEffect(eff.botId, eff.kind, eff.key);
        toast.success("已重置并重试队列项");
        if (selectedTicketDetail) {
          await openTicketDetail(selectedTicketDetail.botId, selectedTicketDetail.ticketId);
        }
        void loadOverview();
      } catch (err) {
        toast.error(err instanceof Error ? err.message : String(err));
      }
    });
  };

  const handleDiscardEffectFromTicket = async (eff: AdminBotEffectItem) => {
    if (!canWrite) return;
    await botBusy.run(`effect:${eff.kind}:${eff.key}`, async () => {
      try {
        await client.discardBotEffect(eff.botId, eff.kind, eff.key);
        toast.success("已丢弃队列项");
        if (selectedTicketDetail) {
          await openTicketDetail(selectedTicketDetail.botId, selectedTicketDetail.ticketId);
        }
        void loadOverview();
      } catch (err) {
        toast.error(err instanceof Error ? err.message : String(err));
      }
    });
  };

  const requestStopTicketConfirm = (
    ticket: Pick<AdminBotTicketItem, "botId" | "ticketId" | "title">
  ) => {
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
      onConfirm: () => handleDiscardEffectFromTicket(eff)
    });
  };

  // 若已点进某只 Bot，渲染宽屏二级运行态与排障页
  if (selectedDetail) {
    return (
      <BotDetailView
        client={client}
        botId={selectedDetail.botId}
        initialBotName={selectedDetail.botName}
        initialTab={selectedDetail.initialTab}
        initialTicketId={selectedDetail.initialTicketId}
        canWrite={canWrite}
        onBack={() => {
          setSelectedDetail(null);
          onSelectedBotIdChange?.(null);
          void loadOverview();
          void loadBotOptions();
          void loadBots(page, appliedQuery, ownerFilter, statusFilter, runtimeFilter, true);
        }}
        onBotMutated={() => {
          void loadOverview();
          void loadBotOptions();
          void loadBots(page, appliedQuery, ownerFilter, statusFilter, runtimeFilter, true);
        }}
        onBotDeleted={() => {
          const deletedId = selectedDetail.botId;
          setSelectedDetail(null);
          onSelectedBotIdChange?.(null, { replace: true });
          setKnownBots((prev) => prev.filter((item) => item.id !== deletedId));
          void loadOverview();
          void loadBotOptions();
          void loadBots(page, appliedQuery, ownerFilter, statusFilter, runtimeFilter);
        }}
      />
    );
  }

  const ownerOptions: Array<{ value: string; label: string }> = [{ value: "", label: "全部所属人" }];
  const seenOwnerIds = new Set<string>();
  for (const m of owners) {
    if (seenOwnerIds.has(m.userId)) continue;
    seenOwnerIds.add(m.userId);
    ownerOptions.push({
      value: m.userId,
      label: m.displayName ? `${m.displayName} (${m.email})` : m.email
    });
  }
  if (initialOwner && !seenOwnerIds.has(initialOwner.userId)) {
    seenOwnerIds.add(initialOwner.userId);
    ownerOptions.push({
      value: initialOwner.userId,
      label: initialOwner.displayName
        ? `${initialOwner.displayName} (${initialOwner.email})`
        : initialOwner.email
    });
  }
  for (const b of botOptions) {
    if (seenOwnerIds.has(b.ownerUserId)) continue;
    seenOwnerIds.add(b.ownerUserId);
    ownerOptions.push({
      value: b.ownerUserId,
      label: b.ownerDisplayName ? `${b.ownerDisplayName} (${b.ownerEmail})` : b.ownerEmail
    });
  }
  for (const b of bots) {
    if (seenOwnerIds.has(b.ownerUserId)) continue;
    seenOwnerIds.add(b.ownerUserId);
    ownerOptions.push({
      value: b.ownerUserId,
      label: b.ownerDisplayName ? `${b.ownerDisplayName} (${b.ownerEmail})` : b.ownerEmail
    });
  }

  const botFilterOptions: Array<{ value: string; label: string }> = [
    { value: "", label: "全部 Bot" }
  ];
  const seenBotIds = new Set<string>();
  const appendBotOption = (id: string, name: string) => {
    if (!id || seenBotIds.has(id)) return;
    seenBotIds.add(id);
    botFilterOptions.push({ value: id, label: name || id });
  };
  for (const b of botOptions) {
    appendBotOption(b.id, b.name);
  }
  for (const b of knownBots) {
    appendBotOption(b.id, b.name);
  }
  for (const b of bots) {
    appendBotOption(b.id, b.name);
  }
  for (const t of tickets) {
    appendBotOption(t.botId, t.botName);
  }
  if (ticketBotFilter && !seenBotIds.has(ticketBotFilter)) {
    appendBotOption(ticketBotFilter, ticketBotFilter);
  }

  const showOverviewCards =
    overview !== null &&
    (overview.totalBots > 0 ||
      overview.runningTickets > 0 ||
      overview.queuedTickets > 0 ||
      overview.attentionTickets > 0 ||
      overview.errorTickets > 0 ||
      overview.failedEffects > 0);
  const ticketTabBadgeCount = overview
    ? overview.runningTickets + overview.queuedTickets + overview.errorTickets
    : 0;
  const totalAlertCount = overview
    ? overview.errorBots + overview.offlineBots + overview.errorTickets + overview.failedEffects
    : 0;
  const hasAnyBotActivity = Boolean(showOverviewCards || bots.length > 0 || tickets.length > 0);
  const hasBotFilters = Boolean(
    appliedQuery.trim() || ownerFilter || statusFilter || runtimeFilter !== "all"
  );
  const hasTicketFilters = Boolean(
    appliedTicketQuery.trim() || ticketBotFilter || ticketStateGroup !== "all"
  );

  const handleResetBotFilters = () => {
    setQuery("");
    setAppliedQuery("");
    setOwnerFilter("");
    setStatusFilter("");
    setRuntimeFilter("all");
    setPage(1);
    void loadBots(1, "", "", "", "all");
  };

  const handleResetTicketFilters = () => {
    setTicketQuery("");
    setAppliedTicketQuery("");
    setTicketBotFilter("");
    setTicketStateGroup("all");
    setTicketsPage(1);
    void loadTickets(1, "", "", "all");
  };

  return (
    <div className="space-y-4" data-testid="admin-bots-view">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h1 className="font-editorial text-xl font-semibold">Bot</h1>
        <div className="flex flex-wrap items-center gap-2">
          {hasAnyBotActivity && (
            <label
              data-testid="bots-auto-refresh-toggle"
              className="inline-flex h-8 cursor-pointer items-center gap-2 rounded-xl border border-subtle bg-elevated px-3 text-xs text-fg-secondary transition hover:bg-hover/60"
            >
              <Switch
                checked={autoRefresh}
                onCheckedChange={setAutoRefresh}
                aria-label="开启 Bot 列表自动刷新"
              />
              <span>自动刷新</span>
            </label>
          )}
          <Button
            variant="secondary"
            size="md"
            onClick={handleRefreshAll}
            className="h-8 px-3 py-0 font-normal"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading || ticketsLoading ? "animate-spin" : ""}`} />
            <span>刷新</span>
          </Button>
        </div>
      </div>

      {/* 顶部运行态概览指标卡片 */}
      {showOverviewCards && overview && (() => {
        const isWorkingActive = viewMode === "bots" && runtimeFilter === "working";
        const isActiveTicketsActive = viewMode === "tickets" && ticketStateGroup === "active";
        const isAttentionTicketsActive = viewMode === "tickets" && ticketStateGroup === "attention";
        const isAlertActive =
          (viewMode === "tickets" && ticketStateGroup === "error") ||
          (viewMode === "bots" && runtimeFilter === "error");

        const cards = [
          {
            key: "working",
            label: "工作中 / 启用 Bot",
            value: `${overview.workingBots} / ${overview.activeBots}`,
            hint:
              overview.disabledBots > 0
                ? `共 ${overview.totalBots} 只 · 已停用 ${overview.disabledBots} 只`
                : `共 ${overview.totalBots} 只`,
            valueClass: overview.workingBots > 0 ? "text-status-accent-fg" : "text-fg",
            active: isWorkingActive,
            onClick: () => {
              if (isWorkingActive) {
                setRuntimeFilter("all");
                setPage(1);
                void loadBots(1, appliedQuery, ownerFilter, statusFilter, "all");
              } else {
                setViewMode("bots");
                setRuntimeFilter("working");
                setPage(1);
                void loadBots(1, appliedQuery, ownerFilter, statusFilter, "working");
              }
            }
          },
          {
            key: "active-tickets",
            label: "进行中任务",
            value: overview.runningTickets + overview.queuedTickets,
            hint: `执行中 ${overview.runningTickets} · 排队中 ${overview.queuedTickets}`,
            valueClass: overview.runningTickets > 0 ? "text-status-accent-fg" : "text-fg",
            active: isActiveTicketsActive,
            onClick: () => {
              if (isActiveTicketsActive) {
                setTicketStateGroup("all");
                setTicketsPage(1);
                void loadTickets(1, appliedTicketQuery, ticketBotFilter, "all");
              } else {
                setViewMode("tickets");
                setTicketStateGroup("active");
                setTicketsPage(1);
                void loadTickets(1, appliedTicketQuery, ticketBotFilter, "active");
              }
            }
          },
          {
            key: "attention-tickets",
            label: "待你回答 / 待验收",
            value: overview.attentionTickets,
            hint: undefined,
            valueClass: overview.attentionTickets > 0 ? "text-status-warn-fg" : "text-fg",
            active: isAttentionTicketsActive,
            onClick: () => {
              if (isAttentionTicketsActive) {
                setTicketStateGroup("all");
                setTicketsPage(1);
                void loadTickets(1, appliedTicketQuery, ticketBotFilter, "all");
              } else {
                setViewMode("tickets");
                setTicketStateGroup("attention");
                setTicketsPage(1);
                void loadTickets(1, appliedTicketQuery, ticketBotFilter, "attention");
              }
            }
          },
          {
            key: "alerts",
            label: "异常 Bot / 故障告警",
            value: `${overview.errorBots + overview.offlineBots} / ${overview.errorTickets + overview.failedEffects}`,
            hint:
              totalAlertCount > 0
                ? `异常任务 ${overview.errorTickets} · 失败队列 ${overview.failedEffects}`
                : undefined,
            valueClass: totalAlertCount > 0 ? "text-danger" : "text-status-success-fg",
            active: isAlertActive,
            onClick: () => {
              if (isAlertActive) {
                if (viewMode === "tickets") {
                  setTicketStateGroup("all");
                  setTicketsPage(1);
                  void loadTickets(1, appliedTicketQuery, ticketBotFilter, "all");
                } else {
                  setRuntimeFilter("all");
                  setPage(1);
                  void loadBots(1, appliedQuery, ownerFilter, statusFilter, "all");
                }
              } else if (overview.errorTickets > 0) {
                setViewMode("tickets");
                setTicketStateGroup("error");
                setTicketsPage(1);
                void loadTickets(1, appliedTicketQuery, ticketBotFilter, "error");
              } else {
                setViewMode("bots");
                setRuntimeFilter("error");
                setPage(1);
                void loadBots(1, appliedQuery, ownerFilter, statusFilter, "error");
              }
            }
          }
        ];

        return (
          <div className="grid grid-cols-2 gap-3 lg:grid-cols-4" data-testid="admin-bots-overview-cards">
            {cards.map((card) => (
              <button
                key={card.key}
                type="button"
                aria-pressed={card.active}
                data-active={card.active ? "true" : "false"}
                data-testid={`bots-kpi-card-${card.key}`}
                onClick={card.onClick}
                className={`group flex h-full cursor-pointer flex-col justify-between rounded-2xl border p-4 text-left transition ${
                  card.active
                    ? "border-accent bg-accent-soft/25 shadow-sm"
                    : "border-subtle bg-elevated hover:border-accent/50 hover:bg-hover/40"
                }`}
              >
                <div>
                  <div className="flex items-center justify-between gap-2 text-xs font-medium text-fg-secondary">
                    <span className="truncate">{card.label}</span>
                    <ArrowUpRight
                      aria-hidden="true"
                      className={`h-3.5 w-3.5 shrink-0 transition ${
                        card.active
                          ? "text-accent"
                          : "text-fg-muted group-hover:translate-x-0.5 group-hover:-translate-y-0.5 group-hover:text-accent"
                      }`}
                    />
                  </div>
                  <div
                    className={`font-code mt-1.5 text-2xl font-semibold tracking-tight ${card.valueClass}`}
                  >
                    {card.value}
                  </div>
                </div>
                {card.hint ? (
                  <div className="mt-1 text-[11px] text-fg-muted">{card.hint}</div>
                ) : (
                  <div className="mt-1 h-4" aria-hidden="true" />
                )}
              </button>
            ))}
          </div>
        );
      })()}

      {/* 双视角切换 */}
      <div
        role="tablist"
        aria-label="Bot 监控视角切换"
        data-testid="bots-view-tablist"
        className="flex items-center gap-5 border-b border-subtle"
      >
        <button
          type="button"
          role="tab"
          aria-selected={viewMode === "bots"}
          data-testid="bots-view-tab-bots"
          onClick={() => setViewMode("bots")}
          className={`relative -mb-px inline-flex cursor-pointer items-center gap-1.5 border-b-2 px-1 py-2 text-xs font-medium transition-colors ${
            viewMode === "bots"
              ? "border-accent text-accent"
              : "border-transparent text-fg-secondary hover:border-strong hover:text-fg"
          }`}
        >
          按 Bot 查看
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={viewMode === "tickets"}
          data-testid="bots-view-tab-tickets"
          onClick={() => setViewMode("tickets")}
          className={`relative -mb-px inline-flex cursor-pointer items-center gap-1.5 border-b-2 px-1 py-2 text-xs font-medium transition-colors ${
            viewMode === "tickets"
              ? "border-accent text-accent"
              : "border-transparent text-fg-secondary hover:border-strong hover:text-fg"
          }`}
        >
          <span>全部任务 / 异常</span>
          {ticketTabBadgeCount > 0 && (
            <span className="font-code text-[11px] opacity-80">
              {ticketTabBadgeCount}
            </span>
          )}
        </button>
      </div>

      {/* 视角一：按 Bot 查看 */}
      {viewMode === "bots" && (
        <>
          {error && (
            <div role="alert" className="rounded-xl bg-danger/10 px-3 py-2 text-xs text-danger">
              {error}
            </div>
          )}

          <PanelCard
            title={formatPaginatedTitle("Bot 名单", total)}
            actions={
              <SegmentedControl<BotsLayoutMode>
                size="xs"
                ariaLabel="Bot 展示视图切换"
                testId="bots-layout-segmented"
                value={layoutMode}
                onChange={setLayoutMode}
                options={[
                  {
                    value: "office",
                    testId: "bots-layout-office",
                    label: (
                      <>
                        <LayoutGrid className="h-3.5 w-3.5" aria-hidden="true" />
                        <span>工位</span>
                      </>
                    )
                  },
                  {
                    value: "table",
                    testId: "bots-layout-table",
                    label: (
                      <>
                        <List className="h-3.5 w-3.5" aria-hidden="true" />
                        <span>列表</span>
                      </>
                    )
                  }
                ]}
              />
            }
          >
            <form
              onSubmit={(e) => {
                e.preventDefault();
                const nextQuery = query.trim();
                setAppliedQuery(nextQuery);
                setPage(1);
                void loadBots(1, nextQuery, ownerFilter, statusFilter, runtimeFilter);
              }}
              className="mb-3 flex flex-wrap items-center gap-2"
            >
              <div className="relative w-64 max-w-full sm:w-72">
                <Input
                  type="text"
                  aria-label="按名称搜索 Bot"
                  placeholder="搜索 Bot 名称"
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  surface="composer"
                  controlSize="md"
                  fullWidth
                  className={`pl-3 ${query ? "pr-7" : "pr-3"}`}
                />
                {query && (
                  <button
                    type="button"
                    aria-label="清空 Bot 名称搜索"
                    onClick={() => {
                      setQuery("");
                      setAppliedQuery("");
                      setPage(1);
                      void loadBots(1, "", ownerFilter, statusFilter, runtimeFilter);
                    }}
                    className="absolute right-2 top-1/2 -translate-y-1/2 rounded p-0.5 text-fg-muted hover:bg-hover hover:text-fg"
                  >
                    <X className="h-3 w-3" />
                  </button>
                )}
              </div>
              <Select
                aria-label="按所属人筛选 Bot"
                surface="composer"
                controlSize="md"
                alignWidth="content"
                value={ownerFilter}
                onValueChange={(val) => {
                  setOwnerFilter(val);
                  setPage(1);
                  void loadBots(1, appliedQuery, val, statusFilter, runtimeFilter);
                }}
                options={ownerOptions}
              />
              <Select
                aria-label="按状态筛选 Bot"
                surface="composer"
                controlSize="md"
                alignWidth="content"
                value={statusFilter}
                onValueChange={(val) => {
                  const next = val as "" | AdminBotStatus;
                  setStatusFilter(next);
                  setPage(1);
                  void loadBots(1, appliedQuery, ownerFilter, next, runtimeFilter);
                }}
                options={[
                  { value: "", label: "全部状态" },
                  { value: "active", label: "正常" },
                  { value: "disabled", label: "已停用" }
                ]}
              />
              <Select
                aria-label="按运行状态筛选 Bot"
                surface="composer"
                controlSize="md"
                alignWidth="content"
                value={runtimeFilter}
                onValueChange={(val) => {
                  const next = val as BotRuntimeFilter;
                  setRuntimeFilter(next);
                  setPage(1);
                  void loadBots(1, appliedQuery, ownerFilter, statusFilter, next);
                }}
                options={[
                  { value: "all", label: "全部运行态" },
                  { value: "working", label: "工作中" },
                  { value: "error", label: "存在异常" }
                ]}
              />
              <Button type="submit" variant="secondary" size="md" className="px-3 py-1.5 font-normal">
                查询
              </Button>
            </form>

            {bots.length === 0 ? (
              loading ? (
                <div
                  data-testid="bots-loading-state"
                  className="py-6 text-center text-xs text-fg-muted"
                >
                  加载中...
                </div>
              ) : (
                <TableEmptyState
                  testId="bots-empty-state"
                  isFiltered={hasBotFilters}
                  emptyMessage="暂无 Bot"
                  onResetFilters={handleResetBotFilters}
                />
              )
            ) : layoutMode === "office" ? (
              <div
                data-testid="admin-bots-office-grid"
                className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-3"
              >
                {bots.map((b) => {
                  const rowBusy = botBusy.isBusy(b.id);
                  const rowConfirm = pendingConfirm?.botId === b.id ? pendingConfirm : null;
                  const rt = b.runtime;
                  const moodMeta = resolveBotMoodMeta({
                    status: b.status,
                    healthIssue: b.healthIssue,
                    runtime: rt
                  });
                  const completedCount = rt?.completedTicketCount ?? 0;
                  const deliverableCount = rt?.deliverableCount ?? 0;
                  const activeCount = (rt?.workingTicketCount ?? 0) + (rt?.queuedTicketCount ?? 0);
                  const hasAttention = b.status === "active" && (rt?.attentionTicketCount ?? 0) > 0;

                  return (
                    <div
                      key={b.id}
                      data-testid={`admin-bot-row-${b.id}`}
                      data-layout="office"
                      className={`group relative flex flex-col overflow-hidden rounded-2xl border transition ${
                        b.status === "disabled"
                          ? "border-subtle bg-sidebar/40"
                          : b.healthIssue || moodMeta.mood === "error"
                            ? "border-danger/35 bg-elevated hover:border-danger/60"
                            : hasAttention
                              ? "border-warn/40 bg-elevated hover:border-warn/70"
                              : rt?.isWorking
                                ? "border-accent/35 bg-elevated hover:border-accent/70"
                                : "border-subtle bg-elevated hover:border-accent/50"
                      }`}
                    >
                      {/* 右上角收纳管理菜单（仅管理员可见，点击不冒泡） */}
                      {canWrite && (
                        <div
                          className="absolute top-2.5 right-2.5 z-20"
                          onClick={(e) => e.stopPropagation()}
                        >
                          <DropdownButton
                            variant="secondary"
                            size="xs"
                            hideChevron
                            placement="bottom-end"
                            data-testid={`admin-bot-more-${b.id}`}
                            menuTestId={`admin-bot-more-menu-${b.id}`}
                            aria-label={`更多操作 ${b.name}`}
                            menuAriaLabel={`Bot ${b.name} 更多操作`}
                            triggerClassName="h-7 w-7 justify-center rounded-full border-subtle bg-elevated/90 px-0 backdrop-blur-xs"
                            icon={<MoreHorizontal className="h-3.5 w-3.5" />}
                            groups={[
                              {
                                id: "bot-actions",
                                items: [
                                  b.status === "active"
                                    ? {
                                        id: "disable",
                                        label: "停用 Bot",
                                        ariaLabel: `停用 Bot ${b.name}`,
                                        icon: <PowerOff className="h-3.5 w-3.5" />,
                                        tone: "danger" as const,
                                        disabled: rowBusy,
                                        onSelect: () =>
                                          setPendingConfirm({
                                            botId: b.id,
                                            action: "disable"
                                          })
                                      }
                                    : {
                                        id: "enable",
                                        label: "启用 Bot",
                                        ariaLabel: `启用 Bot ${b.name}`,
                                        icon: <Power className="h-3.5 w-3.5" />,
                                        disabled: rowBusy,
                                        onSelect: () => void handleEnable(b)
                                      },
                                  {
                                    id: "delete",
                                    label: "删除 Bot",
                                    ariaLabel: `删除 Bot ${b.name}`,
                                    icon: <Trash2 className="h-3.5 w-3.5" />,
                                    tone: "danger" as const,
                                    disabled: rowBusy,
                                    onSelect: () =>
                                      setPendingConfirm({
                                        botId: b.id,
                                        action: "delete"
                                      })
                                  }
                                ]
                              }
                            ]}
                          />
                        </div>
                      )}

                      {/* 拟人化卡通员工工位画布（点击进入员工详情） */}
                      <button
                        type="button"
                        aria-label={`查看员工 ${b.name} 详情`}
                        onClick={() => void openBotDetail(b)}
                        className="block w-full cursor-pointer text-left focus:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                      >
                        <BotEmployeeDesk
                          botId={b.id}
                          botName={b.name}
                          avatar={b.avatar}
                          status={b.status}
                          healthIssue={b.healthIssue}
                          runtime={rt}
                          variant="card"
                        />
                      </button>

                      {/* 员工名片信息区 */}
                      <div className="flex flex-1 flex-col justify-between gap-3 p-3.5 text-xs">
                        <div className="space-y-1.5">
                          <div className="flex flex-wrap items-center justify-between gap-1.5">
                            <div className="flex min-w-0 items-center gap-2">
                              <BotBadgeIcon avatar={b.avatar} />
                              <button
                                type="button"
                                onClick={() => void openBotDetail(b)}
                                className="truncate text-left text-sm font-semibold text-fg transition hover:text-accent"
                              >
                                {b.name}
                              </button>
                            </div>
                            <div className="flex shrink-0 flex-wrap items-center gap-1">
                              {b.status === "disabled" && (
                                <StatusBadge
                                  tone="neutral"
                                  label={formatAdminBotStatusLabel("disabled")}
                                />
                              )}
                              {b.status === "active" && b.healthIssue && (
                                <StatusBadge
                                  tone="danger"
                                  label={formatAdminBotHealthIssueLabel(b.healthIssue)}
                                />
                              )}
                              {hasAttention && (
                                <StatusBadge tone="warn" label="举手待确认" />
                              )}
                              {b.status === "active" && !hasAttention && rt?.isWorking && (
                                <StatusBadge tone="accent" label="工作中" />
                              )}
                              {b.status === "active" &&
                                !hasAttention &&
                                !rt?.isWorking &&
                                !b.healthIssue && (
                                  <StatusBadge tone={moodMeta.badgeTone} label={moodMeta.label} />
                                )}
                            </div>
                          </div>

                          {b.instructionsSummary && (
                            <p
                              className="line-clamp-2 text-[11px] leading-relaxed text-fg-secondary"
                              title={b.instructionsSummary}
                            >
                              {b.instructionsSummary}
                            </p>
                          )}

                          <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-fg-muted">
                            <div className="flex min-w-0 items-center gap-1.5">
                              <span className="truncate">所属人：{b.ownerDisplayName}</span>
                              <button
                                type="button"
                                aria-label={`筛选 ${b.ownerDisplayName} 的 Bot（${b.ownerBotCount}）`}
                                onClick={() => {
                                  setOwnerFilter(b.ownerUserId);
                                  setPage(1);
                                  void loadBots(1, appliedQuery, b.ownerUserId, statusFilter, runtimeFilter);
                                }}
                                className="inline-flex shrink-0 cursor-pointer items-center gap-0.5 rounded-full border border-subtle bg-sidebar px-1.5 py-0.5 text-[10px] font-medium text-accent transition hover:border-accent hover:bg-accent-soft/40"
                              >
                                <span className="font-code">{b.ownerBotCount}</span>
                                <span>只 Bot</span>
                                <ArrowUpRight className="h-2.5 w-2.5 opacity-75" aria-hidden="true" />
                              </button>
                            </div>
                            {rt?.lastActivityAt && (
                              <span className="shrink-0 text-[10px] text-fg-muted">
                                {formatDateTime(rt.lastActivityAt)}
                              </span>
                            )}
                          </div>

                          {rt?.lastError && !moodMeta.bubbleText.includes(rt.lastError) && (
                            <div
                              className="truncate rounded-lg border border-danger/25 bg-danger/10 px-2 py-1 font-code text-[11px] text-danger"
                              title={rt.lastError}
                            >
                              {rt.lastError}
                            </div>
                          )}
                        </div>

                        {/* 底部业绩微指标与进入工位详情入口 */}
                        <div className="flex items-center justify-between gap-2 border-t border-subtle pt-2.5">
                          <div className="flex flex-wrap items-center gap-2.5 text-[11px] text-fg-secondary">
                            <span
                              className="inline-flex items-center gap-1"
                              title="累计已完成任务数"
                            >
                              <CheckCircle2
                                className="h-3.5 w-3.5 text-status-success-fg"
                                aria-hidden="true"
                              />
                              <span>完成</span>
                              <span className="font-code font-medium text-fg">{completedCount}</span>
                            </span>
                            <span
                              className="inline-flex items-center gap-1"
                              title="最终交付产物数"
                            >
                              <Package className="h-3.5 w-3.5 text-fg-muted" aria-hidden="true" />
                              <span>产物</span>
                              <span className="font-code font-medium text-fg">
                                {deliverableCount}
                              </span>
                            </span>
                            {activeCount > 0 && (
                              <span
                                className="inline-flex items-center gap-1 text-accent"
                                title="进行中任务数"
                              >
                                <Activity className="h-3.5 w-3.5" aria-hidden="true" />
                                <span>进行中</span>
                                <span className="font-code font-medium">{activeCount}</span>
                              </span>
                            )}
                            {(rt?.droppedOutboxCount ?? 0) > 0 && (
                              <span
                                className="inline-flex items-center gap-1 text-danger"
                                title="消息投递丢弃数"
                              >
                                <span>投递丢弃</span>
                                <span className="font-code font-medium">
                                  {rt!.droppedOutboxCount}
                                </span>
                              </span>
                            )}
                          </div>
                          <Button
                            variant="secondary"
                            size="xs"
                            onClick={() => void openBotDetail(b)}
                            className="shrink-0 gap-1 whitespace-nowrap font-normal"
                          >
                            <span>详情</span>
                            <ArrowUpRight className="h-3 w-3" aria-hidden="true" />
                          </Button>
                        </div>

                        {canWrite && rowConfirm && (
                          <InlineBotConfirmBar
                            bot={b}
                            action={rowConfirm.action}
                            busy={rowBusy}
                            testId={`bot-${rowConfirm.action}-confirm-${b.id}`}
                            onConfirm={() => {
                              if (rowConfirm.action === "delete") {
                                void handleDelete(b);
                              } else {
                                void handleDisable(b);
                              }
                            }}
                            onCancel={() => setPendingConfirm(null)}
                          />
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            ) : (
              <div className="overflow-x-auto" data-testid="admin-bots-table-view">
                <table className="w-full text-left text-xs">
                  <thead>
                    <tr className="border-b border-subtle text-fg-muted">
                      <th className="py-2 pr-3 font-medium">Bot</th>
                      <th className="py-2 pr-3 font-medium">所属人</th>
                      <th className="py-2 pr-3 font-medium">运行与任务</th>
                      <th className="py-2 pr-3 font-medium">成果 / 产物</th>
                      <th className="py-2 pr-3 font-medium">所属人 Bot 数</th>
                      <th className="py-2 pr-4 font-medium whitespace-nowrap">创建时间</th>
                      <th className="py-2 text-right font-medium whitespace-nowrap">操作</th>
                    </tr>
                  </thead>
                  <tbody>
                    {bots.map((b) => {
                      const rowBusy = botBusy.isBusy(b.id);
                      const rowConfirm = pendingConfirm?.botId === b.id ? pendingConfirm : null;
                      const rt = b.runtime;
                      const hasRuntimeActivity =
                        rt &&
                        (rt.isWorking ||
                          rt.activeTicketCount > 0 ||
                          rt.errorTicketCount > 0 ||
                          rt.failedEffectCount > 0 ||
                          rt.droppedOutboxCount > 0 ||
                          Boolean(rt.lastError) ||
                          rt.sandboxStatus === "running" ||
                          rt.sandboxStatus === "error");
                      const hasAttention = b.status === "active" && (rt?.attentionTicketCount ?? 0) > 0;

                      return (
                        <React.Fragment key={b.id}>
                          <tr
                            data-testid={`admin-bot-row-${b.id}`}
                            data-layout="table"
                            className="border-b border-subtle last:border-b-0 hover:bg-hover/40 transition-colors"
                          >
                            <td className="py-2.5 pr-3">
                              <div className="flex flex-wrap items-center gap-2">
                                <BotBadgeIcon avatar={b.avatar} />
                                <button
                                  type="button"
                                  onClick={() => void openBotDetail(b)}
                                  className="text-left font-medium text-fg hover:text-accent hover:underline"
                                >
                                  {b.name}
                                </button>
                                {b.status === "disabled" && (
                                  <StatusBadge
                                    tone="neutral"
                                    label={formatAdminBotStatusLabel("disabled")}
                                  />
                                )}
                                {b.status === "active" && b.healthIssue && (
                                  <StatusBadge
                                    tone="danger"
                                    label={formatAdminBotHealthIssueLabel(b.healthIssue)}
                                  />
                                )}
                                {hasAttention && (
                                  <StatusBadge tone="warn" label="举手待确认" />
                                )}
                                {b.status === "active" && !hasAttention && rt?.isWorking && (
                                  <StatusBadge tone="accent" label="工作中" />
                                )}
                              </div>
                            </td>
                            <td className="max-w-[180px] py-2.5 pr-4">
                              <div className="truncate font-medium" title={b.ownerDisplayName}>
                                {b.ownerDisplayName}
                              </div>
                              <div
                                className="font-code truncate text-[11px] text-fg-muted"
                                title={b.ownerEmail}
                              >
                                {b.ownerEmail}
                              </div>
                            </td>
                            <td className="max-w-xs py-2.5 pr-3">
                              {hasRuntimeActivity && rt ? (
                                <div className="space-y-0.5">
                                  <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-fg-secondary">
                                    <span>沙箱：{formatSandboxStatusLabel(rt.sandboxStatus)}</span>
                                    {rt.routerRunning && <span className="text-accent">· Router 思考中</span>}
                                    {rt.workingTicketCount + rt.queuedTicketCount > 0 && (
                                      <span className="font-code text-accent">
                                        · 进行中 {rt.workingTicketCount + rt.queuedTicketCount}
                                      </span>
                                    )}
                                    {rt.attentionTicketCount > 0 && (
                                      <span className="font-code text-warn">
                                        · 待处理 {rt.attentionTicketCount}
                                      </span>
                                    )}
                                    {(rt.errorTicketCount > 0 || rt.failedEffectCount > 0) && (
                                      <span className="font-code text-danger">
                                        · 异常 {rt.errorTicketCount + rt.failedEffectCount}
                                      </span>
                                    )}
                                    {rt.droppedOutboxCount > 0 && (
                                      <span className="font-code text-danger">
                                        · 投递丢弃 {rt.droppedOutboxCount}
                                      </span>
                                    )}
                                  </div>
                                  {rt.lastError && (
                                    <div
                                      className="truncate font-code text-[11px] text-danger"
                                      title={rt.lastError}
                                    >
                                      {rt.lastError}
                                    </div>
                                  )}
                                </div>
                              ) : (
                                <span className="text-fg-muted">—</span>
                              )}
                            </td>
                            <td className="py-2.5 pr-3 whitespace-nowrap text-[11px] text-fg-secondary">
                              <span>完成 </span>
                              <span className="font-code font-medium text-fg">
                                {rt?.completedTicketCount ?? 0}
                              </span>
                              <span className="mx-1 text-fg-muted">·</span>
                              <span>产物 </span>
                              <span className="font-code font-medium text-fg">
                                {rt?.deliverableCount ?? 0}
                              </span>
                            </td>
                            <td className="py-2.5 pr-3">
                              <button
                                type="button"
                                aria-label={`筛选 ${b.ownerDisplayName} 的 Bot（${b.ownerBotCount}）`}
                                onClick={() => {
                                  setOwnerFilter(b.ownerUserId);
                                  setPage(1);
                                  void loadBots(1, appliedQuery, b.ownerUserId, statusFilter, runtimeFilter);
                                }}
                                className="font-code inline-flex cursor-pointer items-center gap-1 rounded-full border border-subtle bg-sidebar px-2 py-0.5 text-xs font-medium text-accent transition hover:border-accent hover:bg-accent-soft/40"
                              >
                                <span>{b.ownerBotCount}</span>
                                <ArrowUpRight className="h-3 w-3 opacity-75" aria-hidden="true" />
                              </button>
                            </td>
                            <td className="py-2.5 pr-4 whitespace-nowrap text-[11px] tabular-nums text-fg-secondary">
                              {formatDateTime(b.createdAt)}
                            </td>
                            <td className="py-2.5 text-right whitespace-nowrap">
                              <div className="inline-flex shrink-0 items-center justify-end gap-1.5 whitespace-nowrap">
                                <Button
                                  variant="secondary"
                                  size="xs"
                                  onClick={() => void openBotDetail(b)}
                                  className="shrink-0 whitespace-nowrap font-normal"
                                >
                                  详情
                                </Button>
                                {canWrite && (
                                  <>
                                    {b.status === "active" ? (
                                      <Button
                                        variant="secondary"
                                        size="xs"
                                        disabled={rowBusy}
                                        aria-label={`停用 Bot ${b.name}`}
                                        onClick={() =>
                                          setPendingConfirm({
                                            botId: b.id,
                                            action: "disable"
                                          })
                                        }
                                        className="shrink-0 gap-1 whitespace-nowrap font-normal text-danger hover:border-danger/40"
                                      >
                                        <PowerOff className="h-3 w-3" />
                                        <span>停用</span>
                                      </Button>
                                    ) : (
                                      <Button
                                        variant="secondary"
                                        size="xs"
                                        disabled={rowBusy}
                                        aria-label={`启用 Bot ${b.name}`}
                                        onClick={() => void handleEnable(b)}
                                        className="shrink-0 gap-1 whitespace-nowrap font-normal text-status-success-fg hover:text-status-success-fg"
                                      >
                                        <Power className="h-3 w-3" />
                                        <span>启用</span>
                                      </Button>
                                    )}
                                    <Button
                                      variant="danger"
                                      size="xs"
                                      disabled={rowBusy}
                                      aria-label={`删除 Bot ${b.name}`}
                                      onClick={() =>
                                        setPendingConfirm({
                                          botId: b.id,
                                          action: "delete"
                                        })
                                      }
                                      className="shrink-0 gap-1 whitespace-nowrap font-normal"
                                    >
                                      <Trash2 className="h-3 w-3" />
                                      <span>删除</span>
                                    </Button>
                                  </>
                                )}
                              </div>
                            </td>
                          </tr>
                          {canWrite && rowConfirm && (
                            <tr className="border-b border-subtle">
                              <td colSpan={7} className="py-2">
                                <InlineBotConfirmBar
                                  bot={b}
                                  action={rowConfirm.action}
                                  busy={rowBusy}
                                  testId={`bot-${rowConfirm.action}-confirm-${b.id}`}
                                  onConfirm={() => {
                                    if (rowConfirm.action === "delete") {
                                      void handleDelete(b);
                                    } else {
                                      void handleDisable(b);
                                    }
                                  }}
                                  onCancel={() => setPendingConfirm(null)}
                                />
                              </td>
                            </tr>
                          )}
                        </React.Fragment>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}

            <TablePagination
              testId="bots-pagination"
              page={page}
              pageSize={BOT_PAGE_SIZE}
              total={total}
              itemCount={bots.length}
              loading={loading}
              onPageChange={(nextPage) => {
                setPage(nextPage);
                void loadBots(nextPage, appliedQuery, ownerFilter, statusFilter, runtimeFilter);
              }}
            />
          </PanelCard>

          {fallbackProfile && (
            <PanelCard
              data-testid="admin-bot-profile-panel"
              title={`Bot 资料 · ${fallbackProfile.name}`}
              actions={
                <button
                  type="button"
                  onClick={() => setFallbackProfile(null)}
                  className="rounded-lg px-2.5 py-1 text-xs hover:bg-hover"
                >
                  关闭
                </button>
              }
            >
              <div className="space-y-3 text-xs">
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
                  <div>
                    <div className="text-[11px] text-fg-muted">所属人</div>
                    <div className="mt-1 font-medium text-fg">{fallbackProfile.ownerDisplayName}</div>
                  </div>
                  <div>
                    <div className="text-[11px] text-fg-muted">创建时间</div>
                    <div className="mt-1 text-fg-secondary">{formatDateTime(fallbackProfile.createdAt)}</div>
                  </div>
                </div>
                {fallbackProfile.instructions?.trim() && (
                  <div data-testid="admin-bot-profile-instructions">
                    <div className="text-[11px] text-fg-muted">职责</div>
                    <div className="mt-1 whitespace-pre-wrap rounded-xl border border-subtle bg-sidebar px-3 py-2.5 text-xs leading-relaxed text-fg">
                      {fallbackProfile.instructions.trim()}
                    </div>
                  </div>
                )}
              </div>
            </PanelCard>
          )}
        </>
      )}

      {/* 视角二：跨 Bot 全部任务与异常 */}
      {viewMode === "tickets" && (
        <div className="space-y-4" data-testid="admin-bot-tickets-view">
          {ticketsError && (
            <div role="alert" className="rounded-xl bg-danger/10 px-3 py-2 text-xs text-danger">
              {ticketsError}
            </div>
          )}

          <PanelCard title={formatPaginatedTitle("全部任务工单", ticketsTotal)}>
            <form
              onSubmit={(e) => {
                e.preventDefault();
                const nextQuery = ticketQuery.trim();
                setAppliedTicketQuery(nextQuery);
                setTicketsPage(1);
                void loadTickets(1, nextQuery, ticketBotFilter, ticketStateGroup);
              }}
              className="mb-3 flex flex-wrap items-center gap-2"
            >
              <div className="relative w-64 max-w-full sm:w-72">
                <Input
                  type="text"
                  aria-label="搜索任务标题、Bot 或报错"
                  placeholder="搜索任务标题、Bot 或报错"
                  value={ticketQuery}
                  onChange={(e) => setTicketQuery(e.target.value)}
                  surface="composer"
                  controlSize="md"
                  fullWidth
                  className={`pl-3 ${ticketQuery ? "pr-7" : "pr-3"}`}
                />
                {ticketQuery && (
                  <button
                    type="button"
                    aria-label="清空任务搜索"
                    onClick={() => {
                      setTicketQuery("");
                      setAppliedTicketQuery("");
                      setTicketsPage(1);
                      void loadTickets(1, "", ticketBotFilter, ticketStateGroup);
                    }}
                    className="absolute right-2 top-1/2 -translate-y-1/2 rounded p-0.5 text-fg-muted hover:bg-hover hover:text-fg"
                  >
                    <X className="h-3 w-3" />
                  </button>
                )}
              </div>
              <Select
                aria-label="按 Bot 筛选任务"
                surface="composer"
                controlSize="md"
                alignWidth="content"
                value={ticketBotFilter}
                onValueChange={(val) => {
                  setTicketBotFilter(val);
                  setTicketsPage(1);
                  void loadTickets(1, appliedTicketQuery, val, ticketStateGroup);
                }}
                options={botFilterOptions}
              />
              <Select
                aria-label="按任务状态分组筛选"
                surface="composer"
                controlSize="md"
                alignWidth="content"
                value={ticketStateGroup}
                onValueChange={(val) => {
                  const next = val as TicketStateGroup;
                  setTicketStateGroup(next);
                  setTicketsPage(1);
                  void loadTickets(1, appliedTicketQuery, ticketBotFilter, next);
                }}
                options={[
                  { value: "all", label: "全部状态" },
                  { value: "active", label: "进行中" },
                  { value: "attention", label: "待你回答 / 待验收" },
                  { value: "error", label: "异常 / 失败" },
                  { value: "ended", label: "已结束" }
                ]}
              />
              <Button type="submit" variant="secondary" size="md" className="px-3 py-1.5 font-normal">
                查询
              </Button>
            </form>

            {tickets.length === 0 ? (
              ticketsLoading || !hasLoadedTickets ? (
                <div
                  data-testid="bot-tickets-loading-state"
                  className="py-6 text-center text-xs text-fg-muted"
                >
                  加载中...
                </div>
              ) : (
                <TableEmptyState
                  testId="bot-tickets-empty-state"
                  isFiltered={hasTicketFilters}
                  emptyMessage="暂无任务工单"
                  onResetFilters={handleResetTicketFilters}
                />
              )
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left text-xs">
                  <thead>
                    <tr className="border-b border-subtle text-fg-muted">
                      <th className="py-2 pr-3 font-medium">任务</th>
                      <th className="py-2 pr-3 font-medium">所属 Bot</th>
                      <th className="py-2 pr-3 font-medium">状态</th>
                      <th className="py-2 pr-3 font-medium">进展 / 报错</th>
                      <th className="py-2 pr-4 font-medium whitespace-nowrap">更新时间</th>
                      <th className="py-2 text-right font-medium whitespace-nowrap">操作</th>
                    </tr>
                  </thead>
                  <tbody>
                    {tickets.map((t) => {
                      const rowBusy = botBusy.isBusy(`ticket:${t.ticketId}`);
                      return (
                        <tr
                          key={`${t.botId}:${t.ticketId}`}
                          data-testid={`admin-ticket-row-${t.ticketId}`}
                          className="border-b border-subtle last:border-b-0 hover:bg-hover/40 transition-colors"
                        >
                          <td className="py-2.5 pr-3">
                            <button
                              type="button"
                              onClick={() => void openTicketDetail(t.botId, t.ticketId)}
                              className="text-left font-medium text-fg hover:text-accent hover:underline"
                            >
                              {t.title}
                            </button>
                            <div className="font-code text-[11px] text-fg-muted">
                              {t.shortName} · 第 {t.assignmentCount} 轮
                            </div>
                          </td>
                          <td className="py-2.5 pr-3">
                            <button
                              type="button"
                              onClick={() =>
                                void openBotDetail(
                                  { id: t.botId, name: t.botName },
                                  { tab: "activity", ticketId: t.ticketId }
                                )
                              }
                              className="text-left font-medium text-fg hover:text-accent hover:underline"
                            >
                              {t.botName}
                            </button>
                            <div className="text-[11px] text-fg-muted">{t.botOwnerDisplayName}</div>
                          </td>
                          <td className="py-2.5 pr-3">
                            <StatusBadge
                              tone={getBotTicketStateTone(t.state)}
                              label={formatBotTicketStateLabel(t.state)}
                            />
                          </td>
                          <td className="max-w-xs py-2.5 pr-3">
                            {t.deliveryError ? (
                              <div
                                className="truncate font-code text-[11px] text-danger"
                                title={t.deliveryError.error}
                              >
                                {t.deliveryError.error}
                              </div>
                            ) : t.attention ? (
                              <div className="truncate text-warn" title={t.attention.question}>
                                {t.attention.question}
                              </div>
                            ) : t.preview ? (
                              <div className="truncate text-fg-secondary" title={t.preview}>
                                {t.preview}
                              </div>
                            ) : (
                              <span className="text-fg-muted">—</span>
                            )}
                          </td>
                          <td className="whitespace-nowrap py-2.5 pr-4 text-[11px] tabular-nums text-fg-secondary">
                            {formatDateTime(t.updatedAt)}
                          </td>
                          <td className="py-2.5 text-right whitespace-nowrap">
                            <div className="inline-flex shrink-0 items-center justify-end gap-1.5 whitespace-nowrap">
                              <Button
                                variant="secondary"
                                size="xs"
                                onClick={() => void openTicketDetail(t.botId, t.ticketId)}
                                className="shrink-0 whitespace-nowrap font-normal"
                              >
                                排查
                              </Button>
                              {canWrite && !t.ended && (
                                <Button
                                  variant="secondary"
                                  size="xs"
                                  disabled={rowBusy}
                                  aria-label={`停止任务 ${t.title}`}
                                  onClick={() => requestStopTicketConfirm(t)}
                                  className="shrink-0 gap-1 whitespace-nowrap font-normal text-status-warn-fg"
                                >
                                  <StopCircle className="h-3 w-3" />
                                  <span>停止</span>
                                </Button>
                              )}
                              {canWrite && t.canRetry && t.botStatus === "active" && (
                                <Button
                                  variant="secondary"
                                  size="xs"
                                  disabled={rowBusy}
                                  aria-label={`重试任务 ${t.title}`}
                                  onClick={() => void handleRetryTicket(t)}
                                  className="shrink-0 gap-1 whitespace-nowrap font-normal text-accent"
                                >
                                  <RotateCcw className="h-3 w-3" />
                                  <span>重试</span>
                                </Button>
                              )}
                            </div>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}

            <TablePagination
              testId="bot-tickets-pagination"
              page={ticketsPage}
              pageSize={TICKET_PAGE_SIZE}
              total={ticketsTotal}
              itemCount={tickets.length}
              loading={ticketsLoading}
              onPageChange={(nextPage) => {
                setTicketsPage(nextPage);
                void loadTickets(nextPage, appliedTicketQuery, ticketBotFilter, ticketStateGroup);
              }}
            />
          </PanelCard>

          <BotTicketDetailPanel
            detail={selectedTicketDetail}
            loading={ticketDetailLoading}
            canWrite={canWrite}
            busy={
              selectedTicketDetail
                ? botBusy.isBusy(`ticket:${selectedTicketDetail.ticketId}`)
                : false
            }
            onClose={() => {
              if (!dangerConfirm) setSelectedTicketDetail(null);
            }}
            onStop={(t) => requestStopTicketConfirm(t)}
            onRetry={(t) => void handleRetryTicket(t)}
            onRetryEffect={(e) => void handleRetryEffectFromTicket(e)}
            onDiscardEffect={(e) => requestDiscardEffectConfirm(e)}
          />

          <BotActionConfirmModal
            confirm={dangerConfirm}
            busy={dangerConfirm ? botBusy.isBusy(dangerConfirm.busyKey) : false}
            onClose={() => setDangerConfirm(null)}
          />
        </div>
      )}
    </div>
  );
};
