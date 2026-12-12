import React, { useEffect, useState } from "react";
import { Activity, ArrowUpCircle, RefreshCw, RotateCcw, Square, Trash2 } from "lucide-react";
import type {
  BrowserPoolStatusSummary,
  CloudSessionSpaceSummary,
  ControlPlaneLifecycleStatus,
  SandboxRolloutSummary
} from "@tracking-harness/protocol";
import { Button } from "@tracking-harness/ui/primitives";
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
  InlineConfirmAction,
  PanelCard,
  StatusBadge,
  formatDateTime,
  useBusyGuard
} from "./AdminPrimitives.js";
import { useAdminToast } from "./AdminToast.js";

function shortImageDigest(digest: string | null | undefined): string {
  if (!digest) return "—";
  const cleaned = digest.replace(/^sha256:/, "");
  return cleaned.length > 12 ? cleaned.slice(0, 12) : cleaned;
}

/**
 * 会话空间与沙箱容器生命周期管理视图：支持查看所属成员、镜像版本与平滑升级状态、停止/重启/删除，并一键跳转到运行数据巡检。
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
  const [browserPool, setBrowserPool] = useState<BrowserPoolStatusSummary | null>(null);
  const [browserPoolError, setBrowserPoolError] = useState<string | null>(null);
  const [reapingPool, setReapingPool] = useState(false);
  const [confirmReapPool, setConfirmReapPool] = useState(false);
  const [confirmReleaseSlotId, setConfirmReleaseSlotId] = useState<string | null>(null);
  const [rollingOut, setRollingOut] = useState(false);
  const [loading, setLoading] = useState(true);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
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

  const pendingOrOutdatedCount =
    (rollout?.pendingBusyCount ?? 0) +
    (rollout?.stoppedOutdatedCount ?? 0) +
    (rollout?.botSpacesOutdatedCount ?? 0);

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
          <div className="flex flex-wrap items-center gap-3">
            <span className="text-fg-secondary">
              目标镜像：
              <span className="font-code text-fg">
                {rollout.targetImage} ({shortImageDigest(rollout.targetImageId)})
              </span>
            </span>
            <StatusBadge tone="success" label={`最新 ${rollout.currentCount}`} />
            {pendingOrOutdatedCount > 0 && (
              <StatusBadge tone="warn" label={`待升级 ${pendingOrOutdatedCount}`} />
            )}
            {rollout.upgradingCount > 0 && (
              <StatusBadge tone="accent" label={`升级中 ${rollout.upgradingCount}`} />
            )}
            {rollout.failedCount > 0 && (
              <StatusBadge tone="danger" label={`失败 ${rollout.failedCount}`} />
            )}
          </div>
          {controlPlane && (
            <div className="flex items-center gap-2 text-[11px] text-fg-muted">
              <span>槽位：{controlPlane.slot}</span>
              <span>·</span>
              <span>
                在途任务：{controlPlane.inFlightLlmStreams + controlPlane.inFlightBotRuns}
              </span>
            </div>
          )}
        </div>
      )}

      {error && (
        <div role="alert" className="rounded-xl bg-danger/10 px-3 py-2 text-xs text-danger">
          {error}
        </div>
      )}

      <PanelCard title={`全部会话空间 (${spaces.length})`}>
        {spaces.length === 0 ? (
          <div className="py-6 text-center text-xs text-fg-muted">
            暂无会话空间
          </div>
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
                  <th className="py-2 font-medium">运维操作</th>
                </tr>
              </thead>
              <tbody>
                {spaces.map((sp) => {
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
                  const busyLabels = (sp.busyReasons ?? []).map(formatBusyReasonLabel);
                  const needsUpgrade =
                    sp.upgradeState === "pending" || sp.upgradeState === "failed";
                  return (
                    <tr
                      key={sp.sessionId}
                      data-testid={`admin-workspace-row-${sp.sessionId}`}
                      className="border-b border-subtle"
                    >
                      <td className="py-2.5 pr-3">
                        <div className="flex items-center gap-2 font-medium">
                          <span>{sp.title}</span>
                          <StatusBadge tone="neutral" label={formatSessionStatusLabel(sp.sessionStatus)} />
                        </div>
                        <div className="font-code text-[11px] text-fg-muted">
                          {sp.sessionId}
                        </div>
                      </td>
                      <td className="py-2.5 pr-3">
                        <div>{sp.ownerDisplayName || sp.ownerUserId}</div>
                        {sp.ownerEmail && (
                          <div className="font-code text-[11px] text-fg-muted">
                            {sp.ownerEmail}
                          </div>
                        )}
                      </td>
                      <td className="py-2.5 pr-3">
                        <StatusBadge tone={tone} label={formatSandboxStatusLabel(sp.spaceStatus)} />
                        {busyLabels.length > 0 && (
                          <div className="mt-1 text-[11px] text-fg-secondary">
                            {busyLabels.join("、")}
                          </div>
                        )}
                        {sp.lastError && (
                          <div className="mt-1 max-w-xs truncate text-[11px] text-danger" title={sp.lastError}>
                            {sp.lastError}
                          </div>
                        )}
                      </td>
                      <td className="py-2.5 pr-3">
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
                      <td className="py-2.5 pr-3 text-[11px] text-fg-secondary">
                        {formatDateTime(sp.lastActiveAt)}
                      </td>
                      <td className="py-2.5">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <Button
                            variant="ghost"
                            size="xs"
                            onClick={() => onInspectRuntime(sp.sessionId)}
                            className="gap-1 bg-sidebar font-normal text-fg"
                          >
                            <Activity className="h-3 w-3" />
                            <span>运行数据</span>
                          </Button>
                          {canWrite && (
                            <>
                              {needsUpgrade && typeof client.upgradeSessionSpace === "function" && (
                                <Button
                                  variant="ghost"
                                  size="xs"
                                  disabled={busy}
                                  data-testid={`admin-workspace-upgrade-${sp.sessionId}`}
                                  onClick={() => void handleUpgradeSingle(sp.sessionId)}
                                  className="gap-1 bg-sidebar font-normal text-accent hover:bg-accent-soft"
                                >
                                  <ArrowUpCircle className="h-3 w-3" />
                                  <span>平滑升级</span>
                                </Button>
                              )}
                                {sp.spaceStatus === "running" && (
                                <Button
                                  variant="ghost"
                                  size="xs"
                                  disabled={busy}
                                  onClick={() =>
                                    void act(
                                      sp.sessionId,
                                      () => client.stopSessionSpace(sp.sessionId),
                                      `已停止会话空间「${sp.title}」`
                                    )
                                  }
                                  className="gap-1 bg-sidebar font-normal text-warn hover:bg-warn/10 hover:text-warn"
                                >
                                  <Square className="h-3 w-3" />
                                  <span>停止</span>
                                </Button>
                              )}
                              <Button
                                variant="ghost"
                                size="xs"
                                disabled={busy}
                                onClick={() =>
                                  void act(
                                    sp.sessionId,
                                    () => client.restartSessionSpace(sp.sessionId),
                                    `已重启会话空间「${sp.title}」`
                                  )
                                }
                                className="gap-1 bg-sidebar font-normal text-fg"
                              >
                                <RotateCcw className="h-3 w-3" />
                                <span>重启</span>
                              </Button>
                              <InlineConfirmAction
                                confirming={confirmDeleteId === sp.sessionId}
                                busy={busy}
                                triggerLabel="删除"
                                triggerAriaLabel={`删除会话空间 ${sp.title}`}
                                triggerIcon={<Trash2 className="h-3 w-3" />}
                                confirmLabel="确认删除"
                                confirmAriaLabel={`确认删除会话空间 ${sp.title}`}
                                confirmIcon={<Trash2 className="h-3 w-3" />}
                                testId={`workspace-delete-confirm-${sp.sessionId}`}
                                onRequestConfirm={() => setConfirmDeleteId(sp.sessionId)}
                                onConfirm={() =>
                                  void act(
                                    sp.sessionId,
                                    () => client.deleteSessionSpace(sp.sessionId),
                                    `已删除会话空间「${sp.title}」`,
                                    true
                                  )
                                }
                                onCancel={() => setConfirmDeleteId(null)}
                              />
                            </>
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
      </PanelCard>

      {browserPoolError && !browserPool && (
        <div
          data-testid="admin-browser-pool-error"
          className="rounded-xl bg-danger/10 px-3 py-2 text-xs text-danger"
        >
          浏览器池状态加载失败：{browserPoolError}
        </div>
      )}

      {browserPool && (
        <PanelCard
          data-testid="admin-browser-pool-card"
          header={
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-sm font-semibold text-fg">
                  弹性浏览器池 ({browserPool.leasedSlots + browserPool.takeoverSlots}/{browserPool.orgMaxSlots})
                </span>
                {!browserPool.enabled && <StatusBadge tone="neutral" label="未启用" />}
                {browserPool.idleSlots > 0 && (
                  <StatusBadge tone="neutral" label={`暖池空闲 ${browserPool.idleSlots}`} />
                )}
                <StatusBadge tone="accent" label={`使用中 ${browserPool.leasedSlots}`} />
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
                  triggerLabel="清理过期租约"
                  triggerAriaLabel="清理过期租约"
                  triggerIcon={<RefreshCw className="h-3 w-3" aria-hidden="true" />}
                  confirmLabel="确认清理"
                  confirmAriaLabel="确认清理过期租约"
                  testId="browser-pool-reap-btn"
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
            <div className="py-4 text-center text-xs text-fg-muted">暂无活跃浏览器槽位</div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead>
                  <tr className="border-b border-subtle text-fg-muted">
                    <th className="py-2 pr-3 font-medium">槽位标识</th>
                    <th className="py-2 pr-3 font-medium">状态</th>
                    <th className="py-2 pr-3 font-medium">所属作用域</th>
                    <th className="py-2 pr-3 font-medium">累计服务</th>
                    <th className="py-2 pr-3 font-medium">过期时间</th>
                    {canWrite && <th className="py-2 font-medium">操作</th>}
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
                      <tr key={slot.slotId} className="border-b border-subtle last:border-b-0">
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
                        <td className="font-code py-2 pr-3 text-fg-secondary">
                          {slot.sessionsServed}
                        </td>
                        <td className="py-2 pr-3 text-fg-muted">
                          {slot.expiresAt ? formatDateTime(slot.expiresAt) : "—"}
                        </td>
                        {canWrite && (
                          <td className="py-2">
                            <InlineConfirmAction
                              confirming={confirmReleaseSlotId === slot.slotId}
                              busy={busy}
                              triggerLabel="强制回收"
                              triggerAriaLabel={`强制回收浏览器槽位 ${slot.slotId}`}
                              confirmLabel="确认回收"
                              confirmAriaLabel={`确认强制回收浏览器槽位 ${slot.slotId}`}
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
                                  `已回收浏览器槽位「${slot.slotId}」`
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
      )}
    </div>
  );
};
