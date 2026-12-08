import React, { useEffect, useRef, useState } from "react";
import { Archive, Check, Copy, Key, RefreshCw, StopCircle, Trash2, X } from "lucide-react";
import {
  formatRoutineTimezoneLabel,
  type CloudSessionSpaceRuntimeDetail,
  type CloudSessionSpaceSummary,
  type SessionDetail
} from "@tracking-harness/protocol";
import type { AdminControlCenterClient } from "../api/admin-client.js";
import { Button, Select } from "@tracking-harness/ui/primitives";
import {
  formatHealthStatusLabel,
  formatRuntimeModeLabel,
  formatSessionStatusLabel
} from "../utils/labels.js";
import {
  InlineConfirmAction,
  PanelCard,
  StatusBadge,
  formatBytes,
  formatDateTime
} from "./AdminPrimitives.js";
import { useAdminToast } from "./AdminToast.js";

/**
 * 会话空间运行数据巡检视图：经由中控执行网关内部 Token 代理 RPC 查询独立容器 SQLite 存储、会话消息、例行任务及 Webhook 密钥轮换。
 * @author ding.shichen
 */
export const RuntimeView: React.FC<{
  client: AdminControlCenterClient;
  canWrite: boolean;
  initialWorkspaceId?: string | null;
}> = ({ client, canWrite, initialWorkspaceId }) => {
  const [spaces, setSpaces] = useState<CloudSessionSpaceSummary[]>([]);
  const [selectedSessionId, setSelectedSessionId] = useState(initialWorkspaceId ?? "");
  const [detail, setDetail] = useState<CloudSessionSpaceRuntimeDetail | null>(null);
  const [sessionDetail, setSessionDetail] = useState<SessionDetail | null>(null);
  const [rotatedSecret, setRotatedSecret] = useState<string | null>(null);
  const [copiedSecret, setCopiedSecret] = useState(false);
  const copiedTimerRef = useRef<number | null>(null);
  const [confirmDeleteSessionId, setConfirmDeleteSessionId] = useState<string | null>(null);
  const [busySessionId, setBusySessionId] = useState<string | null>(null);
  const [rotatingRoutineId, setRotatingRoutineId] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const toast = useAdminToast();

  const inspectSpace = async (sessionId: string) => {
    if (!sessionId) return;
    setLoading(true);
    setError(null);
    setSessionDetail(null);
    setRotatedSecret(null);
    setCopiedSecret(false);
    setConfirmDeleteSessionId(null);
    try {
      const res = await client.getSessionSpaceRuntimeDetail(sessionId);
      setDetail(res);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  };

  const loadSpaces = async () => {
    try {
      const list = await client.listSessionSpaces();
      setSpaces(list);
      const target =
        initialWorkspaceId && list.some((s) => s.sessionId === initialWorkspaceId)
          ? initialWorkspaceId
          : list[0]?.sessionId ?? "";
      setSelectedSessionId(target);
      if (target) {
        await inspectSpace(target);
      } else {
        setDetail(null);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  useEffect(() => {
    void loadSpaces();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialWorkspaceId]);

  useEffect(() => {
    return () => {
      if (copiedTimerRef.current !== null) {
        window.clearTimeout(copiedTimerRef.current);
      }
    };
  }, []);

  const handleSessionAction = async (
    sessionId: string,
    action: "abort" | "archive" | "delete"
  ) => {
    if (!canWrite || !selectedSessionId) return;
    setBusySessionId(sessionId);
    setError(null);
    const actionLabel = action === "abort" ? "中止" : action === "archive" ? "归档" : "删除";
    try {
      await client.cloudSessionAction(selectedSessionId, action);
      setConfirmDeleteSessionId(null);
      if (action === "delete") {
        await loadSpaces();
      } else {
        await inspectSpace(selectedSessionId);
      }
      toast.success(`已${actionLabel}云端会话`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      toast.error(msg);
    } finally {
      setBusySessionId(null);
    }
  };

  const handleInspectSession = async (sessionId: string) => {
    if (!sessionId) return;
    try {
      const res = await client.inspectCloudSessionDetail(sessionId);
      setSessionDetail(res);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      toast.error(msg);
    }
  };

  const handleRotateSecret = async (routineId: string) => {
    if (!canWrite) return;
    setRotatingRoutineId(routineId);
    setError(null);
    setRotatedSecret(null);
    setCopiedSecret(false);
    try {
      const res = await client.rotateCloudRoutineSecret(routineId);
      setRotatedSecret(res.webhookSecret);
      toast.success("已轮换 Webhook 密钥，请及时复制保存");
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      toast.error(msg);
    } finally {
      setRotatingRoutineId(null);
    }
  };

  const handleCopyRotatedSecret = async () => {
    if (!rotatedSecret) return;
    try {
      await navigator.clipboard.writeText(rotatedSecret);
      setCopiedSecret(true);
      toast.success("已复制 Webhook 密钥到剪贴板");
      if (copiedTimerRef.current !== null) {
        window.clearTimeout(copiedTimerRef.current);
      }
      copiedTimerRef.current = window.setTimeout(() => {
        setCopiedSecret(false);
      }, 2500);
    } catch {
      // 忽略剪贴板受限异常
    }
  };

  const handleDismissRotatedSecret = () => {
    setRotatedSecret(null);
    setCopiedSecret(false);
  };

  const isLocalMode =
    detail?.health?.mode === "local" || detail?.space?.sandboxImage === "local-process";
  const dbPathLabel =
    detail?.storageStats?.dbPath || (isLocalMode ? ".tracking-harness/harness.db" : "/data/harness.db");

  return (
    <div className="space-y-4" data-testid="admin-runtime-view">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h1 className="font-editorial text-xl font-semibold">运行数据巡检</h1>
        <div className="flex items-center gap-2">
          <Select
            aria-label="选择要巡检的会话空间"
            surface="elevated"
            controlSize="md"
            alignWidth="content"
            value={selectedSessionId}
            onValueChange={(val) => {
              setSelectedSessionId(val);
              void inspectSpace(val);
            }}
            className="py-1.5"
            options={spaces.map((sp) => ({
              value: sp.sessionId,
              label: `${sp.title} (${sp.ownerEmail || sp.ownerUserId})`
            }))}
          />
          <Button
            variant="secondary"
            size="md"
            disabled={loading || !selectedSessionId}
            onClick={() => void inspectSpace(selectedSessionId)}
            className="px-3 py-1.5 font-normal"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
            <span>实时拉取</span>
          </Button>
        </div>
      </div>

      {error && (
        <div role="alert" className="rounded-xl bg-danger/10 px-3 py-2 text-xs text-danger">
          {error}
        </div>
      )}

      {rotatedSecret && (
        <div
          role="status"
          data-testid="runtime-rotated-secret-banner"
          className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-subtle bg-elevated px-3 py-2 text-xs text-fg"
        >
          <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
            <span className="font-medium text-accent">新的 Webhook 密钥（仅展示一次，请妥善保存）：</span>
            <code
              data-testid="runtime-rotated-secret-value"
              className="font-code break-all rounded-lg bg-sidebar px-2 py-0.5 text-[11px]"
            >
              {rotatedSecret}
            </code>
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            <button
              type="button"
              data-testid="runtime-copy-rotated-secret-btn"
              onClick={() => void handleCopyRotatedSecret()}
              className="flex items-center gap-1 rounded-lg border border-subtle bg-sidebar px-2 py-1 text-[11px] hover:bg-hover"
            >
              {copiedSecret ? <Check className="h-3 w-3 text-accent" /> : <Copy className="h-3 w-3" />}
              <span>{copiedSecret ? "已复制" : "复制密钥"}</span>
            </button>
            <button
              type="button"
              data-testid="runtime-dismiss-rotated-secret-btn"
              aria-label="隐藏并清除已轮换的 Webhook 密钥"
              title="隐藏密钥"
              onClick={handleDismissRotatedSecret}
              className="flex items-center gap-1 rounded-lg border border-subtle bg-sidebar px-2 py-1 text-[11px] hover:bg-hover"
            >
              <X className="h-3 w-3" />
              <span>隐藏</span>
            </button>
          </div>
        </div>
      )}

      {detail && (
        <>
          <PanelCard
            title={isLocalMode ? "本地运行存储" : "沙箱持久卷"}
          >
            <div className="grid grid-cols-2 gap-3 text-xs md:grid-cols-5">
              <div>
                <div className="text-fg-muted">
                  {isLocalMode ? "本地进程健康" : "容器健康状态"}
                </div>
                <div className="mt-1 flex flex-wrap items-center gap-1.5">
                  <StatusBadge
                    tone={detail.health?.ok ? "success" : "danger"}
                    label={formatHealthStatusLabel(detail.health?.ok)}
                  />
                  {detail.health?.mode && (
                    <StatusBadge tone="neutral" label={formatRuntimeModeLabel(detail.health.mode)} />
                  )}
                </div>
              </div>
              <div>
                <div className="text-fg-muted">数据库大小</div>
                <div className="font-code mt-1 font-semibold" data-testid="runtime-db-bytes">
                  {detail.storageStats ? formatBytes(detail.storageStats.dbBytes) : "—"}
                </div>
              </div>
              <div>
                <div className="text-fg-muted">空间 / 数据卷占用</div>
                <div className="font-code mt-1 font-semibold" data-testid="runtime-workspace-data-bytes">
                  {detail.storageStats
                    ? `${formatBytes(detail.storageStats.workspaceBytes)} / ${formatBytes(detail.storageStats.dataBytes)}`
                    : "—"}
                </div>
              </div>
              <div>
                <div className="text-fg-muted">会话数 / 文件数</div>
                <div className="font-code mt-1 font-semibold" data-testid="runtime-counts">
                  {`${detail.sessions.length} / ${detail.storageStats?.fileCount ?? 0}`}
                </div>
              </div>
              <div>
                <div className="text-fg-muted">
                  {isLocalMode ? "本地数据库路径" : "持久卷路径"}
                </div>
                <div
                  className="font-code mt-1 truncate text-[11px]"
                  title={dbPathLabel}
                  data-testid="runtime-db-path"
                >
                  {dbPathLabel}
                </div>
              </div>
            </div>
          </PanelCard>

          <PanelCard title={`会话列表 (${detail.sessions.length})`}>
            {detail.sessions.length === 0 ? (
              <div className="py-4 text-xs text-fg-muted">
                该会话空间暂无记录
              </div>
            ) : (
              <div className="space-y-2">
                {detail.sessions.map((s) => (
                  <div
                    key={s.id}
                    className="flex flex-wrap items-center justify-between gap-2 rounded-xl px-3 py-2 text-xs bg-sidebar"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex min-w-0 items-center gap-2 font-medium">
                        <span className="min-w-0 truncate" title={s.title}>
                          {s.title}
                        </span>
                        <StatusBadge
                          tone={s.status === "running" ? "accent" : s.status === "error" ? "danger" : "neutral"}
                          label={formatSessionStatusLabel(s.status)}
                        />
                        {s.isArchived && <StatusBadge tone="neutral" label="已归档" />}
                      </div>
                      <div className="font-code text-[11px] text-fg-muted">
                        ID: {s.id} · 序号: {s.lastSeq} · 更新于 {formatDateTime(s.updatedAt)}
                      </div>
                    </div>
                    <div className="flex shrink-0 items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() => void handleInspectSession(s.id)}
                        className="rounded-lg bg-elevated px-2.5 py-1 text-[11px] hover:bg-hover"
                      >
                        查看消息 ({s.lastSeq})
                      </button>
                      {canWrite && (
                        <>
                          {s.status === "running" && (
                            <button
                              type="button"
                              disabled={busySessionId === s.id}
                              onClick={() => void handleSessionAction(s.id, "abort")}
                              className="flex items-center gap-1 rounded-lg bg-elevated px-2 py-1 text-[11px] text-warn hover:bg-warn/10 disabled:opacity-50"
                            >
                              <StopCircle className="h-3 w-3" />
                              <span>中止</span>
                            </button>
                          )}
                          {!s.isArchived && (
                            <button
                              type="button"
                              disabled={busySessionId === s.id}
                              onClick={() => void handleSessionAction(s.id, "archive")}
                              className="flex items-center gap-1 rounded-lg bg-elevated px-2 py-1 text-[11px] hover:bg-hover disabled:opacity-50"
                            >
                              <Archive className="h-3 w-3" />
                              <span>归档</span>
                            </button>
                          )}
                          <InlineConfirmAction
                            confirming={confirmDeleteSessionId === s.id}
                            busy={busySessionId === s.id}
                            triggerLabel="删除"
                            triggerAriaLabel={`删除会话 ${s.title}`}
                            triggerIcon={<Trash2 className="h-3 w-3" />}
                            confirmLabel="确认删除"
                            confirmAriaLabel={`确认删除会话 ${s.title}`}
                            confirmIcon={<Trash2 className="h-3 w-3" />}
                            testId={`delete-confirm-${s.id}`}
                            onRequestConfirm={() => setConfirmDeleteSessionId(s.id)}
                            onConfirm={() => void handleSessionAction(s.id, "delete")}
                            onCancel={() => setConfirmDeleteSessionId(null)}
                          />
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
                  className="rounded-lg px-2.5 py-1 text-xs hover:bg-hover"
                >
                  关闭
                </button>
              }
            >
              <div className="max-h-72 space-y-1.5 overflow-y-auto text-xs">
                {sessionDetail.events.map((ev) => (
                  <div
                    key={ev.seq}
                    className="rounded-lg px-2.5 py-1.5 bg-sidebar"
                  >
                    <span className="font-code mr-2 text-[11px] text-accent">
                      #{ev.seq} [{ev.event.type}]
                    </span>
                    <span className="font-code text-[11px] text-fg-secondary">
                      {JSON.stringify(ev.event).slice(0, 220)}
                    </span>
                  </div>
                ))}
              </div>
            </PanelCard>
          )}

          <PanelCard title={`自动化例行任务 (${detail.routines.length})`}>
            {detail.routines.length === 0 ? (
              <div className="py-4 text-xs text-fg-muted">
                该会话空间暂无例行任务
              </div>
            ) : (
              <div className="space-y-2">
                {detail.routines.map((r) => (
                  <div
                    key={r.id}
                    data-testid={`admin-routine-item-${r.id}`}
                    className="flex flex-wrap items-center justify-between gap-2 rounded-xl px-3 py-2 text-xs bg-sidebar"
                  >
                    <div>
                      <div className="flex flex-wrap items-center gap-2 font-medium">
                        <span>{r.name}</span>
                        <StatusBadge tone={r.enabled ? "success" : "neutral"} label={r.enabled ? "启用" : "停用"} />
                        <StatusBadge
                          tone={r.webhookEnabled ? "accent" : "neutral"}
                          label={r.webhookEnabled ? "Webhook 已启用" : "Webhook 未启用"}
                        />
                        {r.scheduleCron && (
                          <StatusBadge
                            tone="accent"
                            label={`${r.scheduleCron}（${formatRoutineTimezoneLabel(r.scheduleTimezone)}）`}
                          />
                        )}
                      </div>
                      <div className="mt-0.5 text-[11px] text-fg-secondary">
                        {r.prompt.slice(0, 120)}
                      </div>
                    </div>
                    {canWrite && (
                      r.webhookEnabled ? (
                        <button
                          type="button"
                          disabled={rotatingRoutineId === r.id}
                          onClick={() => void handleRotateSecret(r.id)}
                          className="flex items-center gap-1 rounded-lg bg-elevated px-2.5 py-1 text-[11px] hover:bg-hover disabled:opacity-50"
                        >
                          <Key className="h-3 w-3" />
                          <span>轮换 Webhook 密钥</span>
                        </button>
                      ) : (
                        <span
                          className="rounded-lg px-2.5 py-1 text-[11px] text-fg-muted bg-elevated"
                        >
                          未启用 Webhook（不可轮换密钥）
                        </span>
                      )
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
