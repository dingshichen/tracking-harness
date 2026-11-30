import React, { useEffect, useState } from "react";
import { Activity, Play, RefreshCw, RotateCcw, Square, Trash2 } from "lucide-react";
import type { WorkspaceSummary } from "@tracking-harness/protocol";
import { Button } from "@tracking-harness/ui/primitives";
import type { AdminControlCenterClient } from "../api/admin-client.js";
import { formatSandboxStatusLabel } from "../utils/labels.js";
import {
  InlineConfirmAction,
  PanelCard,
  StatusBadge,
  formatDateTime,
  useBusyGuard
} from "./AdminPrimitives.js";

/**
 * 工作区与沙箱容器生命周期管理视图：支持查看所属人、状态与唤醒/停止/重启/删除，并一键跳转到运行数据巡检。
 * @author ding.shichen
 */
export const WorkspacesView: React.FC<{
  client: AdminControlCenterClient;
  canWrite: boolean;
  onInspectRuntime: (workspaceId: string) => void;
}> = ({ client, canWrite, onInspectRuntime }) => {
  const [workspaces, setWorkspaces] = useState<WorkspaceSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const workspaceBusy = useBusyGuard();
  const [error, setError] = useState<string | null>(null);

  const load = async () => {
    setLoading(true);
    setError(null);
    try {
      setWorkspaces(await client.listWorkspaces());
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

  const act = async (id: string, action: () => Promise<unknown>, clearConfirm = false) => {
    if (!canWrite) return;
    await workspaceBusy.run(id, async () => {
      setError(null);
      try {
        await action();
        if (clearConfirm) {
          setConfirmDeleteId((prev) => (prev === id ? null : prev));
        }
        await load();
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      }
    });
  };

  return (
    <div className="space-y-4" data-testid="admin-workspaces-view">
      <div className="flex items-center justify-between">
        <h1 className="font-editorial text-xl font-semibold">工作区与沙箱</h1>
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

      {error && (
        <div role="alert" className="rounded-xl bg-danger/10 px-3 py-2 text-xs text-danger">
          {error}
        </div>
      )}

      <PanelCard title={`全部工作区 (${workspaces.length})`}>
        {workspaces.length === 0 ? (
          <div className="py-6 text-center text-xs text-fg-muted">
            暂无工作区
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead>
                <tr className="text-fg-muted border-b border-subtle">
                  <th className="py-2 pr-3 font-medium">工作区名称</th>
                  <th className="py-2 pr-3 font-medium">所属成员</th>
                  <th className="py-2 pr-3 font-medium">沙箱状态</th>
                  <th className="py-2 pr-3 font-medium">最近活跃</th>
                  <th className="py-2 font-medium">运维操作</th>
                </tr>
              </thead>
              <tbody>
                {workspaces.map((ws) => {
                  const busy = workspaceBusy.isBusy(ws.id);
                  const tone =
                    ws.sandboxStatus === "running"
                      ? "success"
                      : ws.sandboxStatus === "starting"
                        ? "warn"
                        : ws.sandboxStatus === "error"
                          ? "danger"
                          : "neutral";
                  return (
                    <tr key={ws.id} data-testid={`admin-workspace-row-${ws.id}`} className="border-b border-subtle">
                      <td className="py-2.5 pr-3">
                        <div className="font-medium">{ws.name}</div>
                        <div className="font-code text-[11px] text-fg-muted">
                          {ws.id}
                        </div>
                      </td>
                      <td className="py-2.5 pr-3">
                        <div>{ws.ownerDisplayName || ws.ownerUserId}</div>
                        {ws.ownerEmail && (
                          <div className="font-code text-[11px] text-fg-muted">
                            {ws.ownerEmail}
                          </div>
                        )}
                      </td>
                      <td className="py-2.5 pr-3">
                        <StatusBadge tone={tone} label={formatSandboxStatusLabel(ws.sandboxStatus)} />
                        {ws.lastError && (
                          <div className="mt-1 max-w-xs truncate text-[11px] text-danger" title={ws.lastError}>
                            {ws.lastError}
                          </div>
                        )}
                      </td>
                      <td className="py-2.5 pr-3 text-[11px] text-fg-secondary">
                        {formatDateTime(ws.lastActiveAt)}
                      </td>
                      <td className="py-2.5">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <Button
                            variant="ghost"
                            size="xs"
                            onClick={() => onInspectRuntime(ws.id)}
                            className="gap-1 bg-sidebar font-normal text-fg"
                          >
                            <Activity className="h-3 w-3" />
                            <span>运行数据</span>
                          </Button>
                          {canWrite && (
                            <>
                              {ws.sandboxStatus !== "running" && (
                                <Button
                                  variant="ghost"
                                  size="xs"
                                  disabled={busy}
                                  onClick={() => void act(ws.id, () => client.wakeWorkspace(ws.id))}
                                  className="gap-1 bg-sidebar font-normal text-success hover:bg-success/10 hover:text-success"
                                >
                                  <Play className="h-3 w-3" />
                                  <span>唤醒</span>
                                </Button>
                              )}
                              {ws.sandboxStatus === "running" && (
                                <Button
                                  variant="ghost"
                                  size="xs"
                                  disabled={busy}
                                  onClick={() => void act(ws.id, () => client.stopWorkspace(ws.id))}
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
                                onClick={() => void act(ws.id, () => client.restartWorkspace(ws.id))}
                                className="gap-1 bg-sidebar font-normal text-fg"
                              >
                                <RotateCcw className="h-3 w-3" />
                                <span>重启</span>
                              </Button>
                              <InlineConfirmAction
                                confirming={confirmDeleteId === ws.id}
                                busy={busy}
                                triggerLabel="删除"
                                triggerAriaLabel={`删除工作区 ${ws.name}`}
                                triggerIcon={<Trash2 className="h-3 w-3" />}
                                confirmLabel="确认删除"
                                confirmAriaLabel={`确认删除工作区 ${ws.name}`}
                                confirmIcon={<Trash2 className="h-3 w-3" />}
                                testId={`workspace-delete-confirm-${ws.id}`}
                                onRequestConfirm={() => setConfirmDeleteId(ws.id)}
                                onConfirm={() => void act(ws.id, () => client.deleteWorkspace(ws.id), true)}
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
    </div>
  );
};
