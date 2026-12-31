import {
  filterFinalArtifacts,
  getEnabledModels,
  reconcileSessionReasoningEffortForModel,
  type ArtifactRecord,
  type AttachmentRef,
  type BotTicketAttention,
  type BotTicketCard,
  type BotTicketDetail,
  type CloudSessionSpaceStatus,
  type ContextSnapshot,
  type FileDiffRecord,
  type HarnessEventEnvelope,
  type MessageReplyPreview,
  type PermissionMode,
  type ReasoningEffort,
  type SessionBotProfile,
  type SessionControlState,
  type SessionLibraryFileRecord,
  type SessionStatus,
  type SessionSummary,
  type SessionUsageSummary,
  type TodoItem,
  type TurnCheckpoint
} from "@tracking-harness/protocol";
import {
  HarnessRpcClient
} from "../../client/harness-client.js";
import {
  readScopedActiveSessionId
} from "../../utils/preferences.js";
import {
  collectActiveEvents,
  type ActiveEventAppendLog
} from "./active-event-log.js";
import {
  clearSessionBucketActiveSession,
  getSessionBucketDrafts,
  getValidSessionBucketCache,
  resolveSessionBucketKey,
  upsertSessionBucketActiveSession,
  upsertSessionBucketDrafts,
  upsertSessionBucketList,
  type CachedActiveSessionSnapshot,
  type SessionBucketAuthScope,
  type SessionBucketCacheEntry,
  type SessionBucketKey
} from "../../utils/session-memory-cache.js";
import type {
  PlanApprovalDraftState,
  UiBackgroundTask,
  UiChatMessage,
  UiPlanRecord,
  UiSubagentRun,
  UiBotRouterActivity,
  SessionErrorState,
  McpRuntimeWarningItem,
  PendingInterruptState,
  SideChatMessage,
  UiCompactionRecord,
  ImRightPanelTab,
  PendingInlineComment,
  SessionDraftState,
  TerminalTabItem,
  PendingSearchLocateState,
  ExpandedWorkbenchPane,
  FilePreviewTarget,
  TakenOverByInfo,
  HarnessUiState
} from "../types.js";
import {
  isEnvironmentGitRepo,
  isControlCenterVncUrl
} from "../selectors.js";
import {
  storeRuntime
} from "../runtime-context.js";
import { reconstructSubagentRunsFromEvents } from "./subagent-runs.js";
import { reconstructBackgroundTasksFromEvents } from "./background-tasks.js";
import { reconstructPlanRecordsFromEvents } from "./plan-records.js";
import { reduceSuperagentEvent } from "./message-segment-reducers.js";
import { resolveEffectiveClientEvents } from "./history-event-replay.js";
import {
  buildSessionPoolUpdatePatch,
  isUnifiedDesktopMode,
  resolveSessionOrigin
} from "./unified-desktop.js";

export function disposeActiveEphemeralSession(
  get: () => HarnessUiState,
  set: (partial: Partial<HarnessUiState> | ((s: HarnessUiState) => Partial<HarnessUiState>)) => void
): void {
  const ephemeral = get().activeEphemeralSession;
  if (!ephemeral) return;
  if (get().activeSessionId === ephemeral.id) {
    storeRuntime.clearActiveSubscription();
  }
  set({ activeEphemeralSession: null });
  void get()
    .client.call("session.delete", { sessionId: ephemeral.id })
    .catch(() => {});
}

export const EMPTY_ACTIVE_SESSION_STATE = {
  activeSessionId: null as string | null,
  loadingSessionId: null as string | null,
  sessionLoadError: null as { sessionId: string; message: string } | null,
  backgroundRefreshError: null as { sessionId?: string | null; message: string } | null,
  activeEphemeralSession: null as SessionSummary | null,
  activeSessionStatus: "idle" as SessionStatus,
  activeSessionSpaceStatus: null as CloudSessionSpaceStatus | null,
  activeSessionSnapshotUnavailable: false,
  wakingSessionSpace: false,
  activeEvents: [] as HarnessEventEnvelope[],
  activeEventAppendLog: null as ActiveEventAppendLog | null,
  checkpoints: [] as TurnCheckpoint[],
  pendingSessionReasoningEffort: null as ReasoningEffort | null,
  pendingSessionGroupId: null as string | null,
  pendingSessionPermissionMode: null as PermissionMode | null,
  pendingSessionProjectId: undefined as string | null | undefined,
  pendingSessionWorkspaceRoot: null as string | null,
  pendingSessionUseWorktree: false,
  pendingSessionIsEphemeral: false,
  messages: [] as UiChatMessage[],
  subagentRuns: [] as UiSubagentRun[],
  backgroundTasks: [] as UiBackgroundTask[],
  planRecords: [] as UiPlanRecord[],
  pendingAttachments: [] as AttachmentRef[],
  todos: [] as TodoItem[],
  diffs: [] as FileDiffRecord[],
  artifacts: [] as ArtifactRecord[],
  contextSnapshot: null as ContextSnapshot | null,
  compactions: [] as UiCompactionRecord[],
  compactingSessionId: null as string | null,
  pendingInterrupt: null as PendingInterruptState | null,
  interruptSubmitting: false,
  interruptError: null as string | null,
  takeoverVncBaseUrl: null as string | null,
  takeoverVncConnecting: false,
  takeoverVncDisconnected: false,
  takeoverVncError: null as string | null,
  sessionError: null as SessionErrorState | null,
  mcpWarnings: [] as McpRuntimeWarningItem[],
  botRouterStates: [] as UiBotRouterActivity[],
  sessionTickets: [] as BotTicketCard[],
  pendingBotAttentions: [] as BotTicketAttention[],
  dismissedAttentionIds: {} as Record<string, boolean>,
  activeThreadRootId: null as string | null,
  activeThreadRootEvent: null as HarnessEventEnvelope | null,
  activeThreadEvents: [] as HarnessEventEnvelope[],
  activeThreadTickets: [] as BotTicketCard[],
  activeThreadLoading: false,
  activeThreadError: null,
  selectedTicketDetail: null as BotTicketDetail | null,
  selectedTicketLoading: false,
  activeSessionControl: null as SessionControlState | null,
  sessionControlTakenOverBy: null as TakenOverByInfo | null,
  takingOverControl: false,
  sideChatMessages: [] as SideChatMessage[],
  sideChatLoading: false,
  sideChatModelWarning: false,
  inlineComments: [] as PendingInlineComment[],
  composerText: "",
  composerReplyTarget: null as MessageReplyPreview | null,
  composerDraftSessionId: null as string | null,
  sessionUsage: null as SessionUsageSummary | null,
  lastSeenSeq: 0,
  activeArtifactId: null as string | null,
  activeArtifactFile: null as FilePreviewTarget | null,
  activeDiffId: null as string | null,
  activeSubagentId: null as string | null,
  activeBackgroundTaskId: null as string | null,
  activePlanId: null as string | null,
  planApprovalDraft: null as PlanApprovalDraftState | null,
  stoppingBackgroundTaskIds: [] as string[],
  expandedWorkbenchPane: null as ExpandedWorkbenchPane | null,
  activePresetId: null as string | null,
  suppressViewportAutoScroll: false,
  pendingSearchTarget: null as PendingSearchLocateState | null,
  activeSearchHighlightQuery: null as string | null,
  highlightedMessageId: null as string | null,
  imRightPanelTab: "details" as ImRightPanelTab,
  imLibraryPreviewArtifactId: null as string | null,
  imLibraryPreviewFile: null as FilePreviewTarget | null,
  activeSessionBotProfile: null as (SessionBotProfile & { sessionId: string }) | null,
  sessionLibraryFiles: [] as SessionLibraryFileRecord[],
  sessionLibrarySessionId: null as string | null,
  filePreviewTarget: null as FilePreviewTarget | null
};

export function getAuthScope(
  state: Pick<HarnessUiState, "activeOrg" | "currentUser">
): SessionBucketAuthScope {
  return {
    orgId: state.activeOrg?.id ?? null,
    userId: state.currentUser?.id ?? null
  };
}

export function sanitizeCachedInterrupt(
  interrupt: PendingInterruptState | null
): PendingInterruptState | null {
  if (!interrupt || interrupt.kind !== "takeover") {
    return interrupt;
  }
  if (!interrupt.vncUrl || !isControlCenterVncUrl(interrupt.vncUrl)) {
    return interrupt;
  }
  return {
    ...interrupt,
    vncUrl: undefined
  };
}

let inFlightLocalDaemonRecovery: Promise<{ ok: boolean; url?: string }> | null = null;

export function createRpcClientForTarget(
  normalizedUrl: string,
  executionMode: "cloud" | "local-daemon",
  targetWorkspaceId: string | null,
  get: () => HarnessUiState
): HarnessRpcClient {
  const isCloudEndpoint =
    executionMode === "cloud" &&
    (get().authStatus === "authenticated" || Boolean(get().currentUser)) &&
    Boolean(get().controlCenterClient.getAccessToken()) &&
    normalizedUrl === get().controlCenterUrl;

  if (isCloudEndpoint) {
    return new HarnessRpcClient(normalizedUrl, {
      getAccessToken: () => get().controlCenterClient.getAccessToken(),
      getWorkspaceId: () => get().activeWorkspaceId ?? targetWorkspaceId,
      getSessionId: () => {
        const s = get();
        if (!s.activeSessionId) return null;
        if (isUnifiedDesktopMode(s) && resolveSessionOrigin(s, s.activeSessionId) !== "cloud") {
          return null;
        }
        return s.activeSessionId;
      },
      getClientId: () => get().clientId,
      getDeviceLabel: () => get().deviceLabel,
      requestWsTicket: async (purpose, workspaceId, ticketOpts) => {
        const s = get();
        const activeCloudSessionId =
          s.activeSessionId &&
          (!isUnifiedDesktopMode(s) || resolveSessionOrigin(s, s.activeSessionId) === "cloud")
            ? s.activeSessionId
            : undefined;
        const targetSessionId = ticketOpts?.sessionId ?? activeCloudSessionId;
        const res = await s.controlCenterClient.createWsTicket(
          purpose,
          workspaceId ?? undefined,
          targetSessionId,
          ticketOpts?.terminalId
        );
        return res.ticket;
      },
      ensureFreshAccessToken: () => get().controlCenterClient.ensureFreshAccessToken(30_000),
      onUnauthorized: () => get().controlCenterClient.tryRefresh(),
      isAuthRejected: () => get().controlCenterClient.wasLastRefreshAuthRejected()
    });
  }

  let localClient!: HarnessRpcClient;
  localClient = new HarnessRpcClient(normalizedUrl, {
    getLocalDaemonToken: () =>
      get().platformBridge?.getLocalDaemonToken?.() ?? get().platformBridge?.localDaemonToken,
    getClientId: () => get().clientId,
    getDeviceLabel: () => get().deviceLabel,
    onUnauthorized: async () => {
      const ensureLocalDaemon = get().platformBridge?.ensureLocalDaemon;
      if (!ensureLocalDaemon) return false;
      if (!inFlightLocalDaemonRecovery) {
        inFlightLocalDaemonRecovery = ensureLocalDaemon()
          .then((res) => ({ ok: Boolean(res?.ok), url: res?.url }))
          .catch(() => ({ ok: false }))
          .finally(() => {
            inFlightLocalDaemonRecovery = null;
          });
      }
      const recovered = await inFlightLocalDaemonRecovery;
      if (!recovered.ok) return false;
      const nextUrl = recovered.url?.trim().replace(/\/+$/, "");
      if (nextUrl && nextUrl !== localClient.getBaseUrl()) {
        localClient.setBaseUrl(nextUrl);
      }
      return true;
    }
  });
  return localClient;
}

export function buildCachedActiveSnapshotFromState(
  state: HarnessUiState
): CachedActiveSessionSnapshot | null {
  if (!state.activeSessionId) return null;
  if (state.activeEphemeralSession?.id === state.activeSessionId) {
    return null;
  }
  const matched = state.sessions.find((item) => item.id === state.activeSessionId);
  if (!matched || matched.isEphemeral) {
    return null;
  }
  return {
    sessionId: matched.id,
    session: matched,
    status: state.activeSessionStatus,
    events: collectActiveEvents(state),
    messages: state.messages,
    subagentRuns: state.subagentRuns,
    backgroundTasks: state.backgroundTasks,
    planRecords: state.planRecords,
    checkpoints: state.checkpoints,
    todos: state.todos,
    diffs: state.diffs,
    artifacts: state.artifacts,
    contextSnapshot: state.contextSnapshot,
    compactions: state.compactions,
    sessionUsage: state.sessionUsage,
    environment: state.environment,
    pendingInterrupt: sanitizeCachedInterrupt(state.pendingInterrupt),
    sessionError: state.sessionError,
    mcpWarnings: state.mcpWarnings,
    activeSessionControl: state.activeSessionControl,
    lastSeenSeq: state.lastSeenSeq,
    activeArtifactId: state.activeArtifactId,
    spaceStatus: state.activeSessionSpaceStatus,
    snapshotUnavailable: state.activeSessionSnapshotUnavailable,
    sessionTickets: state.sessionTickets,
    pendingBotAttentions: state.pendingBotAttentions,
    botRouterStates: state.botRouterStates,
    activeSessionBotProfile:
      state.activeSessionBotProfile?.sessionId === matched.id
        ? state.activeSessionBotProfile
        : null,
    sessionLibraryFiles:
      state.sessionLibrarySessionId === matched.id ? state.sessionLibraryFiles : [],
    sessionLibrarySessionId:
      state.sessionLibrarySessionId === matched.id ? state.sessionLibrarySessionId : null,
    dismissedAttentionIds: state.dismissedAttentionIds,
    cachedAt: Date.now()
  };
}

function reconstructSuperagentSliceFromEvents(events: readonly HarnessEventEnvelope[]) {
  const effective = resolveEffectiveClientEvents(events);
  let slice = {
    tickets: [] as BotTicketCard[],
    pendingAttentions: [] as BotTicketAttention[],
    routerStates: [] as UiBotRouterActivity[]
  };
  for (const env of effective) {
    slice = reduceSuperagentEvent(slice, env);
  }
  return slice;
}

function collectCurrentBucketDrafts(
  state: Pick<
    HarnessUiState,
    | "activeSessionId"
    | "loadingSessionId"
    | "activeEphemeralSession"
    | "composerDraftSessionId"
    | "composerText"
    | "composerReplyTarget"
    | "inlineComments"
    | "pendingAttachments"
    | "sessionDrafts"
  >
): Record<string, SessionDraftState> {
  const ownerId = resolveCurrentDraftOwnerId(state);
  if (!ownerId || state.activeEphemeralSession?.id === ownerId) {
    return { ...state.sessionDrafts };
  }
  return writeSessionDraft(state.sessionDrafts, ownerId, {
    inlineComments: state.inlineComments,
    pendingAttachments: state.pendingAttachments,
    composerText: state.composerText,
    replyTarget: state.composerReplyTarget
  });
}

export function resolveAccountPrefKey(scope: SessionBucketAuthScope): string | null {
  const orgId = typeof scope.orgId === "string" ? scope.orgId.trim() : "";
  const userId = typeof scope.userId === "string" ? scope.userId.trim() : "";
  if (!orgId && !userId) return null;
  return `${orgId || "_"}:${userId || "_"}`;
}

/**
 * 切走当前运行模式前，将已就绪的会话列表、分组与当前激活对话快照写入对应内存分桶。
 * 若尚处于未建连冷加载/仅展示旧缓存状态，避免用不完整数据覆盖原有缓存或虚增 TTL。
 * @author ding.shichen
 */
export function snapshotCurrentBucketToCache(state: HarnessUiState): void {
  const scope = getAuthScope(state);
  const bucketKey = resolveSessionBucketKey(
    state.executionMode,
    state.executionMode === "cloud" ? scope : null
  );
  if (!bucketKey) return;
  upsertSessionBucketDrafts(bucketKey, collectCurrentBucketDrafts(state), scope);
  if (!state.connected && (state.sessionsLoading || state.isShowingCachedBucket)) {
    return;
  }
  const nonEphemeralSessions = state.sessions.filter((item) => !item.isEphemeral);
  upsertSessionBucketList(bucketKey, {
    scope: state.executionMode,
    workspaceId: null,
    orgId: scope.orgId,
    userId: scope.userId,
    sessions: nonEphemeralSessions,
    sessionGroups: state.sessionGroups,
    environment: state.environment
  });
  if (
    state.activeSessionId &&
    state.activeEphemeralSession?.id !== state.activeSessionId
  ) {
    const snapshot = buildCachedActiveSnapshotFromState(state);
    if (snapshot) {
      upsertSessionBucketActiveSession(bucketKey, snapshot, scope, {
        scope: state.executionMode,
        workspaceId: null,
        sessions: nonEphemeralSessions,
        sessionGroups: state.sessionGroups,
        environment: state.environment
      });
    }
  } else if (nonEphemeralSessions.length === 0) {
    clearSessionBucketActiveSession(bucketKey);
  }
}

/**
 * 在当前桶内发生新建、重命名、置顶、归档、删除或分组调整后，立即同步更新内存分桶缓存。
 * @author ding.shichen
 */
export function syncCurrentBucketMetaToCache(state: HarnessUiState): void {
  const scope = getAuthScope(state);
  if (isUnifiedDesktopMode(state)) {
    upsertSessionBucketList("local-daemon", {
      scope: "local-daemon",
      workspaceId: null,
      orgId: scope.orgId,
      userId: scope.userId,
      sessions: state.localSessions.filter((item) => !item.isEphemeral),
      sessionGroups: state.localSessionGroups,
      environment: state.localEnvironment
    });
    const cloudKey = resolveSessionBucketKey("cloud", scope);
    if (cloudKey) {
      upsertSessionBucketList(cloudKey, {
        scope: "cloud",
        workspaceId: null,
        orgId: scope.orgId,
        userId: scope.userId,
        sessions: state.cloudSessions.filter((item) => !item.isEphemeral),
        sessionGroups: state.cloudSessionGroups,
        environment: null
      });
    }
    return;
  }
  const bucketKey = resolveSessionBucketKey(
    state.executionMode,
    state.executionMode === "cloud" ? scope : null
  );
  if (!bucketKey) return;
  upsertSessionBucketDrafts(bucketKey, collectCurrentBucketDrafts(state), scope);
  const nonEphemeralSessions = state.sessions.filter((item) => !item.isEphemeral);
  upsertSessionBucketList(bucketKey, {
    scope: state.executionMode,
    workspaceId: null,
    orgId: scope.orgId,
    userId: scope.userId,
    sessions: nonEphemeralSessions,
    sessionGroups: state.sessionGroups,
    environment: state.environment
  });
  if (
    state.activeSessionId &&
    state.activeEphemeralSession?.id !== state.activeSessionId
  ) {
    const snapshot = buildCachedActiveSnapshotFromState(state);
    if (snapshot) {
      upsertSessionBucketActiveSession(bucketKey, snapshot, scope, {
        scope: state.executionMode,
        workspaceId: null,
        sessions: nonEphemeralSessions,
        sessionGroups: state.sessionGroups,
        environment: state.environment
      });
    }
  } else if (nonEphemeralSessions.length === 0) {
    clearSessionBucketActiveSession(bucketKey);
  } else {
    const existing = getValidSessionBucketCache(bucketKey, scope);
    if (existing?.activeSession) {
      const matched = nonEphemeralSessions.find(
        (item) => item.id === existing.activeSession!.sessionId
      );
      if (!matched || matched.isArchived) {
        clearSessionBucketActiveSession(bucketKey, existing.activeSession.sessionId);
      }
    }
  }
}

/**
 * 根据目标分桶的缓存命中情况构造切换状态补丁：
 * 命中时先恢复列表、分组与上次打开对话，未命中或已失效时回落至 #223 骨架加载态。
 * @author ding.shichen
 */
export function buildHydrationPatchFromBucket(
  cachedBucket: SessionBucketCacheEntry | null,
  mode: "cloud" | "local-daemon",
  accountScopeKeyOrWorkspaceId: string | null,
  requestedSessionId?: string,
  options?: {
    bucketKey?: SessionBucketKey | null;
    authScope?: SessionBucketAuthScope;
  }
): {
  hasListCache: boolean;
  hasActiveCache: boolean;
  patch: Partial<HarnessUiState>;
} {
  const resolvedAuthScope: SessionBucketAuthScope = options?.authScope ?? {
    orgId: cachedBucket?.orgId ?? null,
    userId: cachedBucket?.userId ?? null
  };
  const targetBucketKey =
    options?.bucketKey ??
    cachedBucket?.bucketKey ??
    resolveSessionBucketKey(mode, mode === "cloud" ? accountScopeKeyOrWorkspaceId : null);
  const storedDrafts = targetBucketKey
    ? getSessionBucketDrafts(targetBucketKey, resolvedAuthScope)
    : {};
  const restoredDrafts: Record<string, SessionDraftState> =
    Object.keys(storedDrafts).length > 0
      ? storedDrafts
      : cachedBucket?.sessionDrafts
        ? { ...cachedBucket.sessionDrafts }
        : {};

  const commonReset: Partial<HarnessUiState> = {
    sessionDrafts: restoredDrafts,
    terminalTabsBySession: {},
    activeTerminalIdBySession: {},
    desktopVncUrl: null,
    desktopVncConnecting: false,
    desktopVncError: null,
    browserAutoOpenedForTakeover: false,
    cloudSyncStatus: "synced",
    cloudSyncError: null,
    lastCloudSyncedAt: null,
    sessionSyncById: {},
    sessionSyncConflict: null,
    dismissedSyncBannerSessionId: null,
    backgroundRefreshError: null,
    deepLinkError: null,
    mcpCapabilitiesByServer: {}
  };

  if (!cachedBucket) {
    return {
      hasListCache: false,
      hasActiveCache: false,
      patch: {
        ...EMPTY_ACTIVE_SESSION_STATE,
        ...commonReset,
        sessions: [],
        sessionsLoading: true,
        sessionGroups: [],
        isShowingCachedBucket: false
      }
    };
  }

  const activeSnap = cachedBucket.activeSession;
  const canHydrateActive = Boolean(
    activeSnap &&
      (!requestedSessionId || requestedSessionId === activeSnap.sessionId) &&
      cachedBucket.sessions.some((item) => item.id === activeSnap.sessionId)
  );
  const activeDraft =
    canHydrateActive && activeSnap ? restoredDrafts[activeSnap.sessionId] : undefined;
  const fallbackSaSlice =
    canHydrateActive &&
    activeSnap &&
    (!Array.isArray(activeSnap.sessionTickets) ||
      !Array.isArray(activeSnap.pendingBotAttentions) ||
      !Array.isArray(activeSnap.botRouterStates))
      ? reconstructSuperagentSliceFromEvents(activeSnap.events)
      : null;

  let expectedTargetSessionId: string | null = null;
  if (!canHydrateActive && cachedBucket.sessions.length > 0) {
    if (
      requestedSessionId &&
      cachedBucket.sessions.some((item) => item.id === requestedSessionId)
    ) {
      expectedTargetSessionId = requestedSessionId;
    } else {
      const scopedId = readScopedActiveSessionId(mode, accountScopeKeyOrWorkspaceId);
      const fallbackTarget =
        cachedBucket.sessions.find((item) => item.id === scopedId) ??
        cachedBucket.sessions.find((item) => !item.isArchived) ??
        cachedBucket.sessions[0]!;
      expectedTargetSessionId = fallbackTarget.id;
    }
  }

  return {
    hasListCache: true,
    hasActiveCache: canHydrateActive,
    patch: {
      ...EMPTY_ACTIVE_SESSION_STATE,
      ...commonReset,
      sessions: [...cachedBucket.sessions],
      sessionsLoading: false,
      sessionGroups: [...cachedBucket.sessionGroups],
      isShowingCachedBucket: true,
      ...(cachedBucket.environment ? { environment: cachedBucket.environment } : {}),
      ...(canHydrateActive && activeSnap
        ? {
            activeSessionId: activeSnap.sessionId,
            loadingSessionId: null,
            sessionLoadError: null,
            activeSessionStatus: activeSnap.status,
            activeSessionSpaceStatus: activeSnap.spaceStatus ?? null,
            activeSessionSnapshotUnavailable: Boolean(activeSnap.snapshotUnavailable),
            wakingSessionSpace: false,
            activeEvents: [...activeSnap.events],
            activeEventAppendLog: null,
            messages: [...activeSnap.messages],
            subagentRuns: Array.isArray(activeSnap.subagentRuns)
              ? [...activeSnap.subagentRuns]
              : reconstructSubagentRunsFromEvents(activeSnap.events, activeSnap.status),
            backgroundTasks: Array.isArray(activeSnap.backgroundTasks)
              ? [...activeSnap.backgroundTasks]
              : reconstructBackgroundTasksFromEvents(activeSnap.events),
            planRecords: Array.isArray(activeSnap.planRecords)
              ? [...activeSnap.planRecords]
              : reconstructPlanRecordsFromEvents(activeSnap.events, activeSnap.messages),
            checkpoints: [...activeSnap.checkpoints],
            todos: [...activeSnap.todos],
            diffs: [...activeSnap.diffs],
            artifacts: filterFinalArtifacts(activeSnap.artifacts),
            contextSnapshot: activeSnap.contextSnapshot,
            compactions: [...activeSnap.compactions],
            sessionUsage: activeSnap.sessionUsage,
            pendingInterrupt: sanitizeCachedInterrupt(activeSnap.pendingInterrupt),
            sessionError: activeSnap.sessionError,
            mcpWarnings: [...activeSnap.mcpWarnings],
            activeSessionControl: activeSnap.activeSessionControl,
            lastSeenSeq: activeSnap.lastSeenSeq,
            activeArtifactId: activeSnap.activeArtifactId,
            activeArtifactFile: null,
            imLibraryPreviewArtifactId: null,
            imLibraryPreviewFile: null,
            sessionTickets: Array.isArray(activeSnap.sessionTickets)
              ? [...activeSnap.sessionTickets]
              : (fallbackSaSlice?.tickets ?? []),
            pendingBotAttentions: Array.isArray(activeSnap.pendingBotAttentions)
              ? [...activeSnap.pendingBotAttentions]
              : (fallbackSaSlice?.pendingAttentions ?? []),
            botRouterStates: Array.isArray(activeSnap.botRouterStates)
              ? [...activeSnap.botRouterStates]
              : (fallbackSaSlice?.routerStates ?? []),
            activeSessionBotProfile: activeSnap.activeSessionBotProfile ?? null,
            sessionLibraryFiles: Array.isArray(activeSnap.sessionLibraryFiles)
              ? [...activeSnap.sessionLibraryFiles]
              : [],
            sessionLibrarySessionId:
              activeSnap.sessionLibrarySessionId ??
              (Array.isArray(activeSnap.sessionLibraryFiles) &&
              activeSnap.sessionLibraryFiles.length > 0
                ? activeSnap.sessionId
                : null),
            dismissedAttentionIds: activeSnap.dismissedAttentionIds
              ? { ...activeSnap.dismissedAttentionIds }
              : {},
            composerDraftSessionId: activeSnap.sessionId,
            ...(activeDraft
              ? {
                  inlineComments: activeDraft.inlineComments,
                  pendingAttachments: activeDraft.pendingAttachments,
                  composerText: activeDraft.composerText ?? "",
                  composerReplyTarget: activeDraft.replyTarget ?? null
                }
              : {})
          }
        : expectedTargetSessionId
          ? {
              loadingSessionId: expectedTargetSessionId,
              imLibraryPreviewArtifactId: null,
              imLibraryPreviewFile: null
            }
          : { imLibraryPreviewArtifactId: null, imLibraryPreviewFile: null })
    }
  };
}

/**
 * 更新指定会话的未提交草稿快照；当批注与附件均为空时移除键以保持字典精简。
 *
 * @author ding.shichen
 */
export function writeSessionDraft(
  drafts: Record<string, SessionDraftState>,
  sessionId: string | null,
  draft: SessionDraftState
): Record<string, SessionDraftState> {
  if (!sessionId) return drafts;
  const composerText = draft.composerText ?? "";
  const replyTarget = draft.replyTarget ?? null;
  const isEmpty =
    draft.inlineComments.length === 0 &&
    draft.pendingAttachments.length === 0 &&
    composerText.length === 0 &&
    replyTarget === null;
  if (isEmpty) {
    if (!(sessionId in drafts)) return drafts;
    const next = { ...drafts };
    delete next[sessionId];
    return next;
  }
  return {
    ...drafts,
    [sessionId]: {
      inlineComments: draft.inlineComments,
      pendingAttachments: draft.pendingAttachments,
      ...(composerText ? { composerText } : {}),
      ...(replyTarget ? { replyTarget } : {})
    }
  };
}

/**
 * 彻底删除指定会话的草稿缓存（用于会话删除后清理）。
 *
 * @author ding.shichen
 */
export function removeSessionDraft(
  drafts: Record<string, SessionDraftState>,
  sessionId: string
): Record<string, SessionDraftState> {
  if (!(sessionId in drafts)) return drafts;
  const next = { ...drafts };
  delete next[sessionId];
  return next;
}


export function createTerminalTabId(): string {
  const raw =
    typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
      ? crypto.randomUUID().replace(/-/g, "").slice(0, 10)
      : `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  return `term_${raw}`;
}

export function nextTerminalTabTitle(tabs: readonly TerminalTabItem[]): string {
  let maxNum = 0;
  for (const tab of tabs) {
    const match = /^(?:终端|Terminal)\s+(\d+)$/i.exec(tab.title.trim());
    if (match) {
      maxNum = Math.max(maxNum, Number(match[1]));
    }
  }
  return `终端 ${maxNum + 1}`;
}

export function omitSessionKey<T>(record: Record<string, T>, sessionId: string): Record<string, T> {
  if (!(sessionId in record)) return record;
  const next = { ...record };
  delete next[sessionId];
  return next;
}

export function resolveCurrentDraftOwnerId(
  s: Pick<HarnessUiState, "activeSessionId" | "loadingSessionId" | "composerDraftSessionId">
): string | null {
  return s.loadingSessionId ? (s.composerDraftSessionId ?? s.activeSessionId) : s.activeSessionId;
}

/**
 * 在切换当前激活草稿归属会话时原子保存旧会话草稿并恢复目标会话草稿（用于点击会话瞬间与加载完成兜底，防止在途请求覆盖用户新输入）。
 * @author ding.shichen
 */
export function buildComposerDraftSwitchPatch(
  s: Pick<
    HarnessUiState,
    | "activeSessionId"
    | "loadingSessionId"
    | "activeEphemeralSession"
    | "composerDraftSessionId"
    | "composerText"
    | "composerReplyTarget"
    | "composerDraftEpoch"
    | "inlineComments"
    | "pendingAttachments"
    | "sessionDrafts"
  >,
  targetSessionId: string | null,
  options?: { targetIsEphemeral?: boolean }
): Partial<HarnessUiState> {
  const outgoingOwnerId = resolveCurrentDraftOwnerId(s);
  if (outgoingOwnerId === targetSessionId && targetSessionId !== null) {
    return {};
  }
  let nextDrafts = s.sessionDrafts;
  const prevWasEphemeral = s.activeEphemeralSession?.id === outgoingOwnerId;
  if (outgoingOwnerId && !prevWasEphemeral) {
    nextDrafts = writeSessionDraft(nextDrafts, outgoingOwnerId, {
      inlineComments: s.inlineComments,
      pendingAttachments: s.pendingAttachments,
      composerText: s.composerText,
      replyTarget: s.composerReplyTarget
    });
  }
  const targetDraft: SessionDraftState = options?.targetIsEphemeral
    ? { inlineComments: [], pendingAttachments: [], composerText: "", replyTarget: null }
    : targetSessionId
      ? (nextDrafts[targetSessionId] ?? {
          inlineComments: [],
          pendingAttachments: [],
          composerText: "",
          replyTarget: null
        })
      : { inlineComments: [], pendingAttachments: [], composerText: "", replyTarget: null };
  return {
    composerDraftSessionId: targetSessionId,
    inlineComments: targetDraft.inlineComments,
    pendingAttachments: targetDraft.pendingAttachments,
    composerText: targetDraft.composerText ?? "",
    composerReplyTarget: targetDraft.replyTarget ?? null,
    composerDraftEpoch: s.composerDraftEpoch + 1,
    sessionDrafts: nextDrafts
  };
}

/**
 * 将未落库的草稿/欢迎态物化为真实服务端会话并置为当前激活会话；
 * 同 storeRuntime.serverEpoch 内并发调用复用同一在途请求，防止重复创建空会话。
 *
 * @author ding.shichen
 */
export async function materializeDraftSession(
  get: () => HarnessUiState,
  set: (partial: Partial<HarnessUiState> | ((s: HarnessUiState) => Partial<HarnessUiState>)) => void,
  options?: { title?: string }
): Promise<string | null> {
  const existingId = get().activeSessionId;
  if (existingId) return existingId;

  const startEpoch = storeRuntime.serverEpoch;
  const startDraftSeq = storeRuntime.draftMaterializeSeq;
  if (
    storeRuntime.inFlightMaterialize &&
    storeRuntime.inFlightMaterialize.epoch === startEpoch &&
    storeRuntime.inFlightMaterialize.draftSeq === startDraftSeq
  ) {
    return storeRuntime.inFlightMaterialize.promise;
  }

  const run = (async (): Promise<string | null> => {
    storeRuntime.sessionActionSeq += 1;
    const {
      client,
      settings,
      environment,
      executionMode,
      authStatus,
      currentUser,
      pendingSessionReasoningEffort,
      pendingSessionGroupId,
      pendingSessionPermissionMode,
      pendingSessionProjectId,
      pendingSessionWorkspaceRoot,
      pendingSessionUseWorktree,
      pendingSessionIsEphemeral
    } = get();
    const enabled = getEnabledModels(settings);
    const preferred =
      settings?.activeModelId && enabled.some((m) => m.id === settings.activeModelId)
        ? settings.activeModelId
        : enabled[0]?.id;
    const preferredModel = enabled.find((m) => m.id === preferred);
    const effectivePendingReasoningEffort =
      pendingSessionReasoningEffort !== null
        ? reconcileSessionReasoningEffortForModel(preferredModel, pendingSessionReasoningEffort)
        : null;
    const normalizedTitle = options?.title?.trim().slice(0, 48) || undefined;
    const isEphemeral = Boolean(pendingSessionIsEphemeral);
    const isCloudSandbox =
      environment?.mode === "sandbox" ||
      (executionMode === "cloud" && (authStatus === "authenticated" || Boolean(currentUser)));
    const isExplicitNoProject = !isCloudSandbox && !isEphemeral && pendingSessionProjectId === null;
    const resolvedWorkspaceRoot = isExplicitNoProject
      ? undefined
      : pendingSessionWorkspaceRoot?.trim() ||
        (!isCloudSandbox ? environment?.activeRoot?.trim() || undefined : undefined);

    const created = await client.call("session.create", {
      ...(normalizedTitle ? { title: normalizedTitle } : {}),
      modelId: preferred || undefined,
      reasoningEffort: effectivePendingReasoningEffort ?? undefined,
      ...(!isEphemeral && pendingSessionGroupId ? { groupId: pendingSessionGroupId } : {}),
      ...(!isCloudSandbox && !isEphemeral && pendingSessionProjectId !== undefined
        ? { projectId: pendingSessionProjectId }
        : {}),
      ...(resolvedWorkspaceRoot ? { workspaceRoot: resolvedWorkspaceRoot } : {}),
      ...(pendingSessionPermissionMode ? { permissionMode: pendingSessionPermissionMode } : {}),
      ...(!isEphemeral &&
      !isExplicitNoProject &&
      pendingSessionUseWorktree &&
      isEnvironmentGitRepo(environment)
        ? { useWorktree: true }
        : {}),
      ...(isEphemeral ? { isEphemeral: true } : {})
    });
    if (startEpoch !== storeRuntime.serverEpoch) return null;

    if (!isEphemeral && storeRuntime.activeInitTracking && storeRuntime.activeInitTracking.epoch === startEpoch) {
      storeRuntime.activeInitTracking.created.set(created.id, created);
      storeRuntime.activeInitTracking.deleted.delete(created.id);
    }

    // 若用户在 session.create 返回前已新建另一个草稿或切换到其他会话，保留后台新建会话继续执行但不劫持当前视图
    const stillOnSameDraft = startDraftSeq === storeRuntime.draftMaterializeSeq && get().activeSessionId === null;
    if (!stillOnSameDraft) {
      if (isEphemeral) {
        void client.call("session.delete", { sessionId: created.id }).catch(() => {});
        return null;
      }
      set((s) =>
        buildSessionPoolUpdatePatch(
          s,
          executionMode === "cloud" ? "cloud" : "local",
          (list) => [created, ...list.filter((item) => item.id !== created.id)]
        )
      );
      syncCurrentBucketMetaToCache(get());
      return created.id;
    }

    // 在 session.create 返回后实时读取最新草稿状态，避免用 await 前的旧快照覆写用户在等待期间的新输入
    let draftPresetId: string | null = null;
    set((s) => {
      draftPresetId = isEphemeral ? null : s.activePresetId;
      return {
        pendingSessionReasoningEffort: null,
        pendingSessionGroupId: null,
        pendingSessionPermissionMode: null,
        pendingSessionProjectId: undefined,
        pendingSessionWorkspaceRoot: null,
        pendingSessionUseWorktree: false,
        pendingSessionIsEphemeral: false,
        ...(isEphemeral
          ? {
              activeEphemeralSession: created,
              composerDraftSessionId: created.id
            }
          : {
              ...buildSessionPoolUpdatePatch(
                s,
                executionMode === "cloud" ? "cloud" : "local",
                (list) => [created, ...list.filter((item) => item.id !== created.id)]
              ),
              composerDraftSessionId: created.id,
              sessionDrafts: writeSessionDraft(s.sessionDrafts, created.id, {
                inlineComments: s.inlineComments,
                pendingAttachments: s.pendingAttachments,
                composerText: s.composerText,
                replyTarget: s.composerReplyTarget
              }),
              ...(s.executionMode === "cloud"
                ? { cloudLastActiveSessionId: created.id }
                : {})
            })
      };
    });

    if (!isEphemeral) {
      syncCurrentBucketMetaToCache(get());
    }

    await get().selectSession(created.id, !isEphemeral);
    if (startEpoch === storeRuntime.serverEpoch && get().activeSessionId === created.id && draftPresetId) {
      set({ activePresetId: draftPresetId });
    }
    return get().activeSessionId ?? created.id;
  })();

  const tracker = { epoch: startEpoch, draftSeq: startDraftSeq, promise: run };
  storeRuntime.inFlightMaterialize = tracker;
  try {
    return await run;
  } finally {
    if (storeRuntime.inFlightMaterialize === tracker) {
      storeRuntime.inFlightMaterialize = null;
    }
  }
}

export async function ensureActiveSessionId(
  get: () => HarnessUiState,
  set: (partial: Partial<HarnessUiState> | ((s: HarnessUiState) => Partial<HarnessUiState>)) => void,
  options?: { title?: string }
): Promise<string | null> {
  return materializeDraftSession(get, set, options);
}

const REVOKED_BOT_DM_ERROR_CODES = new Set([
  "BOT_DM_REVOKED",
  "BOT_NOT_FOUND",
  "BOT_DISABLED"
]);

const GENERIC_ACCESS_ERROR_CODES = new Set([
  "FORBIDDEN",
  "SESSION_NOT_FOUND",
  "CLOUD_SESSION_NOT_FOUND",
  "CLOUD_SESSION_UNAVAILABLE"
]);

/**
 * 判断异常是否属于已收回/已停用的 Bot 私聊访问拒绝（用于安静退出而不弹提示或说明墙），
 * 同时保留普通跨用户云端会话深链的无权访问提示。
 * @author ding.shichen
 */
export function isRevokedCloudSessionError(
  err: unknown,
  knownSessionKind?: SessionSummary["kind"]
): boolean {
  if (!err || typeof err !== "object") return false;
  const typed = err as { status?: unknown; code?: unknown; message?: unknown };
  const status = typeof typed.status === "number" ? typed.status : undefined;
  const code = typeof typed.code === "string" ? typed.code : undefined;
  const message = typeof typed.message === "string" ? typed.message : "";

  if (code && REVOKED_BOT_DM_ERROR_CODES.has(code)) {
    return true;
  }
  if (
    message.includes("仅 Bot 创建者可与其一对一对话") ||
    message.includes("已失去该 Bot 的访问权限") ||
    message.includes("该 Bot 已被组织管理员停用")
  ) {
    return true;
  }
  if (knownSessionKind === "bot_dm") {
    if (status === 403 || status === 404) return true;
    if (code && GENERIC_ACCESS_ERROR_CODES.has(code)) return true;
    if (
      message.includes("无权访问") ||
      message.includes("未找到对应的云端对话") ||
      message.includes("会话不存在或当前账号无权访问")
    ) {
      return true;
    }
  }
  return false;
}

/**
 * 安静退出已收回或不再存在的云端会话：
 * 从本地列表、缓存与活跃态静默移除，若有其他可用会话则切入下一个，否则回到干净空态，不弹 Toast 也不显示错误横幅。
 * @author ding.shichen
 */
export async function quietlyExitRevokedSession(
  get: () => HarnessUiState,
  set: (partial: Partial<HarnessUiState> | ((s: HarnessUiState) => Partial<HarnessUiState>)) => void,
  sessionId: string
): Promise<void> {
  const before = get();
  const wasCurrent =
    before.activeSessionId === sessionId || before.loadingSessionId === sessionId;
  if (before.activeSessionId === sessionId) {
    storeRuntime.clearActiveSubscription();
  }
  if (wasCurrent) {
    storeRuntime.selectSessionSeq += 1;
  }

  set((s) => {
    const origin = resolveSessionOrigin(s, sessionId);
    const poolPatch = buildSessionPoolUpdatePatch(s, origin, (list) =>
      list.filter((item) => item.id !== sessionId)
    );
    const nextActiveCloudSessions = s.activeCloudSessions.filter(
      (entry) => entry.session.id !== sessionId
    );
    const nextSyncById = { ...s.sessionSyncById };
    delete nextSyncById[sessionId];
    const shouldResetActive =
      s.activeSessionId === sessionId || s.loadingSessionId === sessionId;
    return {
      ...poolPatch,
      activeCloudSessions: nextActiveCloudSessions,
      sessionDrafts: removeSessionDraft(s.sessionDrafts, sessionId),
      sessionSyncById: nextSyncById,
      deepLinkError: null,
      ...(shouldResetActive
        ? {
            ...EMPTY_ACTIVE_SESSION_STATE,
            loadingSessionId: null,
            sessionLoadError: null,
            sessionError: null,
            cloudSyncError: null,
            composerDraftEpoch: s.composerDraftEpoch + 1
          }
        : {})
    };
  });

  syncCurrentBucketMetaToCache(get());

  if (wasCurrent) {
    const remaining = get().sessions.filter((item) => !item.isArchived && !item.isEphemeral);
    const fallback = remaining[0];
    if (fallback && fallback.id !== sessionId) {
      await get().selectSession(fallback.id, false);
    }
  }
}
