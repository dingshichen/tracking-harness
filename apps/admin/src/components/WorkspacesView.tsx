import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  Activity,
  ArrowUpCircle,
  Check,
  Copy,
  Filter,
  MoreHorizontal,
  RefreshCw,
  RotateCcw,
  Square,
  Trash2,
  X
} from "lucide-react";
import type {
  BrowserPoolStatusSummary,
  CloudSessionSpaceSummary,
  ControlPlaneLifecycleStatus,
  SandboxRolloutSummary
} from "@tracking-harness/protocol";
import { Button, DropdownButton, Input, Select } from "@tracking-harness/ui/primitives";
import type { AdminControlCenterClient } from "../api/admin-client.js";
import {
  formatBrowserScopeKindLabel,
  formatBrowserSlotStatusLabel,
  formatBusyReasonLabel,
  formatSandboxStatusLabel,
  formatSessionStatusLabel,
  formatUpgradeStateLabel
} from "../utils/labels.js";
import {
  AdminModal,
  InlineConfirmAction,
  PanelCard,
  StatusBadge,
  TableEmptyState,
  TablePagination,
  formatDateTime,
  formatPaginatedTitle,
  normalizePaginatedResult,
  useBusyGuard
} from "./AdminPrimitives.js";
import { useAdminToast } from "./AdminToast.js";

function shortImageDigest(digest: string | null | undefined): string {
  if (!digest) return "—";
  const cleaned = digest.replace(/^sha256:/, "");
  return cleaned.length > 12 ? cleaned.slice(0, 12) : cleaned;
}

function shortSessionId(sessionId: string): string {
  if (sessionId.length <= 16) return sessionId;
  return `${sessionId.slice(0, 12)}…`;
}

const SPACES_PAGE_SIZE = 20;

type UpgradeFilter = "all" | "current" | "pending" | "upgrading" | "failed";
type SpaceStatusFilter = "all" | "running" | "stopped" | "starting" | "error";

/**
 * 会话空间与沙箱容器生命周期管理视图：支持检索筛选、镜像平滑升级状态追踪、停止/重启/删除及运行数据巡检。
 * @author ding.shichen
 */
export const WorkspacesView: React.FC<{
  client: AdminControlCenterClient;
  canWrite: boolean;
  onInspectRuntime: (sessionId: string) => void;
  initialStatusFilter?: SpaceStatusFilter;
  resetVersion?: number;
}> = ({ client, canWrite, onInspectRuntime, initialStatusFilter = "all", resetVersion = 0 }) => {
  const [spaces, setSpaces] = useState<CloudSessionSpaceSummary[]>([]);
  const [spacesTotal, setSpacesTotal] = useState<number | null>(null);
  const [isServerPaginated, setIsServerPaginated] = useState(false);
  const [spacesLoaded, setSpacesLoaded] = useState(false);
  const [spacesLoading, setSpacesLoading] = useState(false);
  const [page, setPage] = useState(1);
  const spacesReqSeqRef = useRef(0);
  const [rollout, setRollout] = useState<SandboxRolloutSummary | null>(null);
  const [controlPlane, setControlPlane] = useState<ControlPlaneLifecycleStatus | null>(null);
  const [browserPool, setBrowserPool] = useState<BrowserPoolStatusSummary | null>(null);
  const [browserPoolError, setBrowserPoolError] = useState<string | null>(null);
  const [reapingPool, setReapingPool] = useState(false);
  const [confirmReapPool, setConfirmReapPool] = useState(false);
  const [confirmReleaseSlotId, setConfirmReleaseSlotId] = useState<string | null>(null);
  const [rollingOut, setRollingOut] = useState(false);
  const [confirmRolloutOpen, setConfirmRolloutOpen] = useState(false);
  const [confirmPowerAction, setConfirmPowerAction] = useState<{
    space: CloudSessionSpaceSummary;
    action: "stop" | "restart";
  } | null>(null);
  const [loading, setLoading] = useState(true);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState("");
  const [appliedSearchQuery, setAppliedSearchQuery] = useState("");
  const [statusFilter, setStatusFilter] = useState<SpaceStatusFilter>(initialStatusFilter);
  const [upgradeFilter, setUpgradeFilter] = useState<UpgradeFilter>("all");
  const lastResetVersionRef = useRef(resetVersion);
  const spaceBusy = useBusyGuard();
  const [error, setError] = useState<string | null>(null);
  const toast = useAdminToast();

  const loadSpacesPage = async (
    nextPage = page,
    nextQuery = appliedSearchQuery,
    nextStatus: SpaceStatusFilter = statusFilter,
    nextUpgrade: UpgradeFilter = upgradeFilter
  ) => {
    const seq = ++spacesReqSeqRef.current;
    setSpacesLoading(true);
    setError(null);
    try {
      const res =
        typeof client.listSessionSpacesPage === "function"
          ? await client.listSessionSpacesPage({
              limit: SPACES_PAGE_SIZE,
              offset: (nextPage - 1) * SPACES_PAGE_SIZE,
              ...(nextQuery.trim() ? { query: nextQuery.trim() } : {}),
              ...(nextStatus !== "all" ? { spaceStatus: nextStatus } : {}),
              ...(nextUpgrade !== "all" ? { upgradeState: nextUpgrade } : {})
            })
          : await client.listSessionSpaces();
      if (seq !== spacesReqSeqRef.current) return;
      const serverPaginated = !Array.isArray(res);
      const normalized = normalizePaginatedResult(res);
      if (
        serverPaginated &&
        normalized.items.length === 0 &&
        nextPage > 1 &&
        typeof normalized.total === "number" &&
        normalized.total > 0
      ) {
        const lastPage = Math.max(1, Math.ceil(normalized.total / SPACES_PAGE_SIZE));
        const fallbackPage = Math.min(lastPage, nextPage - 1);
        setPage(fallbackPage);
        await loadSpacesPage(fallbackPage, nextQuery, nextStatus, nextUpgrade);
        return;
      }
      setIsServerPaginated(serverPaginated);
      setSpaces(normalized.items);
      setSpacesTotal(normalized.total);
    } catch (err) {
      if (seq !== spacesReqSeqRef.current) return;
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (seq === spacesReqSeqRef.current) {
        setSpacesLoading(false);
        setSpacesLoaded(true);
      }
    }
  };

  const load = async (
    nextPage = page,
    nextQuery = appliedSearchQuery,
    nextStatus: SpaceStatusFilter = statusFilter,
    nextUpgrade: UpgradeFilter = upgradeFilter
  ) => {
    setLoading(true);
    setError(null);
    const rolloutPromise =
      typeof client.getSandboxRolloutStatus === "function"
        ? client.getSandboxRolloutStatus().catch(() => null)
        : Promise.resolve(null);
    void rolloutPromise.then((rolloutInfo) => {
      if (rolloutInfo) {
        setRollout(rolloutInfo.rollout);
        setControlPlane(rolloutInfo.controlPlane);
      }
    });
    if (typeof client.getBrowserPoolStatus === "function") {
      setBrowserPoolError(null);
      void client
        .getBrowserPoolStatus()
        .then((pool) => {
          setBrowserPool(pool);
          setBrowserPoolError(null);
        })
        .catch((err) => {
          setBrowserPoolError(err instanceof Error ? err.message : String(err));
        });
    }
    try {
      await loadSpacesPage(nextPage, nextQuery, nextStatus, nextUpgrade);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (resetVersion === lastResetVersionRef.current) return;
    lastResetVersionRef.current = resetVersion;
    setSearchQuery("");
    setAppliedSearchQuery("");
    setStatusFilter(initialStatusFilter);
    setUpgradeFilter("all");
    setPage(1);
    void load(1, "", initialStatusFilter, "all");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [resetVersion, initialStatusFilter]);

  useEffect(() => {
    if (!confirmDeleteId) return;
    if (spaceBusy.isBusy(confirmDeleteId)) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        setConfirmDeleteId(null);
      }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [confirmDeleteId, spaceBusy]);

  const act = async (
    id: string,
    action: () => Promise<unknown>,
    successMessage: string,
    clearConfirm = false
  ) => {
    if (!canWrite) return;
    await spaceBusy.run(id, async () => {
      setError(null);
      try {
        await action();
        if (clearConfirm) {
          setConfirmDeleteId((prev) => (prev === id ? null : prev));
        }
        await load();
        toast.success(successMessage);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        toast.error(msg);
      }
    });
  };

  const handleTriggerRollout = async () => {
    if (!canWrite || typeof client.triggerSandboxRollout !== "function" || rollingOut) return;
    setRollingOut(true);
    setError(null);
    try {
      const summary = await client.triggerSandboxRollout();
      setRollout(summary);
      if (summary.pendingBusyCount > 0) {
        toast.info(
          `已平滑升级 ${summary.upgradedCount} 个空闲空间；${summary.pendingBusyCount} 个忙碌空间已排入队列，空闲后自动升级。`
        );
      } else {
        toast.success(`平滑滚动升级已完成，本次更新 ${summary.upgradedCount} 个空间。`);
      }
      await load();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      toast.error(msg);
    } finally {
      setRollingOut(false);
    }
  };

  const handleUpgradeSingle = async (sessionId: string) => {
    if (!canWrite || typeof client.upgradeSessionSpace !== "function") return;
    await spaceBusy.run(sessionId, async () => {
      setError(null);
      try {
        const res = await client.upgradeSessionSpace(sessionId);
        if (res.outcome === "upgraded") {
          toast.success("该会话空间已完成平滑升级。");
        } else if (res.outcome === "queued_pending") {
          toast.info("该会话空间正在工作中，已排入空闲升级队列，不会中断当前任务。");
        } else if (res.outcome === "already_current") {
          toast.info("该会话空间已是最新镜像版本。");
        } else if (res.error) {
          toast.error(res.error);
        }
        await load();
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        toast.error(msg);
      }
    });
  };

  const handleCopySessionId = async (sessionId: string) => {
    try {
      if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(sessionId);
      }
      setCopiedId(sessionId);
      toast.success("已复制空间 ID");
      window.setTimeout(() => {
        setCopiedId((prev) => (prev === sessionId ? null : prev));
      }, 1500);
    } catch {
      toast.error("复制失败");
    }
  };

  const sessionPendingOutdatedCount =
    (rollout?.pendingBusyCount ?? 0) + (rollout?.stoppedOutdatedCount ?? 0);
  const botSpacesOutdatedCount = rollout?.botSpacesOutdatedCount ?? 0;
  const totalRolloutCandidates =
    sessionPendingOutdatedCount + botSpacesOutdatedCount + (rollout?.failedCount ?? 0);

  const inFlightTotal = controlPlane
    ? controlPlane.inFlightLlmStreams + controlPlane.inFlightBotRuns
    : 0;

  const filteredSpaces = useMemo(() => {
    const kw = appliedSearchQuery.trim().toLowerCase();
    return spaces.filter((sp) => {
      if (statusFilter !== "all" && sp.spaceStatus !== statusFilter) {
        return false;
      }
      const spUpgrade = sp.upgradeState ?? "current";
      if (upgradeFilter !== "all" && spUpgrade !== upgradeFilter) {
        return false;
      }
      if (!kw) return true;
      const haystack = [
        sp.title,
        sp.sessionId,
        sp.ownerDisplayName ?? "",
        sp.ownerEmail ?? "",
        sp.ownerUserId
      ]
        .join(" ")
        .toLowerCase();
      return haystack.includes(kw);
    });
  }, [spaces, appliedSearchQuery, statusFilter, upgradeFilter]);

  const displayedSpaces = isServerPaginated ? spaces : filteredSpaces;
  const hasActiveFilter =
    Boolean(appliedSearchQuery.trim()) || statusFilter !== "all" || upgradeFilter !== "all";
  const spacesPanelTitle = formatPaginatedTitle(
    "全部会话空间",
    isServerPaginated ? spacesTotal : filteredSpaces.length
  );

  const toggleUpgradeFilter = (target: UpgradeFilter) => {
    const next = upgradeFilter === target ? "all" : target;
    setUpgradeFilter(next);
    setPage(1);
    void loadSpacesPage(1, appliedSearchQuery, statusFilter, next);
  };

  return (
    <div className="space-y-4" data-testid="admin-workspaces-view">
      <div className="flex items-center justify-between gap-3">
        <h1 className="font-editorial text-xl font-semibold">会话空间</h1>
        <div className="flex items-center gap-2">
          {canWrite && typeof client.triggerSandboxRollout === "function" && (
            <Button
              variant="secondary"
              size="md"
              disabled={rollingOut || loading || (Boolean(rollout) && totalRolloutCandidates === 0)}
              loading={rollingOut}
              data-testid="admin-sandbox-rollout-btn"
              onClick={() => setConfirmRolloutOpen(true)}
              className="px-3 py-1.5 font-normal whitespace-nowrap"
            >
              <ArrowUpCircle className="h-3.5 w-3.5" />
              <span>平滑滚动升级</span>
            </Button>
          )}
          <Button
            variant="secondary"
            size="md"
            onClick={() => void load()}
            className="px-3 py-1.5 font-normal"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
            <span>刷新</span>
          </Button>
        </div>
      </div>

      {rollout && (
        <div
          data-testid="admin-rollout-summary"
          className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-subtle bg-elevated px-4 py-2.5 text-xs"
        >
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-fg-secondary">
              目标镜像：
              <span className="font-code text-fg">
                {rollout.targetImage} ({shortImageDigest(rollout.targetImageId)})
              </span>
            </span>
            <button
              type="button"
              aria-pressed={upgradeFilter === "current"}
              data-testid="rollout-filter-current"
              onClick={() => toggleUpgradeFilter("current")}
              className={`inline-flex cursor-pointer items-center gap-1.5 rounded-lg border px-2.5 py-1 text-[11px] font-medium transition ${
                upgradeFilter === "current"
                  ? "border-accent bg-accent-soft text-accent"
                  : "border-strong/60 bg-elevated text-status-success-fg hover:border-accent/60 hover:bg-hover"
              }`}
            >
              {upgradeFilter === "current" ? (
                <Check className="h-3 w-3 shrink-0" aria-hidden="true" />
              ) : (
                <Filter className="h-3 w-3 shrink-0 opacity-75" aria-hidden="true" />
              )}
              <span>最新 {rollout.currentCount}</span>
            </button>
            {sessionPendingOutdatedCount > 0 && (
              <button
                type="button"
                aria-pressed={upgradeFilter === "pending"}
                data-testid="rollout-filter-pending"
                onClick={() => toggleUpgradeFilter("pending")}
                className={`inline-flex cursor-pointer items-center gap-1.5 rounded-lg border px-2.5 py-1 text-[11px] font-medium transition ${
                  upgradeFilter === "pending"
                    ? "border-accent bg-accent-soft text-accent"
                    : "border-strong/60 bg-elevated text-status-warn-fg hover:border-accent/60 hover:bg-hover"
                }`}
              >
                {upgradeFilter === "pending" ? (
                  <Check className="h-3 w-3 shrink-0" aria-hidden="true" />
                ) : (
                  <Filter className="h-3 w-3 shrink-0 opacity-75" aria-hidden="true" />
                )}
                <span>待升级 {sessionPendingOutdatedCount}</span>
              </button>
            )}
            {botSpacesOutdatedCount > 0 && (
              <span
                data-testid="rollout-bot-outdated-hint"
                className="text-[11px] text-fg-muted"
              >
                另有 {botSpacesOutdatedCount} 个 Bot 空间待升级
              </span>
            )}
            {rollout.upgradingCount > 0 && (
              <button
                type="button"
                aria-pressed={upgradeFilter === "upgrading"}
                data-testid="rollout-filter-upgrading"
                onClick={() => toggleUpgradeFilter("upgrading")}
                className={`inline-flex cursor-pointer items-center gap-1.5 rounded-lg border px-2.5 py-1 text-[11px] font-medium transition ${
                  upgradeFilter === "upgrading"
                    ? "border-accent bg-accent-soft text-accent"
                    : "border-strong/60 bg-elevated text-status-accent-fg hover:border-accent/60 hover:bg-hover"
                }`}
              >
                {upgradeFilter === "upgrading" ? (
                  <Check className="h-3 w-3 shrink-0" aria-hidden="true" />
                ) : (
                  <Filter className="h-3 w-3 shrink-0 opacity-75" aria-hidden="true" />
                )}
                <span>升级中 {rollout.upgradingCount}</span>
              </button>
            )}
            {rollout.failedCount > 0 && (
              <button
                type="button"
                aria-pressed={upgradeFilter === "failed"}
                data-testid="rollout-filter-failed"
                onClick={() => toggleUpgradeFilter("failed")}
                className={`inline-flex cursor-pointer items-center gap-1.5 rounded-lg border px-2.5 py-1 text-[11px] font-medium transition ${
                  upgradeFilter === "failed"
                    ? "border-accent bg-accent-soft text-accent"
                    : "border-strong/60 bg-elevated text-danger hover:border-accent/60 hover:bg-hover"
                }`}
              >
                {upgradeFilter === "failed" ? (
                  <Check className="h-3 w-3 shrink-0" aria-hidden="true" />
                ) : (
                  <Filter className="h-3 w-3 shrink-0 opacity-75" aria-hidden="true" />
                )}
                <span>失败 {rollout.failedCount}</span>
              </button>
            )}
          </div>
          {controlPlane && inFlightTotal > 0 && (
            <div className="text-[11px] text-fg-muted">
              当前活跃任务：{inFlightTotal}
            </div>
          )}
        </div>
      )}

      {error && (
        <div role="alert" className="rounded-xl bg-danger/10 px-3 py-2 text-xs text-danger">
          {error}
        </div>
      )}

      <PanelCard title={spacesPanelTitle}>
        <form
          onSubmit={(e) => {
            e.preventDefault();
            setAppliedSearchQuery(searchQuery);
            setPage(1);
            void loadSpacesPage(1, searchQuery, statusFilter, upgradeFilter);
          }}
          className="mb-3 flex flex-wrap items-center gap-2"
        >
          <div className="relative w-64 max-w-full sm:w-72">
            <Input
              type="text"
              aria-label="搜索会话空间标题或成员"
              placeholder="搜索空间标题、成员姓名或邮箱"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              surface="composer"
              controlSize="md"
              fullWidth
              className={`pl-3 ${searchQuery ? "pr-7" : "pr-3"}`}
            />
            {searchQuery && (
              <button
                type="button"
                aria-label="清空会话空间搜索"
                onClick={() => {
                  setSearchQuery("");
                  setAppliedSearchQuery("");
                  setPage(1);
                  void loadSpacesPage(1, "", statusFilter, upgradeFilter);
                }}
                className="absolute right-2 top-1/2 -translate-y-1/2 rounded p-0.5 text-fg-muted hover:bg-hover hover:text-fg"
              >
                <X className="h-3 w-3" />
              </button>
            )}
          </div>
          <Select
            aria-label="按空间状态筛选"
            surface="composer"
            controlSize="md"
            alignWidth="content"
            value={statusFilter}
            onValueChange={(val) => {
              const next = val as SpaceStatusFilter;
              setStatusFilter(next);
              setPage(1);
              void loadSpacesPage(1, appliedSearchQuery, next, upgradeFilter);
            }}
            options={[
              { value: "all", label: "全部空间状态" },
              { value: "running", label: "运行中" },
              { value: "stopped", label: "已停止" },
              { value: "starting", label: "启动中" },
              { value: "error", label: "异常" }
            ]}
          />
          {!rollout && (
            <Select
              aria-label="按镜像状态筛选"
              surface="composer"
              controlSize="md"
              alignWidth="content"
              value={upgradeFilter}
              onValueChange={(val) => {
                const next = val as UpgradeFilter;
                setUpgradeFilter(next);
                setPage(1);
                void loadSpacesPage(1, appliedSearchQuery, statusFilter, next);
              }}
              options={[
                { value: "all", label: "全部镜像状态" },
                { value: "current", label: "最新" },
                { value: "pending", label: "待升级" },
                { value: "upgrading", label: "升级中" },
                { value: "failed", label: "升级失败" }
              ]}
            />
          )}
          <Button type="submit" variant="secondary" size="md" className="px-3 py-1.5 font-normal">
            查询
          </Button>
        </form>

        {!spacesLoaded && (loading || spacesLoading) ? (
          <div
            data-testid="admin-workspaces-loading"
            className="py-6 text-center text-xs text-fg-muted"
          >
            加载中...
          </div>
        ) : displayedSpaces.length === 0 ? (
          <TableEmptyState
            testId={hasActiveFilter ? "admin-workspaces-filtered-empty" : "admin-workspaces-empty"}
            isFiltered={hasActiveFilter}
            emptyMessage="暂无会话空间"
            onResetFilters={() => {
              setSearchQuery("");
              setAppliedSearchQuery("");
              setStatusFilter("all");
              setUpgradeFilter("all");
              setPage(1);
              void loadSpacesPage(1, "", "all", "all");
            }}
          />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead>
                <tr className="text-fg-muted border-b border-subtle">
                  <th className="py-2 pr-3 font-medium">会话标题</th>
                  <th className="py-2 pr-3 font-medium">所属成员</th>
                  <th className="py-2 pr-3 font-medium">空间状态</th>
                  <th className="py-2 pr-3 font-medium">镜像版本</th>
                  <th className="py-2 pr-3 font-medium">最近活跃</th>
                  <th className="py-2 text-right font-medium">运维操作</th>
                </tr>
              </thead>
              <tbody>
                {displayedSpaces.map((sp) => {
                  const busy = spaceBusy.isBusy(sp.sessionId);
                  const tone =
                    sp.spaceStatus === "running"
                      ? "success"
                      : sp.spaceStatus === "starting"
                        ? "warn"
                        : sp.spaceStatus === "error"
                          ? "danger"
                          : "neutral";
                  const upgradeTone =
                    sp.upgradeState === "failed"
                      ? "danger"
                      : sp.upgradeState === "upgrading"
                        ? "accent"
                        : sp.upgradeState === "pending"
                          ? "warn"
                          : "success";
                  const busyLabels = Array.from(
                    new Set((sp.busyReasons ?? []).map(formatBusyReasonLabel))
                  );
                  const needsAttentionSessionStatus =
                    sp.sessionStatus === "awaiting_approval" ||
                    sp.sessionStatus === "awaiting_clarification" ||
                    sp.sessionStatus === "awaiting_takeover" ||
                    sp.sessionStatus === "error";
                  const needsUpgrade =
                    sp.upgradeState === "pending" || sp.upgradeState === "failed";
                  const isConfirmingDelete = confirmDeleteId === sp.sessionId;

                  const moreItems = [
                    ...(needsUpgrade && typeof client.upgradeSessionSpace === "function"
                      ? [
                          {
                            id: "upgrade",
                            label: "平滑升级",
                            icon: <ArrowUpCircle className="h-3.5 w-3.5" />,
                            disabled: busy,
                            testId: `admin-workspace-upgrade-${sp.sessionId}`,
                            onSelect: () => void handleUpgradeSingle(sp.sessionId)
                          }
                        ]
                      : []),
                    ...(sp.spaceStatus === "running"
                      ? [
                          {
                            id: "stop",
                            label: "停止空间",
                            icon: <Square className="h-3.5 w-3.5" />,
                            disabled: busy,
                            onSelect: () => {
                              if (busyLabels.length > 0) {
                                setConfirmPowerAction({ space: sp, action: "stop" });
                                return;
                              }
                              void act(
                                sp.sessionId,
                                () => client.stopSessionSpace(sp.sessionId),
                                `已停止会话空间「${sp.title}」`
                              );
                            }
                          }
                        ]
                      : []),
                    {
                      id: "restart",
                      label: "重启空间",
                      icon: <RotateCcw className="h-3.5 w-3.5" />,
                      disabled: busy,
                      onSelect: () => {
                        if (busyLabels.length > 0) {
                          setConfirmPowerAction({ space: sp, action: "restart" });
                          return;
                        }
                        void act(
                          sp.sessionId,
                          () => client.restartSessionSpace(sp.sessionId),
                          `已重启会话空间「${sp.title}」`
                        );
                      }
                    }
                  ];

                  return (
                    <tr
                      key={sp.sessionId}
                      data-testid={`admin-workspace-row-${sp.sessionId}`}
                      className="border-b border-subtle last:border-b-0 hover:bg-hover/40 transition-colors"
                    >
                      <td className="py-2.5 pr-3">
                        <div className="max-w-xs truncate font-medium text-fg" title={sp.title}>
                          {sp.title}
                        </div>
                        <div className="mt-0.5 flex items-center gap-1 text-[11px] text-fg-muted">
                          <span
                            data-testid={`admin-workspace-id-${sp.sessionId}`}
                            className="font-code max-w-[160px] truncate"
                            title={sp.sessionId}
                          >
                            {shortSessionId(sp.sessionId)}
                          </span>
                          <button
                            type="button"
                            data-testid={`admin-workspace-copy-id-${sp.sessionId}`}
                            aria-label={`复制空间 ID ${sp.title}`}
                            title={`复制空间 ID：${sp.sessionId}`}
                            onClick={() => void handleCopySessionId(sp.sessionId)}
                            className="inline-flex h-6 w-6 shrink-0 cursor-pointer items-center justify-center rounded-md text-fg-muted transition hover:bg-hover hover:text-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40"
                          >
                            {copiedId === sp.sessionId ? (
                              <Check className="h-3.5 w-3.5 text-status-success-fg" />
                            ) : (
                              <Copy className="h-3.5 w-3.5" />
                            )}
                          </button>
                        </div>
                      </td>
                      <td className="max-w-[180px] py-2.5 pr-4">
                        <div
                          className="truncate font-medium text-fg"
                          title={sp.ownerDisplayName || sp.ownerUserId}
                        >
                          {sp.ownerDisplayName || sp.ownerUserId}
                        </div>
                        {sp.ownerEmail && (
                          <div
                            className="font-code truncate text-[11px] text-fg-muted"
                            title={sp.ownerEmail}
                          >
                            {sp.ownerEmail}
                          </div>
                        )}
                      </td>
                      <td className="py-2.5 pr-3">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <StatusBadge tone={tone} label={formatSandboxStatusLabel(sp.spaceStatus)} />
                          {sp.sessionStatus === "error" && sp.spaceStatus !== "error" && (
                            <StatusBadge tone="danger" label="会话异常" />
                          )}
                        </div>
                        {(busyLabels.length > 0 ||
                          (needsAttentionSessionStatus && sp.sessionStatus !== "error")) && (
                          <div
                            className={`mt-1 text-[11px] ${
                              sp.sessionStatus === "awaiting_approval" ||
                              sp.sessionStatus === "awaiting_clarification" ||
                              sp.sessionStatus === "awaiting_takeover"
                                ? "text-status-warn-fg"
                                : "text-fg-secondary"
                            }`}
                          >
                            {[
                              ...busyLabels,
                              ...(needsAttentionSessionStatus && sp.sessionStatus !== "error"
                                ? [formatSessionStatusLabel(sp.sessionStatus)]
                                : [])
                            ].join("、")}
                          </div>
                        )}
                        {sp.lastError && (
                          <div className="mt-1 max-w-xs truncate text-[11px] text-danger" title={sp.lastError}>
                            {sp.lastError}
                          </div>
                        )}
                      </td>
                      <td className="py-2.5 pr-3 whitespace-nowrap">
                        <div className="flex items-center gap-1.5">
                          <StatusBadge
                            tone={upgradeTone}
                            label={formatUpgradeStateLabel(sp.upgradeState)}
                          />
                          {sp.sandboxImageId && (
                            <span className="font-code text-[11px] text-fg-muted">
                              {shortImageDigest(sp.sandboxImageId)}
                            </span>
                          )}
                        </div>
                        {sp.upgradeError && (
                          <div
                            className="mt-1 max-w-xs truncate text-[11px] text-danger"
                            title={sp.upgradeError}
                          >
                            {sp.upgradeError}
                          </div>
                        )}
                      </td>
                      <td className="py-2.5 pr-4 whitespace-nowrap text-[11px] tabular-nums text-fg-secondary">
                        {formatDateTime(sp.lastActiveAt)}
                      </td>
                      <td className="py-2.5 text-right whitespace-nowrap">
                        {canWrite && isConfirmingDelete ? (
                          <div
                            className="inline-flex items-center justify-end gap-1.5 whitespace-nowrap"
                            data-testid={`workspace-delete-confirm-${sp.sessionId}`}
                          >
                            <Button
                              variant="dangerSolid"
                              size="xs"
                              disabled={busy}
                              aria-label={`确认删除会话空间 ${sp.title}`}
                              onClick={() =>
                                void act(
                                  sp.sessionId,
                                  () => client.deleteSessionSpace(sp.sessionId),
                                  `已删除会话空间「${sp.title}」`,
                                  true
                                )
                              }
                              className="gap-1 whitespace-nowrap"
                            >
                              <Trash2 className="h-3 w-3" />
                              <span>确认删除</span>
                            </Button>
                            <Button
                              variant="secondary"
                              size="xs"
                              disabled={busy}
                              onClick={() => setConfirmDeleteId(null)}
                              className="whitespace-nowrap font-normal"
                            >
                              取消
                            </Button>
                          </div>
                        ) : (
                          <div className="inline-flex shrink-0 items-center justify-end gap-1.5 whitespace-nowrap">
                            <Button
                              variant="secondary"
                              size="xs"
                              onClick={() => onInspectRuntime(sp.sessionId)}
                              className="shrink-0 gap-1 whitespace-nowrap font-normal"
                            >
                              <Activity className="h-3 w-3" />
                              <span>运行数据</span>
                            </Button>
                            {canWrite && (
                              <DropdownButton
                                variant="secondary"
                                size="xs"
                                hideChevron
                                disabled={busy}
                                placement="bottom-end"
                                data-testid={`admin-workspace-more-${sp.sessionId}`}
                                menuTestId={`admin-workspace-more-menu-${sp.sessionId}`}
                                aria-label={`更多操作 ${sp.title}`}
                                menuAriaLabel={`会话空间 ${sp.title} 更多操作`}
                                triggerClassName="shrink-0 gap-1 whitespace-nowrap font-normal"
                                icon={<MoreHorizontal className="h-3.5 w-3.5" />}
                                label="更多"
                                groups={[
                                  {
                                    id: "ops",
                                    items: moreItems
                                  },
                                  {
                                    id: "danger",
                                    items: [
                                      {
                                        id: "delete",
                                        label: "删除空间",
                                        ariaLabel: `删除会话空间 ${sp.title}`,
                                        icon: <Trash2 className="h-3.5 w-3.5" />,
                                        tone: "danger",
                                        disabled: busy,
                                        onSelect: () => setConfirmDeleteId(sp.sessionId)
                                      }
                                    ]
                                  }
                                ]}
                              />
                            )}
                          </div>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
        <TablePagination
          testId="workspaces-pagination"
          page={page}
          pageSize={SPACES_PAGE_SIZE}
          total={isServerPaginated ? spacesTotal : null}
          itemCount={displayedSpaces.length}
          loading={loading || spacesLoading}
          onPageChange={(nextPage) => {
            setPage(nextPage);
            void loadSpacesPage(nextPage, appliedSearchQuery, statusFilter, upgradeFilter);
          }}
        />
      </PanelCard>

      {browserPoolError && !browserPool && (
        <div
          data-testid="admin-browser-pool-error"
          className="rounded-xl bg-danger/10 px-3 py-2 text-xs text-danger"
        >
          浏览器池状态加载失败：{browserPoolError}
        </div>
      )}

      {browserPool && (() => {
        const poolRuntimeCounts = [
          browserPool.leasedSlots > 0 ? `使用中 ${browserPool.leasedSlots}` : null,
          browserPool.idleSlots > 0 ? `空闲 ${browserPool.idleSlots}` : null
        ].filter((item): item is string => Boolean(item));
        return (
        <PanelCard
          data-testid="admin-browser-pool-card"
          header={
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-sm font-semibold text-fg">
                  弹性浏览器池 ({browserPool.leasedSlots + browserPool.takeoverSlots}/{browserPool.orgMaxSlots})
                </span>
                {poolRuntimeCounts.length > 0 && (
                  <span
                    data-testid="browser-pool-counts"
                    className="text-[11px] text-fg-muted"
                  >
                    {poolRuntimeCounts.join(" · ")}
                  </span>
                )}
                {!browserPool.enabled && <StatusBadge tone="neutral" label="未启用" />}
                {browserPool.takeoverSlots > 0 && (
                  <StatusBadge tone="warn" label={`人工接管中 ${browserPool.takeoverSlots}`} />
                )}
                {browserPool.errorSlots > 0 && (
                  <StatusBadge tone="danger" label={`异常 ${browserPool.errorSlots}`} />
                )}
              </div>
              {canWrite && (
                <InlineConfirmAction
                  confirming={confirmReapPool}
                  busy={reapingPool}
                  disabled={!browserPool.enabled || browserPool.slots.length === 0}
                  triggerVariant={
                    browserPool.enabled && browserPool.errorSlots > 0 ? "danger" : "secondary"
                  }
                  triggerLabel="清理过期租约"
                  triggerAriaLabel="清理过期租约"
                  triggerIcon={<RefreshCw className="h-3 w-3" aria-hidden="true" />}
                  confirmLabel="确认清理"
                  confirmAriaLabel="确认清理过期租约"
                  testId="browser-pool-reap-btn"
                  triggerTestId="browser-pool-reap-btn"
                  onRequestConfirm={() => setConfirmReapPool(true)}
                  onCancel={() => setConfirmReapPool(false)}
                  onConfirm={() => {
                    if (typeof client.reapBrowserPool !== "function") return;
                    void (async () => {
                      setReapingPool(true);
                      try {
                        const res = await client.reapBrowserPool();
                        setConfirmReapPool(false);
                        toast.success(`已回收 ${res.reaped} 个过期浏览器租约`);
                        await load();
                      } catch (err) {
                        toast.error(err instanceof Error ? err.message : String(err));
                      } finally {
                        setReapingPool(false);
                      }
                    })();
                  }}
                />
              )}
            </div>
          }
        >
          {browserPoolError && (
            <div
              data-testid="admin-browser-pool-error"
              className="mb-3 rounded-xl bg-danger/10 px-3 py-2 text-xs text-danger"
            >
              浏览器池状态刷新失败：{browserPoolError}
            </div>
          )}
          {browserPool.slots.length === 0 ? (
            <div className="py-4 text-center text-xs text-fg-muted">暂无活跃浏览器实例</div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead>
                  <tr className="border-b border-subtle text-fg-muted">
                    <th className="py-2 pr-3 font-medium">实例 ID</th>
                    <th className="py-2 pr-3 font-medium">状态</th>
                    <th className="py-2 pr-3 font-medium">所属作用域</th>
                    <th className="py-2 pr-3 font-medium">累计服务</th>
                    <th className="py-2 pr-3 font-medium">过期时间</th>
                    {canWrite && <th className="py-2 text-right font-medium whitespace-nowrap">操作</th>}
                  </tr>
                </thead>
                <tbody>
                  {browserPool.slots.map((slot) => {
                    const slotTone =
                      slot.status === "takeover"
                        ? "warn"
                        : slot.status === "leased"
                          ? "accent"
                          : slot.status === "error"
                            ? "danger"
                            : "neutral";
                    const busy = spaceBusy.isBusy(`slot:${slot.slotId}`);
                    return (
                      <tr
                        key={slot.slotId}
                        className="border-b border-subtle last:border-b-0 hover:bg-hover/40 transition-colors"
                      >
                        <td className="font-code py-2 pr-3 text-fg">{slot.slotId}</td>
                        <td className="py-2 pr-3">
                          <StatusBadge
                            tone={slotTone}
                            label={formatBrowserSlotStatusLabel(slot.status)}
                          />
                        </td>
                        <td className="py-2 pr-3 text-fg-secondary">
                          {formatBrowserScopeKindLabel(slot.scopeKind)}
                          {slot.scopeId ? ` · ${slot.scopeId.slice(0, 12)}` : ""}
                        </td>
                        <td className="font-code py-2 pr-3 tabular-nums text-fg-secondary">
                          {slot.sessionsServed}
                        </td>
                        <td className="whitespace-nowrap py-2 pr-4 tabular-nums text-fg-muted">
                          {slot.expiresAt ? formatDateTime(slot.expiresAt) : "—"}
                        </td>
                        {canWrite && (
                          <td className="py-2 text-right whitespace-nowrap">
                            <InlineConfirmAction
                              confirming={confirmReleaseSlotId === slot.slotId}
                              busy={busy}
                              triggerLabel="强制回收"
                              triggerAriaLabel={`强制回收浏览器实例 ${slot.slotId}`}
                              confirmLabel="确认回收"
                              confirmAriaLabel={`确认强制回收浏览器实例 ${slot.slotId}`}
                              testId={`browser-slot-release-${slot.slotId}`}
                              onRequestConfirm={() => setConfirmReleaseSlotId(slot.slotId)}
                              onCancel={() => setConfirmReleaseSlotId(null)}
                              onConfirm={() =>
                                void act(
                                  `slot:${slot.slotId}`,
                                  async () => {
                                    await client.releaseBrowserPoolSlot(slot.slotId);
                                    setConfirmReleaseSlotId(null);
                                  },
                                  `已回收浏览器实例「${slot.slotId}」`
                                )
                              }
                            />
                          </td>
                        )}
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </PanelCard>
        );
      })()}

      {confirmRolloutOpen && (
        <AdminModal
          open
          title="确认平滑滚动升级"
          onClose={() => !rollingOut && setConfirmRolloutOpen(false)}
          data-testid="admin-sandbox-rollout-confirm-modal"
          maxWidthClass="max-w-md"
        >
          <div className="space-y-4 text-xs text-fg-secondary">
            <p className="text-fg">
              即将对本组织以下待更新沙箱执行零打断滚动升级（忙碌空间将排入队列，空闲后自动更新）：
            </p>
            <div className="space-y-1 rounded-xl border border-subtle bg-sidebar px-3 py-2 text-fg">
              <div>待升级会话空间：{sessionPendingOutdatedCount}</div>
              <div>待升级 Bot 空间：{botSpacesOutdatedCount}</div>
              {(rollout?.failedCount ?? 0) > 0 && (
                <div>待重试失败空间：{rollout?.failedCount ?? 0}</div>
              )}
            </div>
            <div className="flex justify-end gap-2">
              <Button
                variant="secondary"
                size="md"
                disabled={rollingOut}
                onClick={() => setConfirmRolloutOpen(false)}
              >
                取消
              </Button>
              <Button
                variant="primary"
                size="md"
                loading={rollingOut}
                data-testid="admin-sandbox-rollout-confirm-btn"
                onClick={() => {
                  setConfirmRolloutOpen(false);
                  void handleTriggerRollout();
                }}
              >
                确认开始升级
              </Button>
            </div>
          </div>
        </AdminModal>
      )}

      {confirmPowerAction && (
        <AdminModal
          open
          title={confirmPowerAction.action === "stop" ? "确认停止活跃空间" : "确认重启活跃空间"}
          onClose={() => setConfirmPowerAction(null)}
          data-testid="admin-workspace-power-confirm-modal"
          maxWidthClass="max-w-md"
        >
          <div className="space-y-4 text-xs text-fg-secondary">
            <p className="text-fg">
              会话空间「{confirmPowerAction.space.title}」当前存在活跃负载（
              {Array.from(
                new Set((confirmPowerAction.space.busyReasons ?? []).map(formatBusyReasonLabel))
              ).join("、")}
              ），强制{confirmPowerAction.action === "stop" ? "停止" : "重启"}将中断进行中的任务。
            </p>
            <div className="flex justify-end gap-2">
              <Button
                variant="secondary"
                size="md"
                onClick={() => setConfirmPowerAction(null)}
              >
                取消
              </Button>
              <Button
                variant="danger"
                size="md"
                data-testid="admin-workspace-power-confirm-btn"
                onClick={() => {
                  const target = confirmPowerAction;
                  setConfirmPowerAction(null);
                  void act(
                    target.space.sessionId,
                    () =>
                      target.action === "stop"
                        ? client.stopSessionSpace(target.space.sessionId)
                        : client.restartSessionSpace(target.space.sessionId),
                    target.action === "stop"
                      ? `已停止会话空间「${target.space.title}」`
                      : `已重启会话空间「${target.space.title}」`
                  );
                }}
              >
                确认{confirmPowerAction.action === "stop" ? "停止" : "重启"}
              </Button>
            </div>
          </div>
        </AdminModal>
      )}
    </div>
  );
};
