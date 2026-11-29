import type { SessionSummary } from "@tracking-harness/protocol";

export type SessionOriginKind = "local" | "cloud" | "other_device";

export type SessionSyncStatus =
  | "synced"
  | "syncing"
  | "error"
  | "offline"
  | "conflict";

export interface SessionSyncMeta {
  origin: SessionOriginKind;
  syncStatus: SessionSyncStatus;
  lastSyncedAt?: string;
  deviceLabel?: string;
  errorMessage?: string;
}

export interface SessionSyncConflict {
  sessionId: string;
  deviceLabel?: string;
  message?: string;
}

/**
 * 将会话来源枚举映射为面向用户的简体中文文案。
 * @author ding.shichen
 */
export function formatSessionOriginLabel(origin: SessionOriginKind): string {
  switch (origin) {
    case "local":
      return "本机";
    case "cloud":
      return "云端";
    case "other_device":
      return "其他设备";
  }
}

/**
 * 将云端会话同步状态映射为简体中文文案。
 * @author ding.shichen
 */
export function formatSessionSyncStatusLabel(status: SessionSyncStatus): string {
  switch (status) {
    case "synced":
      return "已同步";
    case "syncing":
      return "同步中";
    case "error":
      return "同步失败";
    case "offline":
      return "离线只读";
    case "conflict":
      return "存在冲突";
  }
}

/**
 * 将 ISO 时间戳格式化为简短的相对同步时间（简体中文）。
 * @author ding.shichen
 */
export function formatRelativeSyncTime(
  iso?: string | null,
  nowMs = Date.now()
): string {
  if (!iso) return "";
  const parsed = Date.parse(iso);
  if (Number.isNaN(parsed)) return "";
  const diffSec = Math.max(0, Math.floor((nowMs - parsed) / 1000));
  if (diffSec < 45) return "刚刚";
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin} 分钟前`;
  const diffHour = Math.floor(diffMin / 60);
  if (diffHour < 24) return `${diffHour} 小时前`;
  const diffDay = Math.floor(diffHour / 24);
  return `${diffDay} 天前`;
}

export interface ResolveSessionSyncContext {
  executionMode: "cloud" | "local-daemon";
  cloudSyncStatus: SessionSyncStatus;
  cloudSyncError: string | null;
  lastCloudSyncedAt: string | null;
  sessionSyncById: Record<string, Partial<SessionSyncMeta>>;
  sessionSyncConflict: SessionSyncConflict | null;
  localContinueSessionIds: Record<string, boolean>;
}

/**
 * 综合工作区同步状态、单会话覆盖与冲突信息，解析会话列表项展示用的来源与同步元数据。
 * @author ding.shichen
 */
export function resolveSessionSyncMeta(
  session: Pick<SessionSummary, "id" | "updatedAt">,
  ctx: ResolveSessionSyncContext
): SessionSyncMeta {
  const override = ctx.sessionSyncById[session.id];
  const isLocalContinue = Boolean(ctx.localContinueSessionIds[session.id]);
  const hasConflict = ctx.sessionSyncConflict?.sessionId === session.id;

  const origin: SessionOriginKind = isLocalContinue
    ? "local"
    : (override?.origin ??
      (hasConflict
        ? "other_device"
        : ctx.executionMode === "cloud"
          ? "cloud"
          : "local"));

  let syncStatus: SessionSyncStatus;
  if (hasConflict) {
    syncStatus = "conflict";
  } else if (ctx.cloudSyncStatus === "offline" && !isLocalContinue) {
    syncStatus = "offline";
  } else if (override?.syncStatus) {
    syncStatus = override.syncStatus;
  } else if (ctx.executionMode === "cloud") {
    syncStatus = ctx.cloudSyncStatus;
  } else {
    syncStatus = "synced";
  }

  const lastSyncedAt =
    override?.lastSyncedAt ??
    (ctx.executionMode === "cloud"
      ? (ctx.lastCloudSyncedAt ?? session.updatedAt)
      : session.updatedAt);

  const deviceLabel =
    override?.deviceLabel ??
    (hasConflict ? ctx.sessionSyncConflict?.deviceLabel : undefined);

  const errorMessage =
    override?.errorMessage ??
    (hasConflict ? ctx.sessionSyncConflict?.message : undefined) ??
    (syncStatus === "error" ? (ctx.cloudSyncError ?? undefined) : undefined);

  return {
    origin,
    syncStatus,
    lastSyncedAt,
    deviceLabel,
    errorMessage
  };
}

/**
 * 构造会话行悬停完整 title，确保长标题与来源/同步详情可完整查看。
 * @author ding.shichen
 */
export function buildSessionRowTooltip(
  displayTitle: string,
  meta: SessionSyncMeta | null
): string {
  if (!meta) return displayTitle;
  const originLabel = formatSessionOriginLabel(meta.origin);
  const statusLabel = formatSessionSyncStatusLabel(meta.syncStatus);
  const relTime = formatRelativeSyncTime(meta.lastSyncedAt);
  const details = [
    `来源：${meta.deviceLabel ? `${originLabel} (${meta.deviceLabel})` : originLabel}`,
    `状态：${statusLabel}`,
    relTime ? `同步：${relTime}` : ""
  ]
    .filter(Boolean)
    .join(" · ");
  const suffix = meta.errorMessage ? `\n${meta.errorMessage}` : "";
  return `${displayTitle}\n${details}${suffix}`;
}
