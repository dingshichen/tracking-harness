import React, { useEffect, useMemo, useState } from "react";
import {
  Activity,
  ArrowUpCircle,
  Check,
  Copy,
  MoreHorizontal,
  RefreshCw,
  RotateCcw,
  Square,
  Trash2,
  X
} from "lucide-react";
import type {
  CloudSessionSpaceSummary,
  ControlPlaneLifecycleStatus,
  SandboxRolloutSummary
} from "@tracking-harness/protocol";
import { Button, DropdownButton, Input, Select } from "@tracking-harness/ui/primitives";
import type { AdminControlCenterClient } from "../api/admin-client.js";
import {
  formatBusyReasonLabel,
  formatSandboxStatusLabel,
  formatSessionStatusLabel,
  formatUpgradeStateLabel
} from "../utils/labels.js";
import {
  PanelCard,
  StatusBadge,
  TableEmptyState,
  formatDateTime,
  useBusyGuard
} from "./AdminPrimitives.js";
import { useAdminToast } from "./AdminToast.js";

function shortImageDigest(digest: string | null | undefined): string {
  if (!digest) return "—";
  const cleaned = digest.replace(/^sha256:/, "");
  return cleaned.length > 12 ? cleaned.slice(0, 12) : cleaned;
}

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
}> = ({ client, canWrite, onInspectRuntime }) => {
  const [spaces, setSpaces] = useState<CloudSessionSpaceSummary[]>([]);
  const [rollout, setRollout] = useState<SandboxRolloutSummary | null>(null);
  const [controlPlane, setControlPlane] = useState<ControlPlaneLifecycleStatus | null>(null);
  const [rollingOut, setRollingOut] = useState(false);
  const [loading, setLoading] = useState(true);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState("");
  const [statusFilter, setStatusFilter] = useState<SpaceStatusFilter>("all");
  const [upgradeFilter, setUpgradeFilter] = useState<UpgradeFilter>("all");
  const spaceBusy = useBusyGuard();
  const [error, setError] = useState<string | null>(null);
  const toast = useAdminToast();

  const load = async () => {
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
    try {
      const spaceList = await client.listSessionSpaces();
      setSpaces(spaceList);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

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

  const pendingOrOutdatedCount =
    (rollout?.pendingBusyCount ?? 0) +
    (rollout?.stoppedOutdatedCount ?? 0) +
    (rollout?.botSpacesOutdatedCount ?? 0);

  const inFlightTotal = controlPlane
    ? controlPlane.inFlightLlmStreams + controlPlane.inFlightBotRuns
    : 0;

  const filteredSpaces = useMemo(() => {
    const kw = searchQuery.trim().toLowerCase();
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
  }, [spaces, searchQuery, statusFilter, upgradeFilter]);

  const toggleUpgradeFilter = (target: UpgradeFilter) => {
    setUpgradeFilter((prev) => (prev === target ? "all" : target));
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
              disabled={rollingOut || loading}
              loading={rollingOut}
              data-testid="admin-sandbox-rollout-btn"
              onClick={() => void handleTriggerRollout()}
              className="px-3 py-1.5 font-normal"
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
              className={`inline-flex cursor-pointer items-center rounded-full border px-2 py-0.5 text-[11px] font-medium transition ${
                upgradeFilter === "current"
                  ? "border-accent bg-accent-soft text-accent"
                  : "border-subtle bg-sidebar text-status-success-fg hover:border-accent/50"
              }`}
            >
              最新 {rollout.currentCount}
            </button>
            {pendingOrOutdatedCount > 0 && (
              <button
                type="button"
                aria-pressed={upgradeFilter === "pending"}
                data-testid="rollout-filter-pending"
                onClick={() => toggleUpgradeFilter("pending")}
                className={`inline-flex cursor-pointer items-center rounded-full border px-2 py-0.5 text-[11px] font-medium transition ${
                  upgradeFilter === "pending"
                    ? "border-accent bg-accent-soft text-accent"
                    : "border-subtle bg-sidebar text-status-warn-fg hover:border-accent/50"
                }`}
              >
                待升级 {pendingOrOutdatedCount}
              </button>
            )}
            {rollout.upgradingCount > 0 && (
              <button
                type="button"
                aria-pressed={upgradeFilter === "upgrading"}
                data-testid="rollout-filter-upgrading"
                onClick={() => toggleUpgradeFilter("upgrading")}
                className={`inline-flex cursor-pointer items-center rounded-full border px-2 py-0.5 text-[11px] font-medium transition ${
                  upgradeFilter === "upgrading"
                    ? "border-accent bg-accent-soft text-accent"
                    : "border-subtle bg-sidebar text-status-accent-fg hover:border-accent/50"
                }`}
              >
                升级中 {rollout.upgradingCount}
              </button>
            )}
            {rollout.failedCount > 0 && (
              <button
                type="button"
                aria-pressed={upgradeFilter === "failed"}
                data-testid="rollout-filter-failed"
                onClick={() => toggleUpgradeFilter("failed")}
                className={`inline-flex cursor-pointer items-center rounded-full border px-2 py-0.5 text-[11px] font-medium transition ${
                  upgradeFilter === "failed"
                    ? "border-accent bg-accent-soft text-accent"
                    : "border-subtle bg-sidebar text-danger hover:border-accent/50"
                }`}
              >
                失败 {rollout.failedCount}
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

      <PanelCard
        title={
          filteredSpaces.length !== spaces.length
            ? `会话空间 (${filteredSpaces.length} / ${spaces.length})`
            : `全部会话空间 (${spaces.length})`
        }
      >
        <div className="mb-3 flex flex-wrap items-center gap-2">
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
                onClick={() => setSearchQuery("")}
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
            onValueChange={(val) => setStatusFilter(val as SpaceStatusFilter)}
            options={[
              { value: "all", label: "全部空间状态" },
              { value: "running", label: "运行中" },
              { value: "stopped", label: "已停止" },
              { value: "starting", label: "启动中" },
              { value: "error", label: "异常" }
            ]}
          />
          <Select
            aria-label="按镜像状态筛选"
            surface="composer"
            controlSize="md"
            alignWidth="content"
            value={upgradeFilter}
            onValueChange={(val) => setUpgradeFilter(val as UpgradeFilter)}
            options={[
              { value: "all", label: "全部镜像状态" },
              { value: "current", label: "最新" },
              { value: "pending", label: "待升级" },
              { value: "upgrading", label: "升级中" },
              { value: "failed", label: "升级失败" }
            ]}
          />
        </div>

        {spaces.length === 0 ? (
          <div className="py-6 text-center text-xs text-fg-muted">
            暂无会话空间
          </div>
        ) : filteredSpaces.length === 0 ? (
          <TableEmptyState testId="admin-workspaces-filtered-empty" />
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
                {filteredSpaces.map((sp) => {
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
                            onSelect: () =>
                              void act(
                                sp.sessionId,
                                () => client.stopSessionSpace(sp.sessionId),
                                `已停止会话空间「${sp.title}」`
                              )
                          }
                        ]
                      : []),
                    {
                      id: "restart",
                      label: "重启空间",
                      icon: <RotateCcw className="h-3.5 w-3.5" />,
                      disabled: busy,
                      onSelect: () =>
                        void act(
                          sp.sessionId,
                          () => client.restartSessionSpace(sp.sessionId),
                          `已重启会话空间「${sp.title}」`
                        )
                    }
                  ];

                  return (
                    <tr
                      key={sp.sessionId}
                      data-testid={`admin-workspace-row-${sp.sessionId}`}
                      className="border-b border-subtle"
                    >
                      <td className="py-2.5 pr-3">
                        <div className="flex items-center gap-1.5 font-medium text-fg">
                          <span className="max-w-xs truncate" title={`${sp.title} (${sp.sessionId})`}>
                            {sp.title}
                          </span>
                          <button
                            type="button"
                            aria-label={`复制空间 ID ${sp.title}`}
                            title={`复制空间 ID：${sp.sessionId}`}
                            onClick={() => void handleCopySessionId(sp.sessionId)}
                            className="shrink-0 rounded p-0.5 text-fg-muted transition hover:bg-hover hover:text-fg"
                          >
                            {copiedId === sp.sessionId ? (
                              <Check className="h-3 w-3 text-status-success-fg" />
                            ) : (
                              <Copy className="h-3 w-3" />
                            )}
                          </button>
                        </div>
                      </td>
                      <td className="py-2.5 pr-3">
                        <div className="font-medium text-fg">{sp.ownerDisplayName || sp.ownerUserId}</div>
                        {sp.ownerEmail && (
                          <div className="font-code text-[11px] text-fg-muted">
                            {sp.ownerEmail}
                          </div>
                        )}
                      </td>
                      <td className="py-2.5 pr-3">
                        <StatusBadge tone={tone} label={formatSandboxStatusLabel(sp.spaceStatus)} />
                        {(busyLabels.length > 0 || needsAttentionSessionStatus) && (
                          <div className="mt-1 text-[11px] text-fg-secondary">
                            {[
                              ...busyLabels,
                              ...(needsAttentionSessionStatus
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
                      <td className="py-2.5 pr-3 whitespace-nowrap text-[11px] text-fg-secondary">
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
      </PanelCard>
    </div>
  );
};
