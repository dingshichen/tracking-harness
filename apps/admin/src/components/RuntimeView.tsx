import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  Archive,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  Key,
  RefreshCw,
  StopCircle,
  Trash2,
  X
} from "lucide-react";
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
  formatSandboxStatusLabel,
  formatSessionStatusLabel
} from "../utils/labels.js";
import {
  AdminModal,
  InlineConfirmAction,
  PanelCard,
  SegmentedControl,
  StatusBadge,
  formatBytes,
  formatDateTime
} from "./AdminPrimitives.js";
import { useAdminToast } from "./AdminToast.js";

type ReplayEventCategory = "all" | "message" | "tool" | "error";

function classifyReplayEvent(event: Record<string, unknown>): Exclude<ReplayEventCategory, "all"> | "other" {
  const type = String(event.type ?? "").toLowerCase();
  if (type.includes("error") || type.includes("fail")) return "error";
  if (type.includes("tool") || type.includes("approval")) return "tool";
  if (
    type.includes("message") ||
    type.includes("token") ||
    type.includes("text") ||
    type.includes("prompt") ||
    type.includes("user") ||
    type.includes("assistant")
  ) {
    return "message";
  }
  return "other";
}

function summarizeReplayEvent(event: Record<string, unknown>): {
  badgeLabel: string;
  badgeTone: "neutral" | "accent" | "warn" | "danger" | "success";
  summary: string;
} {
  const category = classifyReplayEvent(event);
  const type = String(event.type ?? "event");
  const candidateText =
    (typeof event.message === "string" && event.message) ||
    (typeof event.error === "string" && event.error) ||
    (typeof event.content === "string" && event.content) ||
    (typeof event.text === "string" && event.text) ||
    (typeof event.delta === "string" && event.delta) ||
    (typeof event.toolName === "string" && `调用工具 ${event.toolName}`) ||
    (typeof event.name === "string" && event.name) ||
    "";

  if (category === "error") {
    return {
      badgeLabel: "错误",
      badgeTone: "danger",
      summary: candidateText || type
    };
  }
  if (category === "tool") {
    return {
      badgeLabel: "工具调用",
      badgeTone: "accent",
      summary: candidateText || type
    };
  }
  if (category === "message") {
    return {
      badgeLabel: "对话消息",
      badgeTone: "success",
      summary: candidateText || type
    };
  }
  return {
    badgeLabel: type,
    badgeTone: "neutral",
    summary: candidateText || `${Object.keys(event).length} 项字段`
  };
}

function shortSessionIdSuffix(sessionId: string): string {
  const cleaned = sessionId.replace(/^sess_/, "");
  return cleaned.length > 8 ? cleaned.slice(0, 8) : cleaned;
}

/**
 * 会话空间运行数据巡检视图：支持可搜索空间切换、只读安全观测、显式管理员唤醒、结构化弹窗回放审计及 Webhook 密钥轮换。
 * @author ding.shichen
 */
export const RuntimeView: React.FC<{
  client: AdminControlCenterClient;
  canWrite: boolean;
  initialWorkspaceId?: string | null;
}> = ({ client, canWrite, initialWorkspaceId }) => {
  const [spaces, setSpaces] = useState<CloudSessionSpaceSummary[]>([]);
  const [spacesLoaded, setSpacesLoaded] = useState(false);
  const [selectedSessionId, setSelectedSessionId] = useState(initialWorkspaceId ?? "");
  const [detail, setDetail] = useState<CloudSessionSpaceRuntimeDetail | null>(null);
  const [sessionDetail, setSessionDetail] = useState<SessionDetail | null>(null);
  const [replayCategory, setReplayCategory] = useState<ReplayEventCategory>("all");
  const [expandedEventSeqs, setExpandedEventSeqs] = useState<Record<number, boolean>>({});
  const [rotatedSecret, setRotatedSecret] = useState<string | null>(null);
  const [copiedSecret, setCopiedSecret] = useState(false);
  const copiedTimerRef = useRef<number | null>(null);
  const [confirmDeleteSessionId, setConfirmDeleteSessionId] = useState<string | null>(null);
  const [confirmWakeSpace, setConfirmWakeSpace] = useState(false);
  const [wakingSpace, setWakingSpace] = useState(false);
  const [busySessionId, setBusySessionId] = useState<string | null>(null);
  const [rotatingRoutineId, setRotatingRoutineId] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const toast = useAdminToast();
  const inspectReqSeqRef = useRef(0);
  const spacesReqSeqRef = useRef(0);
  const replayReqSeqRef = useRef(0);
  const selectedSessionIdRef = useRef(selectedSessionId);
  selectedSessionIdRef.current = selectedSessionId;

  const resetSpaceTransientState = () => {
    setDetail(null);
    setSessionDetail(null);
    setReplayCategory("all");
    setExpandedEventSeqs({});
    setRotatedSecret(null);
    setCopiedSecret(false);
    setConfirmDeleteSessionId(null);
    setConfirmWakeSpace(false);
    setBusySessionId(null);
    setRotatingRoutineId(null);
  };

  const inspectSpace = async (sessionId: string) => {
    const seq = ++inspectReqSeqRef.current;
    replayReqSeqRef.current += 1;
    resetSpaceTransientState();
    setError(null);
    if (!sessionId) {
      setLoading(false);
      return;
    }
    setLoading(true);
    try {
      const res = await client.getSessionSpaceRuntimeDetail(sessionId);
      if (seq !== inspectReqSeqRef.current) return;
      setDetail(res);
    } catch (err) {
      if (seq !== inspectReqSeqRef.current) return;
      setDetail(null);
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (seq === inspectReqSeqRef.current) {
        setLoading(false);
      }
    }
  };

  const loadSpaces = async () => {
    const seq = ++spacesReqSeqRef.current;
    try {
      const list = await client.listSessionSpaces();
      if (seq !== spacesReqSeqRef.current) return;
      setSpaces(list);
      const preferredRunning = list.find((s) => s.spaceStatus === "running");
      const target =
        initialWorkspaceId && list.some((s) => s.sessionId === initialWorkspaceId)
          ? initialWorkspaceId
          : preferredRunning?.sessionId ?? list[0]?.sessionId ?? "";
      selectedSessionIdRef.current = target;
      setSelectedSessionId(target);
      if (target) {
        await inspectSpace(target);
      } else {
        inspectReqSeqRef.current += 1;
        replayReqSeqRef.current += 1;
        resetSpaceTransientState();
        setLoading(false);
      }
    } catch (err) {
      if (seq !== spacesReqSeqRef.current) return;
      inspectReqSeqRef.current += 1;
      replayReqSeqRef.current += 1;
      resetSpaceTransientState();
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (seq === spacesReqSeqRef.current) {
        setSpacesLoaded(true);
      }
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
    targetSpaceSessionId: string,
    sessionId: string,
    action: "abort" | "archive" | "delete"
  ) => {
    if (!canWrite || !targetSpaceSessionId || targetSpaceSessionId !== selectedSessionIdRef.current) {
      return;
    }
    const spaceSeq = inspectReqSeqRef.current;
    setBusySessionId(sessionId);
    setError(null);
    const actionLabel = action === "abort" ? "中止" : action === "archive" ? "归档" : "删除";
    try {
      await client.cloudSessionAction(targetSpaceSessionId, action);
      if (
        spaceSeq !== inspectReqSeqRef.current ||
        targetSpaceSessionId !== selectedSessionIdRef.current
      ) {
        toast.success(`已${actionLabel}云端会话`);
        return;
      }
      setConfirmDeleteSessionId(null);
      if (action === "delete") {
        await loadSpaces();
      } else {
        await inspectSpace(targetSpaceSessionId);
      }
      toast.success(`已${actionLabel}云端会话`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      toast.error(msg);
    } finally {
      if (spaceSeq === inspectReqSeqRef.current) {
        setBusySessionId(null);
      }
    }
  };

  const handleInspectSession = async (targetSpaceSessionId: string, sessionId: string) => {
    if (!sessionId || !targetSpaceSessionId || targetSpaceSessionId !== selectedSessionIdRef.current) {
      return;
    }
    const spaceSeq = inspectReqSeqRef.current;
    const replaySeq = ++replayReqSeqRef.current;
    try {
      const res = await client.inspectCloudSessionDetail(sessionId);
      if (
        spaceSeq !== inspectReqSeqRef.current ||
        replaySeq !== replayReqSeqRef.current ||
        targetSpaceSessionId !== selectedSessionIdRef.current
      ) {
        return;
      }
      setReplayCategory("all");
      setExpandedEventSeqs({});
      setSessionDetail(res);
    } catch (err) {
      if (
        spaceSeq !== inspectReqSeqRef.current ||
        replaySeq !== replayReqSeqRef.current
      ) {
        return;
      }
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

  const filteredReplayEvents = useMemo(() => {
    if (!sessionDetail) return [];
    if (replayCategory === "all") return sessionDetail.events;
    return sessionDetail.events.filter(
      (ev) => classifyReplayEvent(ev.event as unknown as Record<string, unknown>) === replayCategory
    );
  }, [sessionDetail, replayCategory]);

  const handleWakeSpace = async (sessionId: string) => {
    if (
      !canWrite ||
      typeof client.wakeSessionSpace !== "function" ||
      wakingSpace ||
      !sessionId ||
      sessionId !== selectedSessionIdRef.current
    ) {
      return;
    }
    const spaceSeq = inspectReqSeqRef.current;
    setWakingSpace(true);
    setError(null);
    try {
      await client.wakeSessionSpace(sessionId);
      if (spaceSeq !== inspectReqSeqRef.current || sessionId !== selectedSessionIdRef.current) {
        toast.success("已唤醒云端会话空间");
        return;
      }
      setConfirmWakeSpace(false);
      const list = await client.listSessionSpaces();
      if (spaceSeq !== inspectReqSeqRef.current || sessionId !== selectedSessionIdRef.current) {
        return;
      }
      setSpaces(list);
      await inspectSpace(sessionId);
      toast.success("已唤醒云端会话空间");
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      toast.error(msg);
    } finally {
      setWakingSpace(false);
    }
  };

  const activeDetail = detail && detail.space.sessionId === selectedSessionId ? detail : null;
  const isLocalMode =
    activeDetail?.health?.mode === "local" || activeDetail?.space?.sandboxImage === "local-process";
  const effectiveHealthStatus = activeDetail?.health?.status ?? activeDetail?.space?.spaceStatus;
  const isSpaceOffline = Boolean(
    activeDetail && !activeDetail.health?.ok && activeDetail.space.spaceStatus !== "running"
  );
  const healthBadgeTone: "success" | "neutral" | "warn" | "danger" = activeDetail?.health?.ok
    ? "success"
    : effectiveHealthStatus === "stopped"
      ? "neutral"
      : effectiveHealthStatus === "starting"
        ? "warn"
        : "danger";
  const dbPathLabel =
    activeDetail?.storageStats?.dbPath || (isLocalMode ? ".tracking-harness/harness.db" : "/data/harness.db");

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
            searchable
            disabled={spaces.length === 0}
            placeholder={spacesLoaded ? "暂无会话空间" : "加载中..."}
            searchPlaceholder="搜索空间标题、成员姓名或邮箱..."
            searchAriaLabel="搜索会话空间"
            searchEmptyText="未找到匹配的会话空间"
            value={selectedSessionId}
            onValueChange={(val) => {
              selectedSessionIdRef.current = val;
              setSelectedSessionId(val);
              void inspectSpace(val);
            }}
            className="max-w-xs py-1.5"
            options={spaces.map((sp) => {
              const statusLabel = formatSandboxStatusLabel(sp.spaceStatus);
              const shortId = shortSessionIdSuffix(sp.sessionId);
              return {
                value: sp.sessionId,
                label: `[${statusLabel}] ${sp.title} · ${sp.ownerEmail || sp.ownerUserId} (${shortId})`,
                searchKeywords: `${statusLabel} ${sp.spaceStatus} ${sp.title} ${sp.ownerDisplayName ?? ""} ${sp.ownerEmail ?? ""} ${sp.ownerUserId} ${sp.sessionId}`
              };
            })}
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
            <Button
              variant="secondary"
              size="xs"
              data-testid="runtime-copy-rotated-secret-btn"
              onClick={() => void handleCopyRotatedSecret()}
              className="gap-1 font-normal"
            >
              {copiedSecret ? <Check className="h-3 w-3 text-accent" /> : <Copy className="h-3 w-3" />}
              <span>{copiedSecret ? "已复制" : "复制密钥"}</span>
            </Button>
            <Button
              variant="secondary"
              size="xs"
              data-testid="runtime-dismiss-rotated-secret-btn"
              aria-label="隐藏并清除已轮换的 Webhook 密钥"
              title="隐藏密钥"
              onClick={handleDismissRotatedSecret}
              className="gap-1 font-normal"
            >
              <X className="h-3 w-3" />
              <span>隐藏</span>
            </Button>
          </div>
        </div>
      )}

      {spacesLoaded && !loading && !error && spaces.length === 0 && (
        <PanelCard>
          <div
            data-testid="admin-runtime-empty-state"
            className="py-6 text-center text-xs text-fg-muted"
          >
            暂无会话空间
          </div>
        </PanelCard>
      )}

      {activeDetail && (
        <>
          <PanelCard
            title={isLocalMode ? "本地运行存储" : "沙箱持久卷"}
            actions={
              isSpaceOffline && canWrite && typeof client.wakeSessionSpace === "function" ? (
                confirmWakeSpace ? (
                  <div
                    className="flex shrink-0 items-center gap-1.5 whitespace-nowrap"
                    data-testid="runtime-wake-confirm"
                  >
                    <Button
                      variant="primary"
                      size="xs"
                      disabled={wakingSpace}
                      loading={wakingSpace}
                      onClick={() => void handleWakeSpace(activeDetail.space.sessionId)}
                      className="whitespace-nowrap"
                    >
                      确认唤醒
                    </Button>
                    <Button
                      variant="secondary"
                      size="xs"
                      disabled={wakingSpace}
                      onClick={() => setConfirmWakeSpace(false)}
                      className="whitespace-nowrap font-normal"
                    >
                      取消
                    </Button>
                  </div>
                ) : (
                  <Button
                    variant="secondary"
                    size="xs"
                    data-testid="runtime-wake-space-btn"
                    disabled={wakingSpace}
                    onClick={() => setConfirmWakeSpace(true)}
                    className="shrink-0 whitespace-nowrap font-normal"
                  >
                    唤醒并巡检
                  </Button>
                )
              ) : undefined
            }
          >
            <div className="grid grid-cols-2 gap-3 text-xs md:grid-cols-5">
              <div>
                <div className="text-fg-muted">
                  {isLocalMode ? "本地进程健康" : "容器健康状态"}
                </div>
                <div className="mt-1 flex flex-wrap items-center gap-1.5">
                  <StatusBadge
                    tone={healthBadgeTone}
                    label={formatHealthStatusLabel(activeDetail.health?.ok, effectiveHealthStatus)}
                  />
                  {activeDetail.health?.mode && (
                    <StatusBadge tone="neutral" label={formatRuntimeModeLabel(activeDetail.health.mode)} />
                  )}
                </div>
              </div>
              <div>
                <div className="text-fg-muted">数据库大小</div>
                <div className="font-code mt-1 font-semibold" data-testid="runtime-db-bytes">
                  {activeDetail.storageStats ? formatBytes(activeDetail.storageStats.dbBytes) : "—"}
                </div>
              </div>
              <div>
                <div className="text-fg-muted">空间 / 数据卷占用</div>
                <div className="font-code mt-1 font-semibold" data-testid="runtime-workspace-data-bytes">
                  {activeDetail.storageStats
                    ? `${formatBytes(activeDetail.storageStats.workspaceBytes)} / ${formatBytes(activeDetail.storageStats.dataBytes)}`
                    : "—"}
                </div>
              </div>
              <div>
                <div className="text-fg-muted">会话数 / 文件数</div>
                <div className="font-code mt-1 font-semibold" data-testid="runtime-counts">
                  {`${activeDetail.sessions.length} / ${activeDetail.storageStats?.fileCount ?? 0}`}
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

          <PanelCard title={`会话列表 (${activeDetail.sessions.length})`}>
            {activeDetail.sessions.length === 0 ? (
              <div className="py-4 text-xs text-fg-muted">
                该会话空间暂无记录
              </div>
            ) : (
              <div className="space-y-2">
                {activeDetail.sessions.map((s) => (
                  <div
                    key={s.id}
                    className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-subtle bg-sidebar px-3 py-2.5 text-xs"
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
                      <div className="font-code mt-0.5 text-[11px] text-fg-muted">
                        ID: {s.id} · 序号: {s.lastSeq} · 更新于 {formatDateTime(s.updatedAt)}
                      </div>
                    </div>
                    <div className="flex shrink-0 items-center gap-1.5 whitespace-nowrap">
                      <Button
                        variant="secondary"
                        size="xs"
                        onClick={() => void handleInspectSession(activeDetail.space.sessionId, s.id)}
                        className="whitespace-nowrap font-normal"
                      >
                        查看消息 ({s.lastSeq})
                      </Button>
                      {canWrite && (
                        <>
                          {s.status === "running" && (
                            <Button
                              variant="secondary"
                              size="xs"
                              disabled={busySessionId === s.id}
                              onClick={() =>
                                void handleSessionAction(activeDetail.space.sessionId, s.id, "abort")
                              }
                              className="gap-1 whitespace-nowrap font-normal text-status-warn-fg"
                            >
                              <StopCircle className="h-3 w-3" />
                              <span>中止</span>
                            </Button>
                          )}
                          {!s.isArchived && (
                            <Button
                              variant="secondary"
                              size="xs"
                              disabled={busySessionId === s.id}
                              onClick={() =>
                                void handleSessionAction(activeDetail.space.sessionId, s.id, "archive")
                              }
                              className="gap-1 whitespace-nowrap font-normal"
                            >
                              <Archive className="h-3 w-3" />
                              <span>归档</span>
                            </Button>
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
                            onConfirm={() =>
                              void handleSessionAction(activeDetail.space.sessionId, s.id, "delete")
                            }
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

          <PanelCard title={`自动化例行任务 (${activeDetail.routines.length})`}>
            {activeDetail.routines.length === 0 ? (
              <div className="py-4 text-xs text-fg-muted">
                该会话空间暂无例行任务
              </div>
            ) : (
              <div className="space-y-2">
                {activeDetail.routines.map((r) => (
                  <div
                    key={r.id}
                    data-testid={`admin-routine-item-${r.id}`}
                    className={`flex flex-wrap items-center justify-between gap-2 rounded-xl border border-subtle bg-sidebar px-3 py-2.5 text-xs ${
                      r.enabled ? "" : "opacity-65"
                    }`}
                  >
                    <div className="min-w-0 flex-1 space-y-1">
                      <div className="flex flex-wrap items-center gap-2 font-medium">
                        <span className="text-fg">{r.name}</span>
                        <StatusBadge tone={r.enabled ? "success" : "neutral"} label={r.enabled ? "启用" : "停用"} />
                        {r.webhookEnabled && (
                          <StatusBadge tone="accent" label="Webhook 已启用" />
                        )}
                      </div>
                      <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-fg-secondary">
                        {r.scheduleCron && (
                          <span className="font-code text-fg-muted">
                            {r.scheduleCron}（{formatRoutineTimezoneLabel(r.scheduleTimezone)}）
                          </span>
                        )}
                        {r.scheduleCron && r.prompt && <span className="text-fg-muted">·</span>}
                        <span className="truncate">{r.prompt.slice(0, 120)}</span>
                      </div>
                    </div>
                    {canWrite && r.webhookEnabled && (
                      <Button
                        variant="secondary"
                        size="xs"
                        disabled={rotatingRoutineId === r.id}
                        onClick={() => void handleRotateSecret(r.id)}
                        className="shrink-0 gap-1 whitespace-nowrap font-normal"
                      >
                        <Key className="h-3 w-3" />
                        <span>轮换 Webhook 密钥</span>
                      </Button>
                    )}
                  </div>
                ))}
              </div>
            )}
          </PanelCard>
        </>
      )}

      <AdminModal
        open={Boolean(sessionDetail)}
        data-testid="runtime-session-replay-modal"
        maxWidthClass="max-w-3xl"
        title={sessionDetail ? `会话回放审计 · ${sessionDetail.session.title}` : "会话回放审计"}
        subtitle={
          sessionDetail
            ? `共 ${sessionDetail.events.length} 条事件 · ID: ${sessionDetail.session.id}`
            : undefined
        }
        onClose={() => setSessionDetail(null)}
      >
        {sessionDetail && (
          <div className="space-y-3 text-xs">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <SegmentedControl
                size="xs"
                ariaLabel="按事件类型筛选回放"
                testId="runtime-replay-filter"
                value={replayCategory}
                onChange={setReplayCategory}
                options={[
                  { value: "all", label: `全部 (${sessionDetail.events.length})` },
                  { value: "message", label: "对话消息" },
                  { value: "tool", label: "工具调用" },
                  { value: "error", label: "错误" }
                ]}
              />
            </div>

            {filteredReplayEvents.length === 0 ? (
              <div className="py-6 text-center text-xs text-fg-muted">
                {sessionDetail.snapshotUnavailable
                  ? "当前空间已停止且暂无离线快照，需容器运行后查看完整事件回放"
                  : "暂无匹配的事件记录"}
              </div>
            ) : (
              <div className="space-y-1.5">
                {filteredReplayEvents.map((ev) => {
                  const eventObj = ev.event as unknown as Record<string, unknown>;
                  const meta = summarizeReplayEvent(eventObj);
                  const isOpen = Boolean(expandedEventSeqs[ev.seq]);
                  return (
                    <div
                      key={ev.seq}
                      data-testid={`runtime-replay-event-${ev.seq}`}
                      className="rounded-xl border border-subtle bg-sidebar"
                    >
                      <button
                        type="button"
                        aria-expanded={isOpen}
                        onClick={() =>
                          setExpandedEventSeqs((prev) => ({ ...prev, [ev.seq]: !prev[ev.seq] }))
                        }
                        className="flex w-full cursor-pointer items-center justify-between gap-2 px-3 py-2 text-left transition hover:bg-hover/60"
                      >
                        <div className="flex min-w-0 flex-1 items-center gap-2">
                          <span className="font-code shrink-0 text-[11px] text-fg-muted">
                            #{ev.seq}
                          </span>
                          <StatusBadge tone={meta.badgeTone} label={meta.badgeLabel} />
                          <span className="font-code shrink-0 text-[11px] text-fg-muted">
                            {ev.event.type}
                          </span>
                          <span className="min-w-0 flex-1 truncate text-fg-secondary">
                            {meta.summary}
                          </span>
                        </div>
                        {isOpen ? (
                          <ChevronDown className="h-3.5 w-3.5 shrink-0 text-fg-muted" />
                        ) : (
                          <ChevronRight className="h-3.5 w-3.5 shrink-0 text-fg-muted" />
                        )}
                      </button>
                      {isOpen && (
                        <div className="border-t border-subtle px-3 py-2">
                          <pre
                            data-testid={`runtime-replay-event-payload-${ev.seq}`}
                            className="slim-scroll font-code max-h-64 overflow-auto whitespace-pre-wrap break-all text-[11px] leading-relaxed text-fg"
                          >
                            {JSON.stringify(ev.event, null, 2)}
                          </pre>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        )}
      </AdminModal>
    </div>
  );
};
