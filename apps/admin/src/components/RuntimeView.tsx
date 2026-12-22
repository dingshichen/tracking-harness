import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  Archive,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  Key,
  MoreHorizontal,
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
import { Button, DropdownButton, Select } from "@tracking-harness/ui/primitives";
import {
  formatBotRoutineStatusLabel,
  formatHealthStatusLabel,
  formatRuntimeModeLabel,
  formatSandboxStatusLabel,
  formatSessionStatusLabel
} from "../utils/labels.js";
import {
  AdminModal,
  PanelCard,
  SegmentedControl,
  StatusBadge,
  formatBytes,
  formatDateTime
} from "./AdminPrimitives.js";
import { useAdminToast } from "./AdminToast.js";

type ReplayEventCategory = "all" | "message" | "tool" | "error";

type PendingRuntimeConfirm =
  | {
      kind: "abort_session";
      spaceSessionId: string;
      sessionId: string;
      sessionTitle: string;
    }
  | {
      kind: "delete_session";
      spaceSessionId: string;
      sessionId: string;
      sessionTitle: string;
    }
  | {
      kind: "rotate_routine_secret";
      spaceSessionId: string;
      routineId: string;
      routineName: string;
    };

const REPLAY_EVENT_TYPE_LABELS: Record<string, string> = {
  "session.status": "会话状态变更",
  "session.permission_mode_changed": "权限模式变更",
  "session.rewound": "会话回溯",
  "message.user": "用户消息",
  message: "对话消息",
  "token.delta": "回复片段",
  "reasoning.delta": "推理过程",
  "message.completed": "回复完成",
  "usage.recorded": "用量记录",
  "tool.started": "工具开始",
  "tool.updated": "工具进展",
  "tool.output": "工具输出",
  "tool.completed": "工具完成",
  tool_call: "工具调用",
  tool_result: "工具结果",
  "todo.updated": "待办更新",
  "clarification.requested": "请求澄清",
  "approval.requested": "请求审批",
  "takeover.requested": "请求人工接管",
  "takeover.resolved": "人工接管结束",
  "diff.recorded": "文件变更",
  "artifact.emitted": "产物输出",
  "context.snapshot": "上下文快照",
  "context.compacted": "上下文压缩",
  "steer.accepted": "指令介入",
  "sidechat.delta": "侧边对话",
  "subagent.delta": "子代理输出",
  "routine.triggered": "例行任务触发",
  "checkpoint.recorded": "检查点记录",
  "control.transferred": "控制权移交",
  "mcp.warning": "MCP 告警",
  "trace.run.updated": "运行追踪",
  "trace.span.updated": "步骤追踪",
  "bot.ticket.updated": "工单更新",
  "bot.attention.requested": "请求人工关注",
  "bot.attention.resolved": "人工关注已处理",
  "bot.router.state": "调度状态",
  "bot.notice": "系统通知",
  "bot.file.produced": "生成产物文件",
  "file.produced": "生成文件",
  "background_task.started": "后台任务启动",
  "background_task.updated": "后台任务更新",
  "background_task.output": "后台任务输出",
  "background_task.completed": "后台任务完成",
  error: "执行错误"
};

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
    type.includes("assistant") ||
    type.includes("reasoning")
  ) {
    return "message";
  }
  return "other";
}

function formatReplayEventTypeLabel(rawType: string): string {
  const normalized = rawType.trim().toLowerCase();
  if (!normalized) return "系统事件";
  const exact = REPLAY_EVENT_TYPE_LABELS[normalized];
  if (exact) return exact;
  if (normalized.includes("error") || normalized.includes("fail")) return "执行错误";
  if (normalized.includes("tool") || normalized.includes("approval")) return "工具调用";
  if (
    normalized.includes("message") ||
    normalized.includes("token") ||
    normalized.includes("text") ||
    normalized.includes("prompt") ||
    normalized.includes("user") ||
    normalized.includes("assistant") ||
    normalized.includes("reasoning")
  ) {
    return "对话消息";
  }
  if (normalized.startsWith("session.")) return "会话事件";
  if (normalized.startsWith("background_task.")) return "后台任务";
  if (normalized.startsWith("bot.")) return "Bot 事件";
  if (normalized.startsWith("context.")) return "上下文事件";
  if (normalized.startsWith("trace.")) return "执行追踪";
  if (/^[a-z0-9_.:-]+$/i.test(rawType)) return "系统事件";
  return rawType;
}

function summarizeReplayEvent(event: Record<string, unknown>): {
  badgeLabel: string;
  badgeTone: "neutral" | "accent" | "warn" | "danger" | "success";
  summary: string;
} {
  const category = classifyReplayEvent(event);
  const rawType = String(event.type ?? "");
  const badgeLabel = formatReplayEventTypeLabel(rawType);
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
      badgeLabel,
      badgeTone: "danger",
      summary: candidateText || `${Object.keys(event).length} 项字段`
    };
  }
  if (category === "tool") {
    return {
      badgeLabel,
      badgeTone: "accent",
      summary: candidateText || `${Object.keys(event).length} 项字段`
    };
  }
  if (category === "message") {
    return {
      badgeLabel,
      badgeTone: "success",
      summary: candidateText || `${Object.keys(event).length} 项字段`
    };
  }
  return {
    badgeLabel,
    badgeTone: rawType.toLowerCase().includes("warning") ? "warn" : "neutral",
    summary: candidateText || `${Object.keys(event).length} 项字段`
  };
}

function getRoutineStatusTextClass(status: string | undefined, enabled: boolean): string {
  if (!enabled) return "text-fg-muted";
  switch (status) {
    case "ok":
    case "success":
      return "text-status-success-fg";
    case "failed":
    case "error":
      return "text-danger";
    case "running":
      return "text-status-accent-fg";
    default:
      return "text-fg-muted";
  }
}

function shortSessionIdSuffix(sessionId: string): string {
  const cleaned = sessionId.replace(/^sess_/, "");
  return cleaned.length > 8 ? cleaned.slice(0, 8) : cleaned;
}

async function copyTextWithFallback(text: string): Promise<void> {
  if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return;
    } catch {
      // 剪贴板 API 不可用或被拦截时回退至 execCommand
    }
  }
  if (typeof document !== "undefined" && typeof document.execCommand === "function") {
    const textarea = document.createElement("textarea");
    textarea.value = text;
    textarea.setAttribute("readonly", "true");
    textarea.style.position = "fixed";
    textarea.style.top = "-9999px";
    textarea.style.left = "-9999px";
    textarea.style.opacity = "0";
    document.body.appendChild(textarea);
    try {
      textarea.focus();
      textarea.select();
      const copied = document.execCommand("copy");
      if (copied) return;
    } finally {
      document.body.removeChild(textarea);
    }
  }
  throw new Error("当前浏览器环境不支持自动复制，请手动选择复制");
}

/**
 * 会话空间运行数据巡检视图：支持可搜索空间切换、只读安全观测、显式管理员唤醒、结构化弹窗回放审计及高危两步确认。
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
  const [copiedEventSeq, setCopiedEventSeq] = useState<number | null>(null);
  const [rotatedSecret, setRotatedSecret] = useState<string | null>(null);
  const [copiedSecret, setCopiedSecret] = useState(false);
  const copiedTimerRef = useRef<number | null>(null);
  const copiedEventTimerRef = useRef<number | null>(null);
  const [pendingConfirm, setPendingConfirm] = useState<PendingRuntimeConfirm | null>(null);
  const [confirmWakeSpace, setConfirmWakeSpace] = useState(false);
  const [wakingSpace, setWakingSpace] = useState(false);
  const [busySessionId, setBusySessionId] = useState<string | null>(null);
  const [inspectingSessionId, setInspectingSessionId] = useState<string | null>(null);
  const [rotatingRoutineId, setRotatingRoutineId] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const toast = useAdminToast();
  const inspectReqSeqRef = useRef(0);
  const spacesReqSeqRef = useRef(0);
  const replayReqSeqRef = useRef(0);
  const inspectingSessionIdRef = useRef<string | null>(null);
  const selectedSessionIdRef = useRef(selectedSessionId);
  selectedSessionIdRef.current = selectedSessionId;

  const resetSpaceTransientState = () => {
    setDetail(null);
    setSessionDetail(null);
    setReplayCategory("all");
    setExpandedEventSeqs({});
    setCopiedEventSeq(null);
    setRotatedSecret(null);
    setCopiedSecret(false);
    setPendingConfirm(null);
    setConfirmWakeSpace(false);
    setBusySessionId(null);
    inspectingSessionIdRef.current = null;
    setInspectingSessionId(null);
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
      if (copiedEventTimerRef.current !== null) {
        window.clearTimeout(copiedEventTimerRef.current);
      }
    };
  }, []);

  const handleSessionAction = async (
    targetSpaceSessionId: string,
    sessionId: string,
    action: "abort" | "archive" | "delete"
  ) => {
    if (
      !canWrite ||
      !targetSpaceSessionId ||
      !sessionId ||
      targetSpaceSessionId !== selectedSessionIdRef.current
    ) {
      return;
    }
    const spaceSeq = inspectReqSeqRef.current;
    setBusySessionId(sessionId);
    setError(null);
    const actionLabel = action === "abort" ? "中止" : action === "archive" ? "归档" : "删除";
    try {
      await client.cloudSessionAction(sessionId, action);
      if (
        spaceSeq !== inspectReqSeqRef.current ||
        targetSpaceSessionId !== selectedSessionIdRef.current
      ) {
        toast.success(`已${actionLabel}云端会话`);
        return;
      }
      setPendingConfirm(null);
      if (action === "delete" && sessionId === targetSpaceSessionId) {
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
    if (
      !sessionId ||
      !targetSpaceSessionId ||
      targetSpaceSessionId !== selectedSessionIdRef.current ||
      inspectingSessionIdRef.current === sessionId
    ) {
      return;
    }
    const spaceSeq = inspectReqSeqRef.current;
    const replaySeq = ++replayReqSeqRef.current;
    inspectingSessionIdRef.current = sessionId;
    setInspectingSessionId(sessionId);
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
      setCopiedEventSeq(null);
      setSessionDetail(res);
    } catch (err) {
      if (
        spaceSeq !== inspectReqSeqRef.current ||
        replaySeq !== replayReqSeqRef.current ||
        targetSpaceSessionId !== selectedSessionIdRef.current
      ) {
        return;
      }
      const msg = err instanceof Error ? err.message : String(err);
      toast.error(msg);
    } finally {
      if (replaySeq === replayReqSeqRef.current) {
        inspectingSessionIdRef.current = null;
        setInspectingSessionId(null);
      }
    }
  };

  const handleRotateSecret = async (targetSpaceSessionId: string, routineId: string) => {
    if (
      !canWrite ||
      !targetSpaceSessionId ||
      targetSpaceSessionId !== selectedSessionIdRef.current
    ) {
      return;
    }
    const spaceSeq = inspectReqSeqRef.current;
    setRotatingRoutineId(routineId);
    setError(null);
    setRotatedSecret(null);
    setCopiedSecret(false);
    try {
      const res = await client.rotateCloudRoutineSecret(routineId);
      if (
        spaceSeq !== inspectReqSeqRef.current ||
        targetSpaceSessionId !== selectedSessionIdRef.current
      ) {
        toast.success("已轮换 Webhook 密钥");
        return;
      }
      setPendingConfirm(null);
      setRotatedSecret(res.webhookSecret);
      toast.success("已轮换 Webhook 密钥，请及时复制保存");
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      toast.error(msg);
    } finally {
      if (spaceSeq === inspectReqSeqRef.current) {
        setRotatingRoutineId(null);
      }
    }
  };

  const handleCopyRotatedSecret = async () => {
    if (!rotatedSecret) return;
    try {
      await copyTextWithFallback(rotatedSecret);
      setCopiedSecret(true);
      toast.success("已复制 Webhook 密钥到剪贴板");
      if (copiedTimerRef.current !== null) {
        window.clearTimeout(copiedTimerRef.current);
      }
      copiedTimerRef.current = window.setTimeout(() => {
        setCopiedSecret(false);
      }, 2500);
    } catch {
      toast.error("复制 Webhook 密钥失败，请手动复制");
    }
  };

  const handleCopyReplayPayload = async (seq: number, eventObj: Record<string, unknown>) => {
    try {
      await copyTextWithFallback(JSON.stringify(eventObj, null, 2));
      setCopiedEventSeq(seq);
      toast.success(`已复制事件 #${seq} 载荷`);
      if (copiedEventTimerRef.current !== null) {
        window.clearTimeout(copiedEventTimerRef.current);
      }
      copiedEventTimerRef.current = window.setTimeout(() => {
        setCopiedEventSeq((prev) => (prev === seq ? null : prev));
      }, 2000);
    } catch {
      toast.error("复制事件载荷失败，请手动复制");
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

  const handleConfirmPendingAction = async () => {
    if (!pendingConfirm) return;
    if (pendingConfirm.kind === "abort_session") {
      await handleSessionAction(pendingConfirm.spaceSessionId, pendingConfirm.sessionId, "abort");
    } else if (pendingConfirm.kind === "delete_session") {
      await handleSessionAction(pendingConfirm.spaceSessionId, pendingConfirm.sessionId, "delete");
    } else if (pendingConfirm.kind === "rotate_routine_secret") {
      await handleRotateSecret(pendingConfirm.spaceSessionId, pendingConfirm.routineId);
    }
  };

  const isConfirmBusy = Boolean(
    pendingConfirm &&
      ((pendingConfirm.kind === "rotate_routine_secret" &&
        rotatingRoutineId === pendingConfirm.routineId) ||
        (pendingConfirm.kind !== "rotate_routine_secret" &&
          busySessionId === pendingConfirm.sessionId))
  );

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
                {activeDetail.sessions.map((s) => {
                  const isBusy = busySessionId === s.id;
                  const isInspecting = inspectingSessionId === s.id;
                  const normalItems = [
                    ...(s.status === "running"
                      ? [
                          {
                            id: "abort",
                            label: "中止会话",
                            ariaLabel: `中止会话 ${s.title}`,
                            icon: <StopCircle className="h-3.5 w-3.5" />,
                            disabled: isBusy,
                            onSelect: () =>
                              setPendingConfirm({
                                kind: "abort_session",
                                spaceSessionId: activeDetail.space.sessionId,
                                sessionId: s.id,
                                sessionTitle: s.title
                              })
                          }
                        ]
                      : []),
                    ...(!s.isArchived
                      ? [
                          {
                            id: "archive",
                            label: "归档会话",
                            ariaLabel: `归档会话 ${s.title}`,
                            icon: <Archive className="h-3.5 w-3.5" />,
                            disabled: isBusy,
                            onSelect: () =>
                              void handleSessionAction(
                                activeDetail.space.sessionId,
                                s.id,
                                "archive"
                              )
                          }
                        ]
                      : [])
                  ];
                  const menuGroups = [
                    ...(normalItems.length > 0 ? [{ id: "ops", items: normalItems }] : []),
                    {
                      id: "danger",
                      items: [
                        {
                          id: "delete",
                          label: "删除会话",
                          ariaLabel: `删除会话 ${s.title}`,
                          icon: <Trash2 className="h-3.5 w-3.5" />,
                          tone: "danger" as const,
                          disabled: isBusy,
                          onSelect: () =>
                            setPendingConfirm({
                              kind: "delete_session",
                              spaceSessionId: activeDetail.space.sessionId,
                              sessionId: s.id,
                              sessionTitle: s.title
                            })
                        }
                      ]
                    }
                  ];

                  return (
                    <div
                      key={s.id}
                      data-testid={`runtime-session-row-${s.id}`}
                      className="flex items-center justify-between gap-3 rounded-xl border border-subtle bg-sidebar px-3 py-2.5 text-xs"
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
                        <div className="font-code mt-0.5 truncate text-[11px] text-fg-muted">
                          ID: {s.id} · 序号: {s.lastSeq} · 更新于 {formatDateTime(s.updatedAt)}
                        </div>
                      </div>
                      <div className="flex shrink-0 items-center gap-1.5 whitespace-nowrap">
                        <Button
                          variant="secondary"
                          size="xs"
                          disabled={isInspecting}
                          loading={isInspecting}
                          data-testid={`runtime-inspect-session-${s.id}`}
                          onClick={() => void handleInspectSession(activeDetail.space.sessionId, s.id)}
                          className="shrink-0 whitespace-nowrap font-normal"
                        >
                          查看消息 ({s.lastSeq})
                        </Button>
                        {canWrite && (
                          <DropdownButton
                            variant="secondary"
                            size="xs"
                            hideChevron
                            disabled={isBusy}
                            placement="bottom-end"
                            data-testid={`runtime-session-more-${s.id}`}
                            menuTestId={`runtime-session-more-menu-${s.id}`}
                            aria-label={`更多操作 ${s.title}`}
                            menuAriaLabel={`会话 ${s.title} 更多操作`}
                            triggerClassName="shrink-0 gap-1 whitespace-nowrap font-normal"
                            icon={<MoreHorizontal className="h-3.5 w-3.5" />}
                            label="更多"
                            groups={menuGroups}
                          />
                        )}
                      </div>
                    </div>
                  );
                })}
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
                {activeDetail.routines.map((r) => {
                  const lastStatusLabel = formatBotRoutineStatusLabel(r.lastStatus ?? "idle");
                  const lastStatusClass = getRoutineStatusTextClass(r.lastStatus, r.enabled);
                  return (
                    <div
                      key={r.id}
                      data-testid={`admin-routine-item-${r.id}`}
                      className={`flex items-center justify-between gap-3 rounded-xl border border-subtle bg-sidebar px-3 py-2.5 text-xs ${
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
                        <div
                          data-testid={`admin-routine-meta-${r.id}`}
                          className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[11px] text-fg-muted"
                        >
                          <span>
                            最近状态：
                            <span className={`font-medium ${lastStatusClass}`}>
                              {lastStatusLabel}
                            </span>
                          </span>
                          <span>
                            上次触发：{r.lastRunAt ? formatDateTime(r.lastRunAt) : "暂无"}
                          </span>
                          <span>
                            下次触发：{r.nextRunAt ? formatDateTime(r.nextRunAt) : "暂无"}
                          </span>
                        </div>
                      </div>
                      {canWrite && r.webhookEnabled && (
                        <Button
                          variant="secondary"
                          size="xs"
                          disabled={rotatingRoutineId === r.id}
                          onClick={() =>
                            setPendingConfirm({
                              kind: "rotate_routine_secret",
                              spaceSessionId: activeDetail.space.sessionId,
                              routineId: r.id,
                              routineName: r.name
                            })
                          }
                          className="shrink-0 gap-1 whitespace-nowrap font-normal"
                        >
                          <Key className="h-3 w-3" />
                          <span>轮换 Webhook 密钥</span>
                        </Button>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </PanelCard>
        </>
      )}

      <AdminModal
        open={Boolean(pendingConfirm)}
        data-testid="runtime-confirm-modal"
        maxWidthClass="max-w-md"
        title={
          pendingConfirm?.kind === "abort_session"
            ? "确认中止运行中会话"
            : pendingConfirm?.kind === "delete_session"
              ? "确认删除会话"
              : pendingConfirm?.kind === "rotate_routine_secret"
                ? "确认轮换 Webhook 密钥"
                : "确认操作"
        }
        onClose={() => {
          if (!isConfirmBusy) setPendingConfirm(null);
        }}
      >
        {pendingConfirm && (
          <div className="space-y-4 text-xs">
            <p className="leading-relaxed text-fg-secondary">
              {pendingConfirm.kind === "abort_session" ? (
                <>
                  确认中止正在运行的会话「
                  <span className="font-medium text-fg">{pendingConfirm.sessionTitle}</span>
                  」吗？当前正在进行的模型推理与工具执行将立即中断。
                </>
              ) : pendingConfirm.kind === "delete_session" ? (
                <>
                  确认永久删除会话「
                  <span className="font-medium text-fg">{pendingConfirm.sessionTitle}</span>
                  」及其历史记录吗？该操作不可撤销。
                </>
              ) : (
                <>
                  确认轮换例行任务「
                  <span className="font-medium text-fg">{pendingConfirm.routineName}</span>
                  」的 Webhook 密钥吗？原有密钥将立即失效，依赖旧密钥的外部调用方需要同步更新。
                </>
              )}
            </p>
            <div className="flex items-center justify-end gap-2">
              <Button
                variant="secondary"
                size="sm"
                disabled={isConfirmBusy}
                onClick={() => setPendingConfirm(null)}
                className="font-normal"
              >
                取消
              </Button>
              <Button
                variant="dangerSolid"
                size="sm"
                data-testid="runtime-confirm-submit-btn"
                disabled={isConfirmBusy}
                loading={isConfirmBusy}
                aria-label={
                  pendingConfirm.kind === "abort_session"
                    ? `确认中止会话 ${pendingConfirm.sessionTitle}`
                    : pendingConfirm.kind === "delete_session"
                      ? `确认删除会话 ${pendingConfirm.sessionTitle}`
                      : `确认轮换 ${pendingConfirm.routineName} Webhook 密钥`
                }
                onClick={() => void handleConfirmPendingAction()}
              >
                {pendingConfirm.kind === "abort_session"
                  ? "确认中止"
                  : pendingConfirm.kind === "delete_session"
                    ? "确认删除"
                    : "确认轮换"}
              </Button>
            </div>
          </div>
        )}
      </AdminModal>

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
                  const isCopied = copiedEventSeq === ev.seq;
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
                        <div className="space-y-2 border-t border-subtle px-3 py-2">
                          <div className="flex items-center justify-between gap-2 text-[11px] text-fg-muted">
                            <span>事件载荷 JSON</span>
                            <Button
                              variant="secondary"
                              size="xs"
                              data-testid={`runtime-replay-copy-${ev.seq}`}
                              aria-label={`复制事件 #${ev.seq} 载荷`}
                              onClick={() => void handleCopyReplayPayload(ev.seq, eventObj)}
                              className="gap-1 whitespace-nowrap font-normal"
                            >
                              {isCopied ? (
                                <Check className="h-3 w-3 text-accent" />
                              ) : (
                                <Copy className="h-3 w-3" />
                              )}
                              <span>{isCopied ? "已复制" : "复制载荷"}</span>
                            </Button>
                          </div>
                          <pre
                            data-testid={`runtime-replay-event-payload-${ev.seq}`}
                            className="slim-scroll font-code max-h-64 overflow-auto whitespace-pre-wrap break-all rounded-lg border border-subtle bg-elevated p-2.5 text-[11px] leading-relaxed text-fg"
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
