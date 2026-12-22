import type {
  ArtifactRecord,
  BotTicketAttention,
  BotTicketCard,
  CloudSessionSpaceStatus,
  ContextSnapshot,
  EnvironmentInfo,
  FileDiffRecord,
  HarnessEventEnvelope,
  SessionBotProfile,
  SessionControlState,
  SessionGroup,
  SessionLibraryFileRecord,
  SessionStatus,
  SessionSummary,
  SessionUsageSummary,
  TodoItem,
  TurnCheckpoint
} from "@tracking-harness/protocol";
import type {
  McpRuntimeWarningItem,
  PendingInterruptState,
  SessionDraftState,
  SessionErrorState,
  UiBackgroundTask,
  UiBotRouterActivity,
  UiChatMessage,
  UiPlanRecord,
  UiSubagentRun,
  UiCompactionRecord
} from "../store/types.js";

export type SessionBucketKey = "local-daemon" | `cloud:${string}`;

export interface SessionBucketAuthScope {
  orgId: string | null;
  userId: string | null;
}

export interface CachedActiveSessionSnapshot {
  sessionId: string;
  session: SessionSummary;
  status: SessionStatus;
  events: HarnessEventEnvelope[];
  messages: UiChatMessage[];
  subagentRuns?: UiSubagentRun[];
  backgroundTasks?: UiBackgroundTask[];
  planRecords?: UiPlanRecord[];
  checkpoints: TurnCheckpoint[];
  todos: TodoItem[];
  diffs: FileDiffRecord[];
  artifacts: ArtifactRecord[];
  contextSnapshot: ContextSnapshot | null;
  compactions: UiCompactionRecord[];
  sessionUsage: SessionUsageSummary | null;
  environment: EnvironmentInfo | null;
  pendingInterrupt: PendingInterruptState | null;
  sessionError: SessionErrorState | null;
  mcpWarnings: McpRuntimeWarningItem[];
  activeSessionControl: SessionControlState | null;
  lastSeenSeq: number;
  activeArtifactId: string | null;
  spaceStatus?: CloudSessionSpaceStatus | null;
  snapshotUnavailable?: boolean;
  sessionTickets?: BotTicketCard[];
  pendingBotAttentions?: BotTicketAttention[];
  botRouterStates?: UiBotRouterActivity[];
  activeSessionBotProfile?: (SessionBotProfile & { sessionId: string }) | null;
  sessionLibraryFiles?: SessionLibraryFileRecord[];
  sessionLibrarySessionId?: string | null;
  dismissedAttentionIds?: Record<string, boolean>;
  cachedAt: number;
}

export interface SessionBucketCacheEntry {
  bucketKey: SessionBucketKey;
  scope: "local-daemon" | "cloud";
  workspaceId: string | null;
  orgId: string | null;
  userId: string | null;
  sessions: SessionSummary[];
  sessionGroups: SessionGroup[];
  environment: EnvironmentInfo | null;
  activeSession: CachedActiveSessionSnapshot | null;
  sessionDrafts?: Record<string, SessionDraftState>;
  listLoadedAt: number;
  updatedAt: number;
}

/**
 * 进程内分桶会话内存缓存默认有效期（5 分钟）。
 * 仅驻留内存，绝不落盘或写入 localStorage / SQLite。
 * @author ding.shichen
 */
export const DEFAULT_SESSION_BUCKET_CACHE_TTL_MS = 5 * 60 * 1000;

let sessionBucketCacheTtlMs = DEFAULT_SESSION_BUCKET_CACHE_TTL_MS;

const sessionBuckets = new Map<SessionBucketKey, SessionBucketCacheEntry>();

interface SessionBucketDraftsEntry {
  scope: "local-daemon" | "cloud";
  orgId: string | null;
  userId: string | null;
  drafts: Record<string, SessionDraftState>;
}

const sessionBucketDrafts = new Map<SessionBucketKey, SessionBucketDraftsEntry>();

/**
 * 读取当前内存缓存有效期（毫秒）。
 * @author ding.shichen
 */
export function getSessionBucketCacheTtlMs(): number {
  return sessionBucketCacheTtlMs;
}

/**
 * 调整内存缓存有效期（毫秒），主要用于自动化测试控制 TTL 失效。
 * @author ding.shichen
 */
export function setSessionBucketCacheTtlMs(ttlMs: number): void {
  sessionBucketCacheTtlMs =
    typeof ttlMs === "number" && Number.isFinite(ttlMs)
      ? Math.max(0, ttlMs)
      : DEFAULT_SESSION_BUCKET_CACHE_TTL_MS;
}

/**
 * 按运行模式与当前组织/账号作用域解析内存缓存分桶键。
 * @author ding.shichen
 */
export function resolveSessionBucketKey(
  executionMode: "cloud" | "local-daemon",
  scopeOrKey?: SessionBucketAuthScope | string | null
): SessionBucketKey | null {
  if (executionMode === "local-daemon") {
    return "local-daemon";
  }
  if (typeof scopeOrKey === "string") {
    const clean = scopeOrKey.trim();
    return clean ? `cloud:${clean}` : null;
  }
  if (scopeOrKey && typeof scopeOrKey === "object") {
    const orgId = typeof scopeOrKey.orgId === "string" ? scopeOrKey.orgId.trim() : "";
    const userId = typeof scopeOrKey.userId === "string" ? scopeOrKey.userId.trim() : "";
    if (!orgId && !userId) return null;
    return `cloud:${orgId || "_"}:${userId || "_"}`;
  }
  return null;
}

function isBucketScopeValid(
  entry: Pick<SessionBucketCacheEntry, "scope" | "orgId" | "userId">,
  scope: SessionBucketAuthScope
): boolean {
  if (entry.scope === "cloud") {
    return entry.orgId === scope.orgId && entry.userId === scope.userId;
  }
  if (entry.userId !== null && scope.userId !== null && entry.userId !== scope.userId) {
    return false;
  }
  return true;
}

/**
 * 按运行分桶保存未提交草稿字典，切换本机/云端模式时保留各端未发送输入与附件。
 * @author ding.shichen
 */
export function upsertSessionBucketDrafts(
  bucketKey: SessionBucketKey | null,
  drafts: Record<string, SessionDraftState>,
  scope: SessionBucketAuthScope
): void {
  if (!bucketKey) return;
  const resolvedScope: "local-daemon" | "cloud" =
    bucketKey === "local-daemon" ? "local-daemon" : "cloud";
  const cloned: Record<string, SessionDraftState> = { ...drafts };
  sessionBucketDrafts.set(bucketKey, {
    scope: resolvedScope,
    orgId: scope.orgId,
    userId: scope.userId,
    drafts: cloned
  });
  const existing = sessionBuckets.get(bucketKey);
  if (existing && isBucketScopeValid(existing, scope)) {
    sessionBuckets.set(bucketKey, {
      ...existing,
      sessionDrafts: cloned
    });
  }
}

/**
 * 读取指定分桶保存的未提交草稿字典；账号或组织作用域不匹配时自动清理并返回空对象。
 * @author ding.shichen
 */
export function getSessionBucketDrafts(
  bucketKey: SessionBucketKey | null,
  scope: SessionBucketAuthScope
): Record<string, SessionDraftState> {
  if (!bucketKey) return {};
  const entry = sessionBucketDrafts.get(bucketKey);
  if (!entry) return {};
  if (!isBucketScopeValid(entry, scope)) {
    sessionBucketDrafts.delete(bucketKey);
    return {};
  }
  return { ...entry.drafts };
}

/**
 * 读取指定分桶的有效内存缓存；若不存在、已过 TTL 或账号/组织不匹配则自动清理并返回 null。
 * @author ding.shichen
 */
export function getValidSessionBucketCache(
  bucketKey: SessionBucketKey | null,
  scope: SessionBucketAuthScope,
  nowMs = Date.now()
): SessionBucketCacheEntry | null {
  if (!bucketKey) return null;
  const entry = sessionBuckets.get(bucketKey);
  if (!entry) return null;
  if (!isBucketScopeValid(entry, scope)) {
    sessionBuckets.delete(bucketKey);
    return null;
  }
  const ageMs = nowMs - entry.updatedAt;
  if (sessionBucketCacheTtlMs <= 0 || ageMs > sessionBucketCacheTtlMs) {
    sessionBuckets.delete(bucketKey);
    return null;
  }
  return entry;
}

/**
 * 写入或刷新指定分桶的会话列表、分组与环境缓存，并校验其中已缓存激活会话是否仍有效。
 * @author ding.shichen
 */
export function upsertSessionBucketList(
  bucketKey: SessionBucketKey,
  payload: {
    scope: "local-daemon" | "cloud";
    workspaceId: string | null;
    orgId: string | null;
    userId: string | null;
    sessions: SessionSummary[];
    sessionGroups: SessionGroup[];
    environment?: EnvironmentInfo | null;
  },
  nowMs = Date.now()
): SessionBucketCacheEntry {
  const filteredSessions = payload.sessions.filter((item) => !item.isEphemeral);
  const existing = sessionBuckets.get(bucketKey);
  const authScope: SessionBucketAuthScope = {
    orgId: payload.orgId,
    userId: payload.userId
  };
  const reusableExisting = existing && isBucketScopeValid(existing, authScope) ? existing : null;

  let nextActive = reusableExisting?.activeSession ?? null;
  if (nextActive) {
    const matched = filteredSessions.find((item) => item.id === nextActive!.sessionId);
    if (!matched) {
      nextActive = null;
    } else {
      nextActive = {
        ...nextActive,
        session: matched,
        status: matched.status
      };
    }
  }

  const nextEntry: SessionBucketCacheEntry = {
    bucketKey,
    scope: payload.scope,
    workspaceId: payload.workspaceId,
    orgId: payload.orgId,
    userId: payload.userId,
    sessions: [...filteredSessions],
    sessionGroups: [...payload.sessionGroups],
    environment:
      payload.environment !== undefined
        ? payload.environment
        : (reusableExisting?.environment ?? null),
    activeSession: nextActive,
    ...(reusableExisting?.sessionDrafts
      ? { sessionDrafts: { ...reusableExisting.sessionDrafts } }
      : {}),
    listLoadedAt: nowMs,
    updatedAt: nowMs
  };
  sessionBuckets.set(bucketKey, nextEntry);
  return nextEntry;
}

/**
 * 更新指定分桶「上次打开的那一条」激活会话快照，并同步列表摘要中的该条记录。
 * 临时会话绝不写入缓存。
 * @author ding.shichen
 */
export function upsertSessionBucketActiveSession(
  bucketKey: SessionBucketKey,
  snapshot: CachedActiveSessionSnapshot,
  scope: SessionBucketAuthScope,
  context?: {
    scope?: "local-daemon" | "cloud";
    workspaceId?: string | null;
    sessions?: SessionSummary[];
    sessionGroups?: SessionGroup[];
    environment?: EnvironmentInfo | null;
  },
  nowMs = Date.now()
): SessionBucketCacheEntry | null {
  if (snapshot.session.isEphemeral) {
    return null;
  }
  const resolvedScope =
    context?.scope ?? (bucketKey === "local-daemon" ? "local-daemon" : "cloud");
  const resolvedWorkspaceId =
    context?.workspaceId !== undefined
      ? context.workspaceId
      : null;

  const existing = sessionBuckets.get(bucketKey);
  const reusableExisting = existing && isBucketScopeValid(existing, scope) ? existing : null;

  const baseSessions = (
    context?.sessions ??
    reusableExisting?.sessions ??
    [snapshot.session]
  ).filter((item) => !item.isEphemeral);

  let found = false;
  const nextSessions = baseSessions.map((item) => {
    if (item.id !== snapshot.sessionId) return item;
    found = true;
    return snapshot.session;
  });
  if (!found) {
    nextSessions.unshift(snapshot.session);
  }

  const nextEntry: SessionBucketCacheEntry = {
    bucketKey,
    scope: resolvedScope,
    workspaceId: resolvedWorkspaceId,
    orgId: scope.orgId,
    userId: scope.userId,
    sessions: nextSessions,
    sessionGroups: [
      ...(context?.sessionGroups ?? reusableExisting?.sessionGroups ?? [])
    ],
    environment:
      context?.environment !== undefined
        ? context.environment
        : (reusableExisting?.environment ?? snapshot.environment ?? null),
    activeSession: {
      ...snapshot,
      cachedAt: nowMs
    },
    ...(reusableExisting?.sessionDrafts
      ? { sessionDrafts: { ...reusableExisting.sessionDrafts } }
      : {}),
    listLoadedAt: reusableExisting?.listLoadedAt ?? nowMs,
    updatedAt: nowMs
  };
  sessionBuckets.set(bucketKey, nextEntry);
  return nextEntry;
}

/**
 * 清除指定分桶中缓存的当前会话正文快照（例如激活会话被删除或归档时）。
 * @author ding.shichen
 */
export function clearSessionBucketActiveSession(
  bucketKey: SessionBucketKey | null,
  sessionId?: string
): void {
  if (!bucketKey) return;
  const existing = sessionBuckets.get(bucketKey);
  if (!existing || !existing.activeSession) return;
  if (sessionId && existing.activeSession.sessionId !== sessionId) return;
  sessionBuckets.set(bucketKey, {
    ...existing,
    activeSession: null
  });
}

/**
 * 使指定分桶缓存整体失效。
 * @author ding.shichen
 */
export function invalidateSessionBucket(bucketKey: SessionBucketKey | null): void {
  if (!bucketKey) return;
  sessionBuckets.delete(bucketKey);
}

/**
 * 清除所有云端会话分桶（切换组织或云端鉴权变更时调用，保留本机分桶）。
 * @author ding.shichen
 */
export function clearCloudSessionBuckets(): void {
  for (const key of Array.from(sessionBuckets.keys())) {
    if (key.startsWith("cloud:")) {
      sessionBuckets.delete(key);
    }
  }
}

/**
 * 清除所有分桶缓存（登出、会话过期或测试重置时调用）。
 * @author ding.shichen
 */
export function clearAllSessionBuckets(): void {
  sessionBuckets.clear();
  sessionBucketDrafts.clear();
}
