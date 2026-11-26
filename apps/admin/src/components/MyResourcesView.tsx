import React, { useEffect, useState } from "react";
import { Cpu, Play, Plus, RefreshCw, Shield, Square, Trash2 } from "lucide-react";
import type { EffectiveCatalogResponse, WorkspaceSummary } from "@tracking-harness/protocol";
import type { AdminControlCenterClient } from "../api/admin-client.js";
import { PanelCard, StatusBadge, formatDateTime } from "./AdminPrimitives.js";

/**
 * 面向所有登录用户的「我的云端工作区与可用组织模型」自助视图。
 * @author ding.shichen
 */
export const MyResourcesView: React.FC<{
  client: AdminControlCenterClient;
}> = ({ client }) => {
  const [workspaces, setWorkspaces] = useState<WorkspaceSummary[]>([]);
  const [catalog, setCatalog] = useState<EffectiveCatalogResponse | null>(null);
  const [newName, setNewName] = useState("");
  const [creating, setCreating] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const load = async () => {
    setLoading(true);
    setError(null);
    try {
      const [wsList, cat] = await Promise.all([
        client.listMyWorkspaces(),
        client.getMyCatalog()
      ]);
      setWorkspaces(wsList);
      setCatalog(cat);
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

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    const clean = newName.trim();
    if (!clean) return;
    setCreating(true);
    setError(null);
    try {
      await client.createMyWorkspace(clean);
      setNewName("");
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setCreating(false);
    }
  };

  const act = async (id: string, fn: () => Promise<unknown>) => {
    setBusyId(id);
    setError(null);
    try {
      await fn();
      setConfirmDeleteId(null);
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div className="space-y-4" data-testid="portal-my-resources-view">
      <div className="flex items-center justify-between">
        <div>
          <h1 className="font-editorial text-xl font-semibold">我的工作区与模型 My Workspaces & Models</h1>
          <p className="text-xs" style={{ color: "var(--text-secondary)" }}>
            管理您名下的云端沙箱工作区，并查看当前组织为您授权的托管模型与安全策略。
          </p>
        </div>
        <button
          type="button"
          onClick={() => void load()}
          className="flex items-center gap-1.5 rounded-xl px-3 py-1.5 text-xs hover:bg-[var(--bg-hover)]"
          style={{ backgroundColor: "var(--bg-elevated)", border: "1px solid var(--border-subtle)" }}
        >
          <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
          <span>刷新</span>
        </button>
      </div>

      {error && (
        <div role="alert" className="rounded-xl bg-red-500/10 px-3 py-2 text-xs text-red-500">
          {error}
        </div>
      )}

      <PanelCard title={`我的云端工作区 (${workspaces.length})`}>
        <form onSubmit={(e) => void handleCreate(e)} className="mb-3 flex gap-2">
          <input
            type="text"
            aria-label="新工作区名称"
            placeholder="输入新工作区名称..."
            value={newName}
            onChange={(e) => setNewName(e.target.value)}
            className="flex-1 rounded-xl px-3 py-2 text-xs outline-none"
            style={{
              backgroundColor: "var(--bg-composer)",
              border: "1px solid var(--border-subtle)"
            }}
          />
          <button
            type="submit"
            disabled={creating || !newName.trim()}
            className="flex items-center gap-1 rounded-xl px-3.5 py-2 text-xs font-medium text-white disabled:opacity-50"
            style={{ backgroundColor: "var(--accent)" }}
          >
            <Plus className="h-3.5 w-3.5" />
            <span>新建工作区</span>
          </button>
        </form>

        {workspaces.length === 0 ? (
          <div className="py-6 text-center text-xs" style={{ color: "var(--text-muted)" }}>
            暂无云端工作区
          </div>
        ) : (
          <div className="space-y-2">
            {workspaces.map((ws) => {
              const busy = busyId === ws.id;
              const tone =
                ws.sandboxStatus === "running"
                  ? "success"
                  : ws.sandboxStatus === "starting"
                    ? "warn"
                    : ws.sandboxStatus === "error"
                      ? "danger"
                      : "neutral";
              return (
                <div
                  key={ws.id}
                  className="flex flex-wrap items-center justify-between gap-2 rounded-xl px-3 py-2.5 text-xs"
                  style={{ backgroundColor: "var(--bg-sidebar)" }}
                >
                  <div>
                    <div className="flex items-center gap-2">
                      <span className="font-medium">{ws.name}</span>
                      <StatusBadge tone={tone} label={ws.sandboxStatus} />
                    </div>
                    <div className="font-code text-[11px]" style={{ color: "var(--text-muted)" }}>
                      {ws.id} · 最近活跃: {formatDateTime(ws.lastActiveAt)}
                    </div>
                  </div>
                  <div className="flex items-center gap-1.5">
                    {ws.sandboxStatus !== "running" ? (
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => void act(ws.id, () => client.wakeMyWorkspace(ws.id))}
                        className="flex items-center gap-1 rounded-lg px-2.5 py-1 text-[11px] text-green-600 hover:bg-green-500/10"
                        style={{ backgroundColor: "var(--bg-elevated)" }}
                      >
                        <Play className="h-3 w-3" />
                        <span>唤醒</span>
                      </button>
                    ) : (
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => void act(ws.id, () => client.stopMyWorkspace(ws.id))}
                        className="flex items-center gap-1 rounded-lg px-2.5 py-1 text-[11px] text-amber-600 hover:bg-amber-500/10"
                        style={{ backgroundColor: "var(--bg-elevated)" }}
                      >
                        <Square className="h-3 w-3" />
                        <span>停止</span>
                      </button>
                    )}
                    {confirmDeleteId === ws.id ? (
                      <>
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => void act(ws.id, () => client.deleteMyWorkspace(ws.id))}
                          className="rounded-lg bg-red-600 px-2.5 py-1 text-[11px] font-medium text-white"
                        >
                          确认删除
                        </button>
                        <button
                          type="button"
                          onClick={() => setConfirmDeleteId(null)}
                          className="rounded-lg px-2 py-1 text-[11px]"
                          style={{ backgroundColor: "var(--bg-elevated)" }}
                        >
                          取消
                        </button>
                      </>
                    ) : (
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => setConfirmDeleteId(ws.id)}
                        className="flex items-center gap-1 rounded-lg bg-red-500/10 px-2 py-1 text-[11px] text-red-500 hover:bg-red-500/20"
                      >
                        <Trash2 className="h-3 w-3" />
                        <span>删除</span>
                      </button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </PanelCard>

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <PanelCard title={`已授权的组织模型 (${catalog?.models.length ?? 0})`}>
          {!catalog || catalog.models.length === 0 ? (
            <div className="py-4 text-center text-xs" style={{ color: "var(--text-muted)" }}>
              暂未分配可用组织模型，请联系组织管理员
            </div>
          ) : (
            <div className="space-y-2">
              {catalog.models.map((m) => (
                <div
                  key={m.id}
                  className="flex items-center justify-between gap-2 rounded-xl px-3 py-2 text-xs"
                  style={{ backgroundColor: "var(--bg-sidebar)" }}
                >
                  <div className="flex min-w-0 items-center gap-2">
                    <Cpu className="h-3.5 w-3.5 shrink-0" style={{ color: "var(--accent)" }} />
                    <div className="min-w-0">
                      <div className="truncate font-medium">{m.label}</div>
                      <div className="font-code truncate text-[11px]" style={{ color: "var(--text-muted)" }}>
                        {m.providerName} · {m.modelKey}
                      </div>
                    </div>
                  </div>
                  <div className="font-code shrink-0 text-[11px]" style={{ color: "var(--text-secondary)" }}>
                    {Math.round(m.contextWindowTokens / 1000)}k · {m.reasoningEffort}
                  </div>
                </div>
              ))}
            </div>
          )}
        </PanelCard>

        <PanelCard title="组织安全策略摘要">
          {catalog ? (
            <div className="space-y-2.5 text-xs">
              <div className="flex items-center justify-between rounded-xl px-3 py-2" style={{ backgroundColor: "var(--bg-sidebar)" }}>
                <span className="flex items-center gap-1.5" style={{ color: "var(--text-secondary)" }}>
                  <Shield className="h-3.5 w-3.5" style={{ color: "var(--accent)" }} />
                  <span>默认权限模式</span>
                </span>
                <StatusBadge tone="accent" label={catalog.policy.defaultPermissionMode} />
              </div>
              <div className="flex items-center justify-between rounded-xl px-3 py-2" style={{ backgroundColor: "var(--bg-sidebar)" }}>
                <span style={{ color: "var(--text-secondary)" }}>允许权限模式</span>
                <div className="flex flex-wrap gap-1">
                  {catalog.policy.allowedPermissionModes.map((mode) => (
                    <StatusBadge key={mode} tone="neutral" label={mode} />
                  ))}
                </div>
              </div>
              <div className="rounded-xl px-3 py-2" style={{ backgroundColor: "var(--bg-sidebar)" }}>
                <div className="mb-1 text-[11px]" style={{ color: "var(--text-muted)" }}>
                  组织强制禁用工具（不可被个人放行）
                </div>
                {(catalog.policy.deniedTools?.length ?? 0) > 0 ? (
                  <div className="flex flex-wrap gap-1" data-testid="my-resources-denied-tools">
                    {(catalog.policy.deniedTools ?? []).map((pattern) => (
                      <StatusBadge key={pattern} tone="danger" label={pattern} />
                    ))}
                  </div>
                ) : (
                  <span style={{ color: "var(--text-muted)" }}>未配置强制禁用工具</span>
                )}
              </div>
              {catalog.policy.systemInstructionsPrefix && (
                <div className="rounded-xl px-3 py-2" style={{ backgroundColor: "var(--bg-sidebar)" }}>
                  <div className="mb-1 text-[11px]" style={{ color: "var(--text-muted)" }}>
                    组织统一系统指令前缀
                  </div>
                  <div className="font-code text-[11px] whitespace-pre-wrap">
                    {catalog.policy.systemInstructionsPrefix}
                  </div>
                </div>
              )}
            </div>
          ) : (
            <div className="py-4 text-center text-xs" style={{ color: "var(--text-muted)" }}>
              暂无策略信息
            </div>
          )}
        </PanelCard>
      </div>
    </div>
  );
};
