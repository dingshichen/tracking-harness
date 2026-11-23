import React, { useEffect, useState } from "react";
import { Archive, Key, RefreshCw, StopCircle, Trash2 } from "lucide-react";
import type {
  SessionDetail,
  WorkspaceRuntimeDetail,
  WorkspaceSummary
} from "@tracking-harness/protocol";
import type { AdminControlCenterClient } from "../api/admin-client.js";
import {
  PanelCard,
  StatusBadge,
  formatBytes,
  formatDateTime
} from "./AdminPrimitives.js";

/**
 * 工作区运行数据巡检视图：经由中控执行网关内部 Token 代理 RPC 查询独立容器 SQLite 存储、会话消息、例行任务及 Webhook 密钥轮换。
 * @author ding.shichen
 */
export const RuntimeView: React.FC<{
  client: AdminControlCenterClient;
  canWrite: boolean;
  initialWorkspaceId?: string | null;
}> = ({ client, canWrite, initialWorkspaceId }) => {
  const [workspaces, setWorkspaces] = useState<WorkspaceSummary[]>([]);
  const [selectedWsId, setSelectedWsId] = useState(initialWorkspaceId ?? "");
  const [detail, setDetail] = useState<WorkspaceRuntimeDetail | null>(null);
  const [sessionDetail, setSessionDetail] = useState<SessionDetail | null>(null);
  const [rotatedSecret, setRotatedSecret] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const loadWorkspaces = async () => {
    try {
      const list = await client.listWorkspaces();
      setWorkspaces(list);
      const target =
        initialWorkspaceId && list.some((w) => w.id === initialWorkspaceId)
          ? initialWorkspaceId
          : list[0]?.id ?? "";
      setSelectedWsId(target);
      if (target) {
        await inspectWorkspace(target);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const inspectWorkspace = async (wsId: string) => {
    if (!wsId) return;
    setLoading(true);
    setError(null);
    setSessionDetail(null);
    setRotatedSecret(null);
    try {
      const res = await client.getWorkspaceRuntimeDetail(wsId);
      setDetail(res);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void loadWorkspaces();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialWorkspaceId]);

  const handleSessionAction = async (
    sessionId: string,
    action: "abort" | "archive" | "delete"
  ) => {
    if (!canWrite || !selectedWsId) return;
    try {
      await client.sessionAction(selectedWsId, sessionId, action);
      await inspectWorkspace(selectedWsId);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleInspectSession = async (sessionId: string) => {
    if (!selectedWsId) return;
    try {
      const res = await client.inspectSessionDetail(selectedWsId, sessionId);
      setSessionDetail(res);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleRotateSecret = async (routineId: string) => {
    if (!canWrite || !selectedWsId) return;
    try {
      const res = await client.rotateRoutineSecret(selectedWsId, routineId);
      setRotatedSecret(res.webhookSecret);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <div className="space-y-4" data-testid="admin-runtime-view">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h1 className="font-editorial text-xl font-semibold">运行数据管理 Sandbox Runtime Inspector</h1>
          <p className="text-xs" style={{ color: "var(--text-secondary)" }}>
            沙箱完全私有独立于宿主机卷 /data/harness.db，中控通过安全内网令牌代理 RPC 按需查阅、审计与强停。
          </p>
        </div>
        <div className="flex items-center gap-2">
          <select
            aria-label="Select Workspace to Inspect"
            value={selectedWsId}
            onChange={(e) => {
              setSelectedWsId(e.target.value);
              void inspectWorkspace(e.target.value);
            }}
            className="rounded-xl px-3 py-1.5 text-xs outline-none"
            style={{ backgroundColor: "var(--bg-elevated)", border: "1px solid var(--border-subtle)" }}
          >
            {workspaces.map((ws) => (
              <option key={ws.id} value={ws.id}>
                {ws.name} ({ws.ownerEmail || ws.ownerUserId})
              </option>
            ))}
          </select>
          <button
            type="button"
            disabled={loading || !selectedWsId}
            onClick={() => void inspectWorkspace(selectedWsId)}
            className="flex items-center gap-1.5 rounded-xl px-3 py-1.5 text-xs hover:bg-[var(--bg-hover)] disabled:opacity-50"
            style={{ backgroundColor: "var(--bg-elevated)", border: "1px solid var(--border-subtle)" }}
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
            <span>实时拉取</span>
          </button>
        </div>
      </div>

      {error && (
        <div role="alert" className="rounded-xl bg-red-500/10 px-3 py-2 text-xs text-red-500">
          {error}
        </div>
      )}

      {rotatedSecret && (
        <div
          className="rounded-xl p-3 text-xs"
          style={{ backgroundColor: "var(--accent-soft)", border: "1px solid var(--accent)" }}
        >
          已轮换 Webhook 密钥（请立即复制保存，后续不再明文展示）：{" "}
          <code className="font-code font-semibold">{rotatedSecret}</code>
        </div>
      )}

      {detail && (
        <>
          <PanelCard title="沙箱持久卷与 SQLite 状态 (/data/harness.db)">
            <div className="grid grid-cols-2 gap-3 text-xs md:grid-cols-5">
              <div>
                <div style={{ color: "var(--text-muted)" }}>容器健康状态</div>
                <div className="mt-1">
                  <StatusBadge
                    tone={detail.health?.ok ? "success" : "danger"}
                    label={detail.health?.ok ? "Healthy" : "Unreachable"}
                  />
                </div>
              </div>
              <div>
                <div style={{ color: "var(--text-muted)" }}>SQLite 存储大小</div>
                <div className="font-code mt-1 font-semibold">
                  {detail.storageStats ? formatBytes(detail.storageStats.dbBytes) : "—"}
                </div>
              </div>
              <div>
                <div style={{ color: "var(--text-muted)" }}>工作区 / 数据卷占用</div>
                <div className="font-code mt-1 font-semibold">
                  {detail.storageStats
                    ? `${formatBytes(detail.storageStats.workspaceBytes)} / ${formatBytes(detail.storageStats.dataBytes)}`
                    : "—"}
                </div>
              </div>
              <div>
                <div style={{ color: "var(--text-muted)" }}>会话数 / 例行任务 / 文件数</div>
                <div className="font-code mt-1 font-semibold">
                  {`${detail.sessions.length} / ${detail.routines.length} / ${detail.storageStats?.fileCount ?? 0}`}
                </div>
              </div>
              <div>
                <div style={{ color: "var(--text-muted)" }}>持久卷路径</div>
                <div className="font-code mt-1 truncate text-[11px]">
                  /data/harness.db
                </div>
              </div>
            </div>
          </PanelCard>

          <PanelCard title={`会话列表 (${detail.sessions.length})`}>
            {detail.sessions.length === 0 ? (
              <div className="py-4 text-xs" style={{ color: "var(--text-muted)" }}>
                该工作区暂无会话
              </div>
            ) : (
              <div className="space-y-2">
                {detail.sessions.map((s) => (
                  <div
                    key={s.id}
                    className="flex flex-wrap items-center justify-between gap-2 rounded-xl px-3 py-2 text-xs"
                    style={{ backgroundColor: "var(--bg-sidebar)" }}
                  >
                    <div>
                      <div className="flex items-center gap-2 font-medium">
                        <span>{s.title}</span>
                        <StatusBadge
                          tone={s.status === "running" ? "accent" : s.status === "error" ? "danger" : "neutral"}
                          label={s.status}
                        />
                        {s.isArchived && <StatusBadge tone="neutral" label="archived" />}
                      </div>
                      <div className="font-code text-[11px]" style={{ color: "var(--text-muted)" }}>
                        ID: {s.id} · seq: {s.lastSeq} · 更新于 {formatDateTime(s.updatedAt)}
                      </div>
                    </div>
                    <div className="flex items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() => void handleInspectSession(s.id)}
                        className="rounded-lg px-2.5 py-1 text-[11px] hover:bg-[var(--bg-hover)]"
                        style={{ backgroundColor: "var(--bg-elevated)" }}
                      >
                        查看消息 ({s.lastSeq})
                      </button>
                      {canWrite && (
                        <>
                          {s.status === "running" && (
                            <button
                              type="button"
                              onClick={() => void handleSessionAction(s.id, "abort")}
                              className="flex items-center gap-1 rounded-lg px-2 py-1 text-[11px] text-amber-600"
                              style={{ backgroundColor: "var(--bg-elevated)" }}
                            >
                              <StopCircle className="h-3 w-3" />
                              <span>中止</span>
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={() => void handleSessionAction(s.id, "archive")}
                            className="flex items-center gap-1 rounded-lg px-2 py-1 text-[11px]"
                            style={{ backgroundColor: "var(--bg-elevated)" }}
                          >
                            <Archive className="h-3 w-3" />
                            <span>归档</span>
                          </button>
                          <button
                            type="button"
                            onClick={() => void handleSessionAction(s.id, "delete")}
                            className="flex items-center gap-1 rounded-lg bg-red-500/10 px-2 py-1 text-[11px] text-red-500"
                          >
                            <Trash2 className="h-3 w-3" />
                            <span>删除</span>
                          </button>
                        </>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </PanelCard>

          {sessionDetail && (
            <PanelCard
              title={`会话回放审计 · ${sessionDetail.session.title}`}
              actions={
                <button
                  type="button"
                  onClick={() => setSessionDetail(null)}
                  className="rounded-lg px-2.5 py-1 text-xs hover:bg-[var(--bg-hover)]"
                >
                  关闭
                </button>
              }
            >
              <div className="max-h-72 space-y-1.5 overflow-y-auto text-xs">
                {sessionDetail.events.map((ev) => (
                  <div
                    key={ev.seq}
                    className="rounded-lg px-2.5 py-1.5"
                    style={{ backgroundColor: "var(--bg-sidebar)" }}
                  >
                    <span className="font-code mr-2 text-[11px]" style={{ color: "var(--accent)" }}>
                      #{ev.seq} [{ev.event.type}]
                    </span>
                    <span className="font-code text-[11px]" style={{ color: "var(--text-secondary)" }}>
                      {JSON.stringify(ev.event).slice(0, 220)}
                    </span>
                  </div>
                ))}
              </div>
            </PanelCard>
          )}

          <PanelCard title={`自动化例行任务 Routines (${detail.routines.length})`}>
            {detail.routines.length === 0 ? (
              <div className="py-4 text-xs" style={{ color: "var(--text-muted)" }}>
                该工作区暂无例行任务
              </div>
            ) : (
              <div className="space-y-2">
                {detail.routines.map((r) => (
                  <div
                    key={r.id}
                    className="flex flex-wrap items-center justify-between gap-2 rounded-xl px-3 py-2 text-xs"
                    style={{ backgroundColor: "var(--bg-sidebar)" }}
                  >
                    <div>
                      <div className="flex items-center gap-2 font-medium">
                        <span>{r.name}</span>
                        <StatusBadge tone={r.enabled ? "success" : "neutral"} label={r.enabled ? "启用" : "停用"} />
                        {r.scheduleCron && <StatusBadge tone="accent" label={r.scheduleCron} />}
                      </div>
                      <div className="mt-0.5 text-[11px]" style={{ color: "var(--text-secondary)" }}>
                        {r.prompt.slice(0, 120)}
                      </div>
                    </div>
                    {canWrite && (
                      <button
                        type="button"
                        onClick={() => void handleRotateSecret(r.id)}
                        className="flex items-center gap-1 rounded-lg px-2.5 py-1 text-[11px] hover:bg-[var(--bg-hover)]"
                        style={{ backgroundColor: "var(--bg-elevated)" }}
                      >
                        <Key className="h-3 w-3" />
                        <span>轮换 Webhook Secret</span>
                      </button>
                    )}
                  </div>
                ))}
              </div>
            )}
          </PanelCard>
        </>
      )}
    </div>
  );
};
