import type {
  EnvironmentInfo,
  EnvironmentPreset,
  HarnessSettings,
  MemoryFileSummary,
  Project,
  RoutineDefinition,
  SessionGroup,
  SessionSummary,
  SkillSummary,
  WorkspaceTreeNode
} from "@tracking-harness/protocol";
import {
  canSwitchCloudExecutionMode,
  type IPlatformBridge
} from "../../bridge/platform-bridge.js";
import {
  mergeRecentWorkspaceRoots,
  readScopedActiveSessionId,
  readStoredUiPrefs
} from "../../utils/preferences.js";
import {
  getValidSessionBucketCache,
  resolveSessionBucketKey,
  upsertSessionBucketList
} from "../../utils/session-memory-cache.js";
import type {
  ImRightPanelTab,
  SessionDraftState,
  SessionOrigin,
  HarnessStoreSlice
} from "../types.js";
import {
  countRunningBackgroundTasks,
  isEnvironmentGitRepo,
  resolveWindowDeviceLabel,
  isSessionActiveOrAwaiting,
  isManagedLocalDaemonUrl,
  formatConnectionErrorMessage
} from "../selectors.js";
import {
  storeRuntime
} from "../runtime-context.js";
import {
  disposeActiveEphemeralSession,
  EMPTY_ACTIVE_SESSION_STATE,
  getAuthScope,
  createRpcClientForTarget,
  resolveAccountPrefKey,
  snapshotCurrentBucketToCache,
  syncCurrentBucketMetaToCache,
  buildHydrationPatchFromBucket,
  ensureActiveSessionId,
  isRevokedCloudSessionError,
  quietlyExitRevokedSession
} from "../helpers/session-cache-and-drafts.js";
import {
  needsLocalDaemonRuntimeContextRefresh,
  refreshBaselineContext
} from "../helpers/auth-and-takeover-helpers.js";
import {
  buildScopedAssetsPatch,
  isUnifiedDesktopMode,
  mergeUnifiedSessionGroups,
  mergeUnifiedSessions,
  resolveCloudFallbackModel
} from "../helpers/unified-desktop.js";

type ConnectionAndSyncSliceKeys =
  | "workspaces"
  | "activeWorkspaceId"
  | "cloudLastActiveSessionId"
  | "executionMode"
  | "configTargetMode"
  | "switchingExecutionMode"
  | "localConnected"
  | "localConnectionError"
  | "localSessionsLoading"
  | "cloudConnected"
  | "cloudConnectionError"
  | "cloudSessionsLoading"
  | "deepLinkError"
  | "cloudSyncStatus"
  | "cloudSyncError"
  | "lastCloudSyncedAt"
  | "sessionSyncById"
  | "sessionSyncConflict"
  | "dismissedSyncBannerSessionId"
  | "connected"
  | "connectionError"
  | "selectWorkspace"
  | "createWorkspace"
  | "switchToCloudWorkspace"
  | "ensureActiveSession"
  | "switchToLocalDaemon"
  | "refreshSessions"
  | "refreshActiveCloudSessions"
  | "takeoverSessionControl"
  | "syncLocalDaemonRuntimeContext"
  | "ensureFreshLocalDaemonRuntimeContextIfNeeded"
  | "clearDeepLinkError"
  | "refreshCloudSessions"
  | "retryLocalDaemonConnection"
  | "bootstrapUnifiedDesktop"
  | "switchDraftExecutionMode"
  | "setConfigTargetMode"
  | "retrySessionSync"
  | "clearBackgroundRefreshError"
  | "retryBackgroundRefresh"
  | "setSessionSyncState"
  | "setSessionSyncConflict"
  | "resolveSessionSyncConflict"
  | "setCloudSyncOffline"
  | "switchExecutionMode"
  | "openCloudSessionDeepLink"
  | "init"
  | "setServerUrl"
  | "setPlatformBridge";

const LEGACY_ROOTS_IMPORTED_FLAG_KEY = "tracking-harness:legacy-roots-imported-v1";

/**
 * 加载本地守护进程的项目列表，并在首次升级时一次性将浏览器缓存的历史 `recentWorkspaceRoots` 导入为初始项目。
 * 对未实现 `project.*` RPC 的旧版服务端或测试简化 mock 静默回退为空列表。
 * @author ding.shichen
 */
async function loadLocalProjectsWithLegacyImport(
  rpcClient: { call: (...args: any[]) => Promise<any> },
  legacyRoots: readonly string[]
): Promise<Project[] | null> {
  if (!rpcClient || typeof rpcClient.call !== "function") return null;
  try {
    const initial = await rpcClient.call("project.list");
    if (!Array.isArray(initial)) return null;
    const alreadyImported =
      typeof globalThis.localStorage !== "undefined" &&
      globalThis.localStorage.getItem(LEGACY_ROOTS_IMPORTED_FLAG_KEY) === "1";
    const candidates = legacyRoots.filter((p) => typeof p === "string" && p.trim().length > 0);
    if (!alreadyImported && candidates.length > 0) {
      const importRes = await rpcClient
        .call("project.importLegacyRoots", { paths: candidates })
        .catch(() => null);
      try {
        globalThis.localStorage?.setItem(LEGACY_ROOTS_IMPORTED_FLAG_KEY, "1");
      } catch {
        // 忽略存储限制
      }
      if (importRes && Array.isArray(importRes.projects)) {
        return importRes.projects as Project[];
      }
    }
    return initial as Project[];
  } catch {
    return null;
  }
}

export const createConnectionAndSyncSlice: HarnessStoreSlice<ConnectionAndSyncSliceKeys> = (set, get) => ({
  workspaces: [],

  activeWorkspaceId: null,

  cloudLastActiveSessionId: null,

  executionMode: "cloud",

  configTargetMode: "local-daemon",

  switchingExecutionMode: false,

  localConnected: false,

  localConnectionError: null,

  localSessionsLoading: false,

  cloudConnected: false,

  cloudConnectionError: null,

  cloudSessionsLoading: false,

  deepLinkError: null,

  cloudSyncStatus: "synced",

  cloudSyncError: null,

  lastCloudSyncedAt: null,

  sessionSyncById: {},

  sessionSyncConflict: null,

  dismissedSyncBannerSessionId: null,

  connected: false,

  connectionError: null,

  selectWorkspace: async (_workspaceId: string) => {
    return;
  },

  createWorkspace: async (_name: string) => {
    return null;
  },

  switchToCloudWorkspace: async (_workspaceId: string, sessionId?: string) => {
    await get().switchExecutionMode("cloud", sessionId ? { sessionId } : undefined);
  },

  ensureActiveSession: async () => {
    return ensureActiveSessionId(get, set);
  },

  switchToLocalDaemon: async () => {
    const { platformBridge, executionMode } = get();
    const daemonUrl = (platformBridge?.localDaemonUrl || "").trim();
    if (!daemonUrl || executionMode === "local-daemon") return;
    snapshotCurrentBucketToCache(get());
    disposeActiveEphemeralSession(get, set);
    storeRuntime.selectSessionSeq += 1;
    storeRuntime.sessionActionSeq += 1;
    storeRuntime.cloudBotRefreshSeq += 1;
    storeRuntime.deletingBotIds.clear();
    storeRuntime.deletedBotIds.clear();
    storeRuntime.dispatchedChatNotificationKeys.clear();
    storeRuntime.serverEpoch += 1;
    const currentSwitchSeq = ++storeRuntime.switchExecutionModeSeq;
    storeRuntime.activeInitTracking = null;
    storeRuntime.sideChatReqSeq += 1;
    storeRuntime.clearActiveSubscription();
    const scope = getAuthScope(get());
    const cachedLocal = getValidSessionBucketCache("local-daemon", scope);
    const hydration = buildHydrationPatchFromBucket(cachedLocal, "local-daemon", null, undefined, {
      bucketKey: "local-daemon",
      authScope: scope
    });
    const normalizedLocalUrl = daemonUrl.replace(/\/+$/, "");
    const nextClient = createRpcClientForTarget(normalizedLocalUrl, "local-daemon", null, get);

    set((s) => ({
      executionMode: "local-daemon",
      activeWorkspaceId: null,
      client: nextClient,
      connected: false,
      connectionError: null,
      ...hydration.patch,
      composerDraftEpoch: s.composerDraftEpoch + 1
    }));
    storeRuntime.inFlightInit = null;
    try {
      await get().syncLocalDaemonRuntimeContext();
      if (currentSwitchSeq !== storeRuntime.switchExecutionModeSeq) return;
      if (hydration.hasListCache) {
        await get().init(daemonUrl, { preserveCachedState: true });
      } else {
        await get().init(daemonUrl);
      }
      if (currentSwitchSeq !== storeRuntime.switchExecutionModeSeq) return;
      await get().refreshActiveCloudSessions();
    } finally {
      if (currentSwitchSeq === storeRuntime.switchExecutionModeSeq) {
        set({ sessionsLoading: false, isShowingCachedBucket: false });
      }
    }
  },

  refreshSessions: async () => {
    const state = get();
    if (isUnifiedDesktopMode(state)) {
      const startEpoch = storeRuntime.serverEpoch;
      const startActionSeq = storeRuntime.sessionActionSeq;
      const startActiveId = state.activeSessionId;
      const startLastSeenSeq = state.lastSeenSeq;
      const localClient = state.localClient;
      const cloudClient = state.cloudClient;

      const [localRes, cloudRes] = await Promise.all([
        state.localConnected && localClient && typeof localClient.call === "function"
          ? localClient.call("session.list").catch(() => null)
          : Promise.resolve(null),
        state.cloudConnected && cloudClient && typeof cloudClient.call === "function"
          ? cloudClient.call("session.list").catch(() => null)
          : Promise.resolve(null)
      ]);
      if (startEpoch !== storeRuntime.serverEpoch) return;
      if (!Array.isArray(localRes) && !Array.isArray(cloudRes)) return;

      const curState = get();
      const activeSessionAdvanced =
        curState.activeSessionId !== null &&
        (startActionSeq !== storeRuntime.sessionActionSeq ||
          (curState.activeSessionId === startActiveId && curState.lastSeenSeq > startLastSeenSeq));

      const applyActiveStatusPreserve = (list: SessionSummary[]) =>
        list
          .filter((item) => !item.isEphemeral)
          .map((item) =>
            activeSessionAdvanced && item.id === curState.activeSessionId
              ? {
                  ...item,
                  status: curState.activeSessionStatus,
                  runningBackgroundTaskCount: countRunningBackgroundTasks(curState.backgroundTasks)
                }
              : item
          );

      const nextLocal = Array.isArray(localRes)
        ? applyActiveStatusPreserve(localRes)
        : curState.localSessions;
      const nextCloud = Array.isArray(cloudRes)
        ? applyActiveStatusPreserve(cloudRes)
        : curState.cloudSessions;
      const { sessions: merged, sessionOriginById } = mergeUnifiedSessions(nextLocal, nextCloud);
      const activeOrigin = curState.activeSessionId
        ? (curState.sessionOriginById[curState.activeSessionId] ??
          (curState.executionMode === "cloud" ? "cloud" : "local"))
        : null;
      const activePoolRefreshed =
        activeOrigin === "cloud"
          ? Array.isArray(cloudRes)
          : activeOrigin === "local"
            ? Array.isArray(localRes)
            : false;
      const activeDisappearedId =
        activePoolRefreshed &&
        curState.activeSessionId &&
        curState.activeEphemeralSession?.id !== curState.activeSessionId &&
        !merged.some((item) => item.id === curState.activeSessionId)
          ? curState.activeSessionId
          : null;
      if (activeDisappearedId) {
        storeRuntime.clearActiveSubscription();
      }

      set((s) => {
        const mergedMap = new Map(merged.map((item) => [item.id, item]));
        const nextActive = s.activeSessionId ? mergedMap.get(s.activeSessionId) : undefined;
        const currentControlEpoch = s.activeSessionControl?.controlEpoch ?? 0;
        const nextControlEpoch = nextActive?.control?.controlEpoch ?? 0;
        const shouldApplyActiveControl = Boolean(
          nextActive?.control && nextControlEpoch >= currentControlEpoch
        );
        const resolvedActiveControl = shouldApplyActiveControl
          ? nextActive!.control!
          : s.activeSessionControl;
        return {
          localSessions: nextLocal,
          cloudSessions: nextCloud,
          sessions: merged,
          sessionOriginById,
          ...(nextActive
            ? {
                ...(activeSessionAdvanced ? {} : { activeSessionStatus: nextActive.status }),
                activeSessionControl: resolvedActiveControl,
                ...(resolvedActiveControl?.controllerClientId === s.clientId
                  ? { sessionControlTakenOverBy: null }
                  : {})
              }
            : activeDisappearedId && s.activeSessionId === activeDisappearedId
              ? {
                  ...EMPTY_ACTIVE_SESSION_STATE,
                  loadingSessionId: null,
                  sessionLoadError: null,
                  sessionError: null,
                  deepLinkError: null,
                  composerDraftEpoch: s.composerDraftEpoch + 1
                }
              : {})
        };
      });
      if (activeDisappearedId && get().activeSessionId === null) {
        const fallback = get().sessions.find((item) => !item.isArchived && !item.isEphemeral);
        if (fallback) {
          await get().selectSession(fallback.id, false);
        }
      }
      return;
    }

    const { client, connected } = state;
    if (!connected || typeof client.call !== "function") return;
    const startEpoch = storeRuntime.serverEpoch;
    const startActionSeq = storeRuntime.sessionActionSeq;
    const startActiveId = get().activeSessionId;
    const startLastSeenSeq = get().lastSeenSeq;
    try {
      const sessions = await client.call("session.list");
      if (!Array.isArray(sessions) || startEpoch !== storeRuntime.serverEpoch) return;
      const filteredForSubCheck = sessions.filter((item) => !item.isEphemeral);
      const curState = get();
      const activeDisappearedId =
        curState.executionMode === "cloud" &&
        curState.activeSessionId &&
        curState.activeEphemeralSession?.id !== curState.activeSessionId &&
        !filteredForSubCheck.some((item) => item.id === curState.activeSessionId)
          ? curState.activeSessionId
          : null;
      if (
        curState.activeSessionId &&
        curState.activeEphemeralSession?.id !== curState.activeSessionId &&
        !filteredForSubCheck.some((item) => item.id === curState.activeSessionId)
      ) {
        storeRuntime.clearActiveSubscription();
      }
      set((s) => {
        const activeSessionAdvanced =
          s.activeSessionId !== null &&
          (startActionSeq !== storeRuntime.sessionActionSeq ||
            (s.activeSessionId === startActiveId && s.lastSeenSeq > startLastSeenSeq));
        const filtered = sessions
          .filter((item) => !item.isEphemeral)
          .map((item) =>
            activeSessionAdvanced && item.id === s.activeSessionId
              ? {
                  ...item,
                  status: s.activeSessionStatus,
                  runningBackgroundTaskCount: countRunningBackgroundTasks(s.backgroundTasks)
                }
              : item
          );
        const filteredMap = new Map(filtered.map((item) => [item.id, item]));
        const nextActive = s.activeSessionId
          ? filteredMap.get(s.activeSessionId)
          : undefined;
        const nextActiveCloudSessions =
          s.executionMode === "cloud"
            ? s.activeCloudSessions.filter((entry) => {
                const live = filteredMap.get(entry.session.id);
                return live
                  ? isSessionActiveOrAwaiting(live.status) ||
                      (live.runningBackgroundTaskCount ?? 0) > 0
                  : false;
              })
            : s.activeCloudSessions;
        const currentControlEpoch = s.activeSessionControl?.controlEpoch ?? 0;
        const nextControlEpoch = nextActive?.control?.controlEpoch ?? 0;
        const shouldApplyActiveControl = Boolean(
          nextActive?.control && nextControlEpoch >= currentControlEpoch
        );
        const resolvedActiveControl = shouldApplyActiveControl
          ? nextActive!.control!
          : s.activeSessionControl;
        return {
          sessions: filtered,
          activeCloudSessions: nextActiveCloudSessions,
          ...(nextActive
            ? {
                ...(activeSessionAdvanced ? {} : { activeSessionStatus: nextActive.status }),
                activeSessionControl: resolvedActiveControl,
                ...(resolvedActiveControl?.controllerClientId === s.clientId
                  ? { sessionControlTakenOverBy: null }
                  : {})
              }
            : activeDisappearedId && s.activeSessionId === activeDisappearedId
              ? {
                  ...EMPTY_ACTIVE_SESSION_STATE,
                  loadingSessionId: null,
                  sessionLoadError: null,
                  sessionError: null,
                  deepLinkError: null,
                  composerDraftEpoch: s.composerDraftEpoch + 1
                }
              : {})
        };
      });
      syncCurrentBucketMetaToCache(get());
      if (activeDisappearedId && get().activeSessionId === null) {
        const fallback = get().sessions.find((item) => !item.isArchived && !item.isEphemeral);
        if (fallback) {
          await get().selectSession(fallback.id, false);
        }
      }
    } catch {
      // 忽略后台列表同步异常
    }
  },

  refreshActiveCloudSessions: async () => {
    const { controlCenterClient } = get();
    if (
      !controlCenterClient.getAccessToken() ||
      typeof controlCenterClient.listActiveSessions !== "function"
    ) {
      return;
    }
    try {
      const activeCloudSessions = await controlCenterClient.listActiveSessions();
      set({ activeCloudSessions });
    } catch {
      // 忽略拉取异常，保留现有列表
    }
  },

  takeoverSessionControl: async (sessionId?: string) => {
    const { client, activeSessionId, clientId, deviceLabel, takingOverControl, showToast } = get();
    const targetSessionId = sessionId ?? activeSessionId;
    if (!targetSessionId || takingOverControl) return false;
    set({ takingOverControl: true });
    try {
      const res = await client.call("session.takeoverControl", {
        sessionId: targetSessionId,
        clientId,
        deviceLabel
      });
      set((s) => {
        const currentEpoch =
          s.activeSessionId === targetSessionId ? (s.activeSessionControl?.controlEpoch ?? 0) : 0;
        const resEpoch = res.control.controlEpoch ?? 0;
        const isStaleControl = s.activeSessionId === targetSessionId && resEpoch < currentEpoch;
        return {
          takingOverControl: false,
          ...(s.activeSessionId === targetSessionId && !isStaleControl
            ? {
                activeSessionControl: res.control,
                sessionControlTakenOverBy:
                  res.control.controllerClientId === s.clientId
                    ? null
                    : s.sessionControlTakenOverBy,
                activeSessionStatus: res.session.status
              }
            : {}),
          sessions: s.sessions.map((item) => {
            if (item.id !== targetSessionId) return item;
            const itemEpoch = item.control?.controlEpoch ?? 0;
            if (resEpoch < itemEpoch) return item;
            return { ...item, status: res.session.status, control: res.control };
          })
        };
      });
      showToast("已接管当前会话控制权");
      return true;
    } catch (err) {
      set({ takingOverControl: false });
      const msg = err instanceof Error ? err.message : String(err);
      showToast(`接管会话失败：${msg}`);
      return false;
    }
  },

  syncLocalDaemonRuntimeContext: async () => {
    if (storeRuntime.inFlightLocalRuntimeSync) {
      return storeRuntime.inFlightLocalRuntimeSync;
    }
    const run = (async () => {
      const state = get();
      const { platformBridge, controlCenterClient, executionMode } = state;
      if (executionMode !== "local-daemon" && !isUnifiedDesktopMode(state)) return;
      const daemonUrl = (platformBridge?.localDaemonUrl || platformBridge?.defaultServerUrl)?.replace(/\/+$/, "");
      if (!daemonUrl) return;
      if (!controlCenterClient.getAccessToken()) {
        if (
          !controlCenterClient.getRefreshToken() ||
          typeof controlCenterClient.tryRefresh !== "function"
        ) {
          return;
        }
        const refreshed = await controlCenterClient.tryRefresh().catch(() => false);
        if (!refreshed || !controlCenterClient.getAccessToken()) return;
      }
      try {
        const runtimeCtx = await controlCenterClient.getRuntimeContext("local-desktop");
        const postRuntimeContext = async (targetUrl: string) => {
          const localToken =
            platformBridge?.getLocalDaemonToken?.()?.trim() || platformBridge?.localDaemonToken?.trim();
          return fetch(`${targetUrl}/internal/runtime-context`, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              ...(localToken ? { "X-Harness-Internal-Token": localToken } : {})
            },
            body: JSON.stringify(runtimeCtx)
          });
        };
        let syncRes = await postRuntimeContext(daemonUrl);
        if (syncRes.status === 401 && platformBridge?.ensureLocalDaemon) {
          const daemonCheck = await platformBridge.ensureLocalDaemon().catch(() => null);
          if (daemonCheck?.ok) {
            const refreshedUrl =
              daemonCheck.url?.trim().replace(/\/+$/, "") ||
              (platformBridge.localDaemonUrl || platformBridge.defaultServerUrl)?.replace(/\/+$/, "") ||
              daemonUrl;
            if (refreshedUrl !== daemonUrl) {
              const currentLocalClient = get().localClient;
              if (currentLocalClient && currentLocalClient.getBaseUrl() !== refreshedUrl) {
                currentLocalClient.setBaseUrl(refreshedUrl);
              }
            }
            syncRes = await postRuntimeContext(refreshedUrl);
          }
        }
        if (!syncRes.ok) {
          return;
        }
        set({
          managedTokenExpiresAt:
            runtimeCtx.tokenExpiresAt ?? new Date(Date.now() + 900_000).toISOString()
        });
      } catch {
        // 本地守护进程未启动时静默降级，待连接时重试
      }
    })();
    storeRuntime.inFlightLocalRuntimeSync = run;
    try {
      await run;
    } finally {
      if (storeRuntime.inFlightLocalRuntimeSync === run) {
        storeRuntime.inFlightLocalRuntimeSync = null;
      }
    }
  },

  ensureFreshLocalDaemonRuntimeContextIfNeeded: async (targetModelId?: string) => {
    if (needsLocalDaemonRuntimeContextRefresh(get(), targetModelId)) {
      await get().syncLocalDaemonRuntimeContext();
    }
  },

  clearDeepLinkError: () => set({ deepLinkError: null }),

  /**
   * 主动查询当前云端工作区会话列表并刷新连接状态。
   * 在桌面统一模式下，无论当前活跃会话是否位于云端，都可独立刷新并重新合并进侧边栏。
   * @author ding.shichen
   */
  refreshCloudSessions: async () => {
    const state = get();
    const unified = isUnifiedDesktopMode(state);
    if (!unified && state.executionMode !== "cloud") return;
    const isOffline =
      state.cloudSyncStatus === "offline" ||
      (typeof navigator !== "undefined" && navigator.onLine === false);
    if (isOffline) {
      set({
        cloudSyncStatus: "offline",
        cloudSyncError: "当前网络已断开，无法查询云端会话。",
        ...(unified ? { cloudConnected: false, cloudConnectionError: "当前网络已断开，无法查询云端会话。" } : {})
      });
      return;
    }

    if (unified) {
      const ccUrl = state.controlCenterUrl.trim().replace(/\/+$/, "");
      if (!ccUrl) return;
      const cloudClient =
        state.cloudClient ?? createRpcClientForTarget(ccUrl, "cloud", null, get);
      if (!state.cloudClient) {
        set({ cloudClient });
      }
      const startEpoch = storeRuntime.serverEpoch;
      set({
        cloudSessionsLoading: true,
        cloudSyncStatus: "synced",
        cloudSyncError: null,
        cloudConnectionError: null
      });
      try {
        const [list, groupsRes, settingsRes, skillsRes, memoriesRes, presetsRes, routinesRes] =
          await Promise.all([
            cloudClient.call("session.list"),
            cloudClient.call("sessionGroup.list").catch(() => null),
            state.cloudSettings === null ? cloudClient.call("settings.get").catch(() => null) : Promise.resolve(null),
            state.cloudSettings === null ? cloudClient.call("skills.list").catch(() => null) : Promise.resolve(null),
            state.cloudSettings === null ? cloudClient.call("memories.list").catch(() => null) : Promise.resolve(null),
            state.cloudSettings === null ? cloudClient.call("preset.list").catch(() => null) : Promise.resolve(null),
            state.cloudSettings === null ? cloudClient.call("routine.list").catch(() => null) : Promise.resolve(null)
          ]);
        if (startEpoch !== storeRuntime.serverEpoch) return;
        const nowIso = new Date().toISOString();
        const filteredCloud = Array.isArray(list) ? list.filter((item) => !item.isEphemeral) : [];
        const prevConnected = get().cloudConnected;
        set((s) => {
          const offlineNow =
            s.cloudSyncStatus === "offline" ||
            (typeof navigator !== "undefined" && navigator.onLine === false);
          const nextById = { ...s.sessionSyncById };
          for (const item of filteredCloud) {
            const prev = nextById[item.id];
            nextById[item.id] = {
              ...prev,
              origin: prev?.origin ?? "cloud",
              syncStatus:
                s.sessionSyncConflict?.sessionId === item.id
                  ? "conflict"
                  : offlineNow
                    ? "offline"
                    : "synced",
              lastSyncedAt: nowIso,
              errorMessage: undefined
            };
          }
          const nextCloudGroups = Array.isArray(groupsRes) ? groupsRes : s.cloudSessionGroups;
          const { sessions: mergedSessions, sessionOriginById } = mergeUnifiedSessions(
            s.localSessions,
            filteredCloud
          );
          const { sessionGroups: mergedGroups, sessionGroupOriginById } = mergeUnifiedSessionGroups(
            s.localSessionGroups,
            nextCloudGroups
          );
          const assetsPatch = buildScopedAssetsPatch(s, "cloud", {
            ...(settingsRes ? { settings: settingsRes } : {}),
            ...(Array.isArray(skillsRes) ? { skills: skillsRes } : {}),
            ...(Array.isArray(memoriesRes) ? { memories: memoriesRes } : {}),
            ...(Array.isArray(presetsRes) ? { presets: presetsRes } : {}),
            ...(Array.isArray(routinesRes) ? { routines: routinesRes } : {})
          });
          return {
            ...assetsPatch,
            cloudConnected: true,
            cloudConnectionError: null,
            cloudSessionsLoading: false,
            ...(s.executionMode === "cloud" ? { connected: true, connectionError: null } : {}),
            cloudSessions: filteredCloud,
            cloudSessionGroups: nextCloudGroups,
            sessions: mergedSessions,
            sessionOriginById,
            sessionGroups: mergedGroups,
            sessionGroupOriginById,
            sessionsLoading: s.localSessionsLoading,
            isShowingCachedBucket: false,
            cloudSyncStatus: offlineNow ? "offline" : "synced",
            cloudSyncError: offlineNow ? s.cloudSyncError : null,
            lastCloudSyncedAt: nowIso,
            sessionSyncById: nextById
          };
        });
        const afterScope = getAuthScope(get());
        const cloudBucketKey = resolveSessionBucketKey("cloud", afterScope);
        if (cloudBucketKey) {
          upsertSessionBucketList(cloudBucketKey, {
            scope: "cloud",
            workspaceId: null,
            orgId: afterScope.orgId,
            userId: afterScope.userId,
            sessions: filteredCloud,
            sessionGroups: get().cloudSessionGroups,
            environment: null
          });
        }
        void get().refreshCloudBotsAndMembers();
        if (!prevConnected && get().cloudSyncStatus === "synced") {
          get().showToast("已重新连接云端工作区");
        }
      } catch (err) {
        if (startEpoch !== storeRuntime.serverEpoch) return;
        const msg = err instanceof Error ? err.message : String(err);
        const offlineNow =
          get().cloudSyncStatus === "offline" ||
          (typeof navigator !== "undefined" && navigator.onLine === false);
        set((s) => ({
          cloudConnected: false,
          cloudConnectionError: msg,
          cloudSessionsLoading: false,
          sessionsLoading: s.localSessionsLoading,
          ...(s.executionMode === "cloud" ? { connected: false, connectionError: msg } : {}),
          cloudSyncStatus: offlineNow ? "offline" : "error",
          cloudSyncError: msg,
          dismissedSyncBannerSessionId: null
        }));
      }
      return;
    }

    const { client, connected, controlCenterUrl } = state;
    if (!connected && controlCenterUrl) {
      storeRuntime.inFlightInit = null;
      await get().init(controlCenterUrl, {
        preserveCachedState: get().sessions.length > 0
      });
      return;
    }
    const startEpoch = storeRuntime.serverEpoch;
    set((s) => ({
      cloudSyncStatus: "synced",
      cloudSyncError: null,
      backgroundRefreshError: null,
      ...(s.sessions.length === 0 ? { sessionsLoading: true } : {})
    }));
    try {
      const list = await client.call("session.list");
      if (startEpoch !== storeRuntime.serverEpoch) return;
      const nowIso = new Date().toISOString();
      const filtered = list.filter((item) => !item.isEphemeral);
      set((s) => {
        const offlineNow =
          s.cloudSyncStatus === "offline" ||
          (typeof navigator !== "undefined" && navigator.onLine === false);
        const nextById = { ...s.sessionSyncById };
        for (const item of filtered) {
          const prev = nextById[item.id];
          nextById[item.id] = {
            ...prev,
            origin: prev?.origin ?? "cloud",
            syncStatus:
              s.sessionSyncConflict?.sessionId === item.id
                ? "conflict"
                : offlineNow
                  ? "offline"
                  : "synced",
            lastSyncedAt: nowIso,
            errorMessage: undefined
          };
        }
        return {
          connected: true,
          connectionError: null,
          backgroundRefreshError: null,
          sessions: filtered,
          sessionsLoading: false,
          isShowingCachedBucket: false,
          cloudSyncStatus: offlineNow ? "offline" : "synced",
          cloudSyncError: offlineNow ? s.cloudSyncError : null,
          lastCloudSyncedAt: nowIso,
          sessionSyncById: nextById
        };
      });
      syncCurrentBucketMetaToCache(get());
      if (get().executionMode === "cloud") {
        void get().refreshCloudBotsAndMembers();
      }
      if (!connected && get().cloudSyncStatus === "synced") {
        get().showToast("已重新连接云端工作区");
      }
    } catch (err) {
      if (startEpoch !== storeRuntime.serverEpoch) return;
      const msg = err instanceof Error ? err.message : String(err);
      const offlineNow =
        get().cloudSyncStatus === "offline" ||
        (typeof navigator !== "undefined" && navigator.onLine === false);
      set({
        sessionsLoading: false,
        cloudSyncStatus: offlineNow ? "offline" : "error",
        cloudSyncError: msg,
        dismissedSyncBannerSessionId: null
      });
    } finally {
      if (startEpoch === storeRuntime.serverEpoch && get().sessionsLoading) {
        set({ sessionsLoading: false });
      }
    }
  },

  /**
   * 重试查询当前云端会话或工作区会话列表；自动过滤 `__workspace__` 哨兵键避免误请求。
   * @author ding.shichen
   */
  retrySessionSync: async (sessionId?: string) => {
    const rawTargetId = sessionId ?? get().activeSessionId ?? undefined;
    const targetId =
      rawTargetId && rawTargetId !== "__workspace__" ? rawTargetId : undefined;
    set((s) => ({
      cloudSyncStatus: s.cloudSyncStatus === "offline" ? "synced" : s.cloudSyncStatus,
      dismissedSyncBannerSessionId: null,
      backgroundRefreshError: null,
      sessionSyncConflict:
        targetId && s.sessionSyncConflict?.sessionId === targetId
          ? null
          : s.sessionSyncConflict
    }));
    await get().refreshCloudSessions();
    if (targetId && get().cloudSyncStatus === "synced") {
      const isBackgroundSame =
        get().activeSessionId === targetId && get().messages.length > 0;
      await get().selectSession(
        targetId,
        false,
        undefined,
        isBackgroundSame ? { backgroundRevalidate: true } : undefined
      );
    }
  },

  clearBackgroundRefreshError: () => set({ backgroundRefreshError: null }),

  /**
   * 缓存展示态后台刷新失败后的显式重试入口（兼顾云端与本机守护进程）。
   * @author ding.shichen
   */
  retryBackgroundRefresh: async () => {
    const { executionMode, connected, client, activeSessionId, controlCenterUrl } = get();
    set({ backgroundRefreshError: null });
    if (executionMode === "cloud") {
      await get().retrySessionSync(activeSessionId ?? undefined);
      return;
    }
    if (!connected) {
      const targetUrl =
        (typeof client?.getBaseUrl === "function" ? client.getBaseUrl() : "") ||
        controlCenterUrl;
      storeRuntime.inFlightInit = null;
      await get().init(targetUrl, {
        preserveCachedState: get().sessions.length > 0
      });
      return;
    }
    await get().refreshSessions();
    if (activeSessionId) {
      await get().selectSession(activeSessionId, false, undefined, {
        backgroundRevalidate: true
      });
    }
  },

  setSessionSyncState: (sessionId, patch) =>
    set((s) => ({
      sessionSyncById: {
        ...s.sessionSyncById,
        [sessionId]: {
          ...s.sessionSyncById[sessionId],
          ...patch
        }
      },
      ...(patch.syncStatus === "error" || patch.syncStatus === "offline"
        ? {
            dismissedSyncBannerSessionId: null,
            ...(patch.errorMessage ? { cloudSyncError: patch.errorMessage } : {})
          }
        : {})
    })),

  setSessionSyncConflict: (conflict) =>
    set((s) => ({
      sessionSyncConflict: conflict,
      dismissedSyncBannerSessionId: conflict ? null : s.dismissedSyncBannerSessionId,
      ...(conflict
        ? {
            sessionSyncById: {
              ...s.sessionSyncById,
              [conflict.sessionId]: {
                ...s.sessionSyncById[conflict.sessionId],
                origin: "other_device",
                syncStatus: "conflict",
                deviceLabel: conflict.deviceLabel,
                errorMessage: conflict.message
              }
            }
          }
        : {})
    })),

  resolveSessionSyncConflict: async (action, sessionId) => {
    const state = get();
    const rawTargetId =
      sessionId ??
      state.sessionSyncConflict?.sessionId ??
      state.activeSessionId ??
      "__workspace__";
    if (action === "retry") {
      await get().retrySessionSync(
        rawTargetId !== "__workspace__" ? rawTargetId : undefined
      );
      return;
    }
    const targetId = rawTargetId;
    if (action === "defer") {
      set({ dismissedSyncBannerSessionId: targetId });
      get().showToast("已收起提示，稍后可随时重试连接");
    }
  },

  setCloudSyncOffline: (offline) =>
    set((s) => ({
      cloudSyncStatus: offline ? "offline" : s.cloudSyncError ? "error" : "synced",
      ...(offline
        ? {
            dismissedSyncBannerSessionId: null,
            cloudSyncError:
              s.cloudSyncError || "当前网络已离线，仅可查看已加载内容。"
          }
        : { cloudSyncError: null })
    })),

  /**
   * 桌面统一模式下重试连接本机守护进程并刷新本机会话、分组与工作区配置。
   * @author ding.shichen
   */
  retryLocalDaemonConnection: async () => {
    const state = get();
    const { platformBridge } = state;
    const localUrl = (
      platformBridge?.localDaemonUrl ||
      platformBridge?.defaultServerUrl ||
      "http://127.0.0.1:14310"
    )
      .trim()
      .replace(/\/+$/, "");
    if (!localUrl) return;
    const localClient =
      state.localClient ?? createRpcClientForTarget(localUrl, "local-daemon", null, get);
    const startEpoch = storeRuntime.serverEpoch;
    set((s) => ({
      localClient,
      localSessionsLoading: true,
      localConnectionError: null,
      ...(s.executionMode === "local-daemon" ? { client: localClient, connectionError: null } : {})
    }));
    try {
      if (platformBridge?.ensureLocalDaemon) {
        const daemonCheck = await platformBridge.ensureLocalDaemon().catch((err) => ({
          ok: false,
          url: undefined as string | undefined,
          error: err instanceof Error ? err.message : String(err)
        }));
        if (startEpoch !== storeRuntime.serverEpoch) return;
        if (!daemonCheck.ok) {
          throw new Error(
            daemonCheck.error?.trim() || "无法启动本地守护进程，请重试或检查设置"
          );
        }
        const resolvedUrl = daemonCheck.url?.trim().replace(/\/+$/, "");
        if (resolvedUrl && resolvedUrl !== localClient.getBaseUrl()) {
          localClient.setBaseUrl(resolvedUrl);
        }
      }
      await get().syncLocalDaemonRuntimeContext();
      if (startEpoch !== storeRuntime.serverEpoch) return;

      const [sessions, sessionGroupsRaw, settings, skills, memories, presets, routines, tree, env, localProjects] =
        await Promise.all([
          localClient.call("session.list"),
          localClient.call("sessionGroup.list").catch(() => [] as SessionGroup[]),
          localClient.call("settings.get"),
          localClient.call("skills.list"),
          localClient.call("memories.list"),
          localClient.call("preset.list"),
          localClient.call("routine.list"),
          localClient.call("workspace.tree", { maxDepth: 3 }),
          localClient.call("workspace.env"),
          loadLocalProjectsWithLegacyImport(localClient, get().recentWorkspaceRoots)
        ]);
      if (startEpoch !== storeRuntime.serverEpoch) return;

      const filteredLocal = Array.isArray(sessions) ? sessions.filter((item) => !item.isEphemeral) : [];
      const localGroups = Array.isArray(sessionGroupsRaw) ? sessionGroupsRaw : [];
      set((s) => {
        const { sessions: mergedSessions, sessionOriginById } = mergeUnifiedSessions(
          filteredLocal,
          s.cloudSessions
        );
        const { sessionGroups: mergedGroups, sessionGroupOriginById } = mergeUnifiedSessionGroups(
          localGroups,
          s.cloudSessionGroups
        );
        const sessionRecentRoots = filteredLocal
          .map((item) => item.worktree?.repoRoot ?? item.workspaceRoot)
          .filter((r): r is string => Boolean(r && r.trim()));
        const envRoot = env?.gitRepoRoot || env?.activeRoot;
        const nextRecentRoots = mergeRecentWorkspaceRoots(sessionRecentRoots, [
          ...(envRoot ? [envRoot] : []),
          ...s.recentWorkspaceRoots
        ]);
        const assetsPatch = buildScopedAssetsPatch(s, "local-daemon", {
          settings,
          skills,
          memories,
          presets,
          routines,
          environment: env,
          workspaceTree: tree
        });
        return {
          ...assetsPatch,
          localConnected: true,
          localConnectionError: null,
          localSessionsLoading: false,
          ...(s.executionMode === "local-daemon" ? { connected: true, connectionError: null } : {}),
          localSessions: filteredLocal,
          localSessionGroups: localGroups,
          sessions: mergedSessions,
          sessionOriginById,
          sessionGroups: mergedGroups,
          sessionGroupOriginById,
          sessionsLoading: s.cloudSessionsLoading,
          ...(localProjects ? { projects: localProjects } : {}),
          recentWorkspaceRoots: nextRecentRoots
        };
      });
      const scope = getAuthScope(get());
      upsertSessionBucketList("local-daemon", {
        scope: "local-daemon",
        workspaceId: null,
        orgId: scope.orgId,
        userId: scope.userId,
        sessions: filteredLocal,
        sessionGroups: localGroups,
        environment: env
      });
      get().showToast("已重新连接本地守护进程");
    } catch (err) {
      if (startEpoch !== storeRuntime.serverEpoch) return;
      const msg = formatConnectionErrorMessage(err, {
        isLocalDaemon: true,
        serverUrl: localUrl
      });
      set((s) => ({
        localConnected: false,
        localConnectionError: msg,
        localSessionsLoading: false,
        sessionsLoading: s.cloudSessionsLoading,
        ...(s.executionMode === "local-daemon" ? { connected: false, connectionError: msg } : {})
      }));
    }
  },

  /**
   * 桌面端统一初始化：并行建立本机守护进程与云端中控两套 RPC 客户端并同时拉取数据，
   * 合并本机与云端会话（按时间统一排序）与分组，单端异常时静默降级不阻塞另一端。
   * @author ding.shichen
   */
  bootstrapUnifiedDesktop: async (options?: {
    preferredCloudSessionId?: string;
    isDeepLink?: boolean;
  }) => {
    const state = get();
    const { platformBridge, controlCenterUrl } = state;
    const localUrl = (
      platformBridge?.localDaemonUrl ||
      platformBridge?.defaultServerUrl ||
      "http://127.0.0.1:14310"
    )
      .trim()
      .replace(/\/+$/, "");
    const ccUrl = controlCenterUrl.trim().replace(/\/+$/, "");

    storeRuntime.clearActiveSubscription();
    storeRuntime.serverEpoch += 1;
    const currentEpoch = storeRuntime.serverEpoch;
    const currentInitSeq = ++storeRuntime.initSeq;
    const startActionSeq = storeRuntime.sessionActionSeq;
    const startSelectSeq = storeRuntime.selectSessionSeq;
    const startMountSeq = storeRuntime.workspaceMountSeq;

    const initialMode: "local-daemon" | "cloud" = options?.preferredCloudSessionId
      ? "cloud"
      : "local-daemon";
    const localClient = createRpcClientForTarget(localUrl, "local-daemon", null, get);
    const cloudClient = createRpcClientForTarget(ccUrl, "cloud", null, get);
    const initialClient = initialMode === "cloud" ? cloudClient : localClient;

    const scope = getAuthScope(state);
    const accountScopeKey = resolveAccountPrefKey(scope);
    const cachedLocal = getValidSessionBucketCache("local-daemon", scope);
    const cloudBucketKey = resolveSessionBucketKey("cloud", scope);
    const cachedCloud = getValidSessionBucketCache(cloudBucketKey, scope);
    const initialLocalSessions = cachedLocal?.sessions.filter((item) => !item.isEphemeral) ?? [];
    const initialCloudSessions = cachedCloud?.sessions.filter((item) => !item.isEphemeral) ?? [];
    const initialLocalGroups = cachedLocal?.sessionGroups ?? [];
    const initialCloudGroups = cachedCloud?.sessionGroups ?? [];
    const initialMergedSessions = mergeUnifiedSessions(initialLocalSessions, initialCloudSessions);
    const initialMergedGroups = mergeUnifiedSessionGroups(initialLocalGroups, initialCloudGroups);
    const hasInitialCache = initialMergedSessions.sessions.length > 0;

    set({
      executionMode: initialMode,
      configTargetMode: "local-daemon",
      client: initialClient,
      localClient,
      cloudClient,
      connected: false,
      connectionError: null,
      localConnected: false,
      localConnectionError: null,
      localSessionsLoading: true,
      cloudConnected: false,
      cloudConnectionError: null,
      cloudSessionsLoading: true,
      sessionsLoading: !hasInitialCache,
      isShowingCachedBucket: hasInitialCache,
      localSessions: initialLocalSessions,
      cloudSessions: initialCloudSessions,
      sessions: initialMergedSessions.sessions,
      sessionOriginById: initialMergedSessions.sessionOriginById,
      localSessionGroups: initialLocalGroups,
      cloudSessionGroups: initialCloudGroups,
      sessionGroups: initialMergedGroups.sessionGroups,
      sessionGroupOriginById: initialMergedGroups.sessionGroupOriginById,
      ...(cachedLocal?.environment
        ? {
            localEnvironment: cachedLocal.environment,
            ...(initialMode === "local-daemon" ? { environment: cachedLocal.environment } : {})
          }
        : {}),
      cloudSyncStatus: "synced",
      cloudSyncError: null,
      backgroundRefreshError: null
    });

    const loadLocal = async (): Promise<boolean> => {
      try {
        if (platformBridge?.ensureLocalDaemon) {
          const daemonCheck = await platformBridge.ensureLocalDaemon().catch((err) => ({
            ok: false,
            url: undefined as string | undefined,
            error: err instanceof Error ? err.message : String(err)
          }));
          if (currentEpoch !== storeRuntime.serverEpoch || currentInitSeq !== storeRuntime.initSeq) {
            return false;
          }
          if (!daemonCheck.ok) {
            throw new Error(
              daemonCheck.error?.trim() || "无法启动本地守护进程，请重试或检查设置"
            );
          }
          const resolvedUrl = daemonCheck.url?.trim().replace(/\/+$/, "");
          if (resolvedUrl && resolvedUrl !== localClient.getBaseUrl()) {
            localClient.setBaseUrl(resolvedUrl);
          }
        }
        await get().syncLocalDaemonRuntimeContext();
        if (currentEpoch !== storeRuntime.serverEpoch || currentInitSeq !== storeRuntime.initSeq) {
          return false;
        }
        const [sessions, sessionGroupsRaw, settings, skills, memories, presets, routines, tree, env, localProjects] =
          await Promise.all([
            localClient.call("session.list"),
            localClient.call("sessionGroup.list").catch(() => [] as SessionGroup[]),
            localClient.call("settings.get"),
            localClient.call("skills.list"),
            localClient.call("memories.list"),
            localClient.call("preset.list"),
            localClient.call("routine.list"),
            localClient.call("workspace.tree", { maxDepth: 3 }),
            localClient.call("workspace.env"),
            loadLocalProjectsWithLegacyImport(localClient, get().recentWorkspaceRoots)
          ]);
        if (currentEpoch !== storeRuntime.serverEpoch || currentInitSeq !== storeRuntime.initSeq) {
          return false;
        }
        const filteredLocal = Array.isArray(sessions) ? sessions.filter((item) => !item.isEphemeral) : [];
        const localGroups = Array.isArray(sessionGroupsRaw) ? sessionGroupsRaw : [];
        const syncedAtIso = new Date().toISOString();

        set((s) => {
          const { sessions: mergedSessions, sessionOriginById } = mergeUnifiedSessions(
            filteredLocal,
            s.cloudSessions
          );
          const { sessionGroups: mergedGroups, sessionGroupOriginById } = mergeUnifiedSessionGroups(
            localGroups,
            s.cloudSessionGroups
          );
          const nextSyncById = { ...s.sessionSyncById };
          for (const item of filteredLocal) {
            nextSyncById[item.id] = {
              ...nextSyncById[item.id],
              origin: "local",
              syncStatus: "synced",
              lastSyncedAt: syncedAtIso,
              errorMessage: undefined
            };
          }
          const sessionRecentRoots = filteredLocal
            .map((item) => item.worktree?.repoRoot ?? item.workspaceRoot)
            .filter((r): r is string => Boolean(r && r.trim()));
          const envRoot = env?.gitRepoRoot || env?.activeRoot;
          const nextRecentRoots = mergeRecentWorkspaceRoots(sessionRecentRoots, [
            ...(envRoot ? [envRoot] : []),
            ...s.recentWorkspaceRoots
          ]);
          const mountChangedDuringInit = storeRuntime.workspaceMountSeq !== startMountSeq;
          const effectiveEnv =
            mountChangedDuringInit && s.localEnvironment ? s.localEnvironment : env;
          const effectiveTree =
            mountChangedDuringInit && s.localWorkspaceTree.length > 0 ? s.localWorkspaceTree : tree;
          const assetsPatch = buildScopedAssetsPatch(s, "local-daemon", {
            settings,
            skills,
            memories,
            presets,
            routines,
            environment: effectiveEnv,
            workspaceTree: effectiveTree
          });
          return {
            ...assetsPatch,
            localConnected: true,
            localConnectionError: null,
            localSessionsLoading: false,
            ...(s.executionMode === "local-daemon"
              ? { connected: true, connectionError: null }
              : {}),
            localSessions: filteredLocal,
            localSessionGroups: localGroups,
            sessions: mergedSessions,
            sessionOriginById,
            sessionGroups: mergedGroups,
            sessionGroupOriginById,
            sessionsLoading: s.cloudSessionsLoading && mergedSessions.length === 0,
            isShowingCachedBucket: false,
            ...(localProjects ? { projects: localProjects } : {}),
            recentWorkspaceRoots: nextRecentRoots,
            sessionSyncById: nextSyncById,
            ...(s.executionMode === "local-daemon" && s.activeSessionId === null
              ? {
                  pendingSessionUseWorktree: isEnvironmentGitRepo(effectiveEnv)
                    ? Boolean(settings?.worktreePreferences?.defaultUseWorktree)
                    : false
                }
              : {})
          };
        });
        const afterScope = getAuthScope(get());
        upsertSessionBucketList("local-daemon", {
          scope: "local-daemon",
          workspaceId: null,
          orgId: afterScope.orgId,
          userId: afterScope.userId,
          sessions: filteredLocal,
          sessionGroups: localGroups,
          environment: env
        });
        return true;
      } catch (err) {
        if (currentEpoch !== storeRuntime.serverEpoch || currentInitSeq !== storeRuntime.initSeq) {
          return false;
        }
        const msg = formatConnectionErrorMessage(err, {
          isLocalDaemon: true,
          serverUrl: localUrl
        });
        set((s) => ({
          localConnected: false,
          localConnectionError: msg,
          localSessionsLoading: false,
          sessionsLoading: s.cloudSessionsLoading && s.sessions.length === 0,
          isShowingCachedBucket: false,
          ...(s.executionMode === "local-daemon" ? { connected: false, connectionError: msg } : {})
        }));
        return false;
      }
    };

    const loadCloud = async (): Promise<boolean> => {
      const offlineNow =
        get().cloudSyncStatus === "offline" ||
        (typeof navigator !== "undefined" && navigator.onLine === false);
      if (offlineNow) {
        const msg = "当前网络已断开，无法查询云端会话。";
        set((s) => ({
          cloudConnected: false,
          cloudConnectionError: msg,
          cloudSessionsLoading: false,
          cloudSyncStatus: "offline",
          cloudSyncError: msg,
          sessionsLoading: s.localSessionsLoading && s.sessions.length === 0,
          ...(s.executionMode === "cloud" ? { connected: false, connectionError: msg } : {})
        }));
        return false;
      }
      try {
        const [sessions, sessionGroupsRaw, settings, skills, memories, presets, routines] =
          await Promise.all([
            cloudClient.call("session.list"),
            cloudClient.call("sessionGroup.list").catch(() => [] as SessionGroup[]),
            cloudClient.call("settings.get").catch(() => null as HarnessSettings | null),
            cloudClient.call("skills.list").catch(() => [] as SkillSummary[]),
            cloudClient.call("memories.list").catch(() => [] as MemoryFileSummary[]),
            cloudClient.call("preset.list").catch(() => [] as EnvironmentPreset[]),
            cloudClient.call("routine.list").catch(() => [] as RoutineDefinition[])
          ]);
        if (currentEpoch !== storeRuntime.serverEpoch || currentInitSeq !== storeRuntime.initSeq) {
          return false;
        }
        const filteredCloud = Array.isArray(sessions) ? sessions.filter((item) => !item.isEphemeral) : [];
        const cloudGroups = Array.isArray(sessionGroupsRaw) ? sessionGroupsRaw : [];
        const syncedAtIso = new Date().toISOString();

        set((s) => {
          const { sessions: mergedSessions, sessionOriginById } = mergeUnifiedSessions(
            s.localSessions,
            filteredCloud
          );
          const { sessionGroups: mergedGroups, sessionGroupOriginById } = mergeUnifiedSessionGroups(
            s.localSessionGroups,
            cloudGroups
          );
          const nextSyncById = { ...s.sessionSyncById };
          for (const item of filteredCloud) {
            const prevMeta = nextSyncById[item.id];
            const isConflicted = s.sessionSyncConflict?.sessionId === item.id;
            nextSyncById[item.id] = {
              ...prevMeta,
              origin: prevMeta?.origin ?? "cloud",
              syncStatus: isConflicted ? "conflict" : "synced",
              lastSyncedAt: syncedAtIso,
              errorMessage: isConflicted ? prevMeta?.errorMessage : undefined
            };
          }
          const assetsPatch = buildScopedAssetsPatch(s, "cloud", {
            ...(settings ? { settings } : {}),
            skills: Array.isArray(skills) ? skills : [],
            memories: Array.isArray(memories) ? memories : [],
            presets: Array.isArray(presets) ? presets : [],
            routines: Array.isArray(routines) ? routines : []
          });
          return {
            ...assetsPatch,
            cloudConnected: true,
            cloudConnectionError: null,
            cloudSessionsLoading: false,
            ...(s.executionMode === "cloud" ? { connected: true, connectionError: null } : {}),
            cloudSessions: filteredCloud,
            cloudSessionGroups: cloudGroups,
            sessions: mergedSessions,
            sessionOriginById,
            sessionGroups: mergedGroups,
            sessionGroupOriginById,
            sessionsLoading: s.localSessionsLoading && mergedSessions.length === 0,
            isShowingCachedBucket: false,
            cloudSyncStatus: "synced",
            cloudSyncError: null,
            lastCloudSyncedAt: syncedAtIso,
            sessionSyncById: nextSyncById
          };
        });
        const afterScope = getAuthScope(get());
        const afterCloudKey = resolveSessionBucketKey("cloud", afterScope);
        if (afterCloudKey) {
          upsertSessionBucketList(afterCloudKey, {
            scope: "cloud",
            workspaceId: null,
            orgId: afterScope.orgId,
            userId: afterScope.userId,
            sessions: filteredCloud,
            sessionGroups: cloudGroups,
            environment: null
          });
        }
        void get().refreshCloudBotsAndMembers();
        return true;
      } catch (err) {
        if (currentEpoch !== storeRuntime.serverEpoch || currentInitSeq !== storeRuntime.initSeq) {
          return false;
        }
        const msg = formatConnectionErrorMessage(err, {
          isLocalDaemon: false,
          serverUrl: ccUrl
        });
        const isOfflineErr =
          get().cloudSyncStatus === "offline" ||
          (typeof navigator !== "undefined" && navigator.onLine === false);
        set((s) => ({
          cloudConnected: false,
          cloudConnectionError: msg,
          cloudSessionsLoading: false,
          sessionsLoading: s.localSessionsLoading && s.sessions.length === 0,
          isShowingCachedBucket: false,
          ...(s.executionMode === "cloud" ? { connected: false, connectionError: msg } : {}),
          cloudSyncStatus: isOfflineErr ? "offline" : "error",
          cloudSyncError: msg,
          dismissedSyncBannerSessionId: null
        }));
        return false;
      }
    };

    await Promise.allSettled([loadLocal(), loadCloud()]);
    if (currentEpoch !== storeRuntime.serverEpoch || currentInitSeq !== storeRuntime.initSeq) {
      return;
    }

    set({ sessionsLoading: false, isShowingCachedBucket: false });

    const hasConcurrentActivity =
      storeRuntime.sessionActionSeq !== startActionSeq ||
      storeRuntime.selectSessionSeq !== startSelectSeq;
    if (hasConcurrentActivity) {
      if (get().activeSessionId === null && !get().contextSnapshot) {
        await refreshBaselineContext(get, set);
      }
      return;
    }

    const afterState = get();
    if (options?.preferredCloudSessionId) {
      const targetId = options.preferredCloudSessionId;
      await get().selectSession(targetId, true, undefined, { origin: "cloud" });
      if (get().activeSessionId !== targetId && options.isDeepLink) {
        const hadErr = get().sessionLoadError?.sessionId === targetId;
        if (hadErr) {
          const msg = "无法打开指定云端会话：会话不存在或当前账号无权访问。";
          set({ deepLinkError: msg });
        }
        const fallback = get().sessions.find((item) => !item.isArchived);
        if (fallback) {
          await get().selectSession(fallback.id, true);
        }
      }
      return;
    }

    if (afterState.sessions.length > 0) {
      const storedLocalId = readScopedActiveSessionId("local-daemon", null);
      const target =
        (storedLocalId ? afterState.sessions.find((item) => item.id === storedLocalId) : undefined) ??
        afterState.sessions.find((item) => !item.isArchived) ??
        afterState.sessions[0]!;
      await get().selectSession(target.id, true);
    } else if (afterState.localConnected || afterState.cloudConnected) {
      await refreshBaselineContext(get, set);
    }
  },

  /**
   * 在桌面端统一模式下，于空白新对话（未发送首条消息）中通过底部工作目录按钮切换「本机 / 云端」环境。
   * 已有消息的历史会话禁止跨端切换。
   * @author ding.shichen
   */
  switchDraftExecutionMode: async (
    targetMode: "cloud" | "local-daemon",
    options?: { folderPath?: string; silent?: boolean }
  ) => {
    const state = get();
    if (!isUnifiedDesktopMode(state)) return;
    if (state.activeSessionId !== null) {
      state.showToast("已有消息的会话不可切换环境，请新建对话");
      return;
    }
    const { controlCenterUrl, platformBridge, effectiveCatalog } = state;

    if (targetMode === "cloud") {
      const ccUrl = controlCenterUrl.trim().replace(/\/+$/, "");
      const cloudClient =
        state.cloudClient ?? createRpcClientForTarget(ccUrl, "cloud", null, get);
      let nextCloudSettings = state.cloudSettings;
      let nextCloudSkills = state.cloudSkills;
      let nextCloudMemories = state.cloudMemories;
      let nextCloudPresets = state.cloudPresets;
      let nextCloudRoutines = state.cloudRoutines;
      if (!nextCloudSettings && state.cloudConnected) {
        const [sRes, skRes, memRes, prRes, rtRes] = await Promise.all([
          cloudClient.call("settings.get").catch(() => null),
          cloudClient.call("skills.list").catch(() => null),
          cloudClient.call("memories.list").catch(() => null),
          cloudClient.call("preset.list").catch(() => null),
          cloudClient.call("routine.list").catch(() => null)
        ]);
        if (sRes) nextCloudSettings = sRes;
        if (Array.isArray(skRes)) nextCloudSkills = skRes;
        if (Array.isArray(memRes)) nextCloudMemories = memRes;
        if (Array.isArray(prRes)) nextCloudPresets = prRes;
        if (Array.isArray(rtRes)) nextCloudRoutines = rtRes;
      }

      const currentActiveModelId = state.settings?.activeModelId;
      const fallbackModel = resolveCloudFallbackModel(
        nextCloudSettings,
        currentActiveModelId,
        effectiveCatalog
      );
      if (fallbackModel?.switched && nextCloudSettings) {
        nextCloudSettings = {
          ...nextCloudSettings,
          activeModelId: fallbackModel.modelId
        };
      }

      set((s) => ({
        executionMode: "cloud",
        client: cloudClient,
        cloudClient,
        connected: s.cloudConnected,
        connectionError: s.cloudConnectionError,
        mcpCapabilitiesByServer: {},
        mcpCapabilitiesLoadingByServer: {},
        settings: nextCloudSettings ?? s.settings,
        cloudSettings: nextCloudSettings,
        skills: nextCloudSkills,
        cloudSkills: nextCloudSkills,
        memories: nextCloudMemories,
        cloudMemories: nextCloudMemories,
        presets: nextCloudPresets,
        cloudPresets: nextCloudPresets,
        routines: nextCloudRoutines,
        cloudRoutines: nextCloudRoutines,
        environment: {
          hostLabel: "云端沙箱",
          mode: "sandbox",
          platform: s.environment?.platform ?? "linux",
          workspaceRoots: [],
          activeRoot: "",
          vncAvailable: false
        },
        workspaceTree: [],
        pendingSessionWorkspaceRoot: null,
        pendingSessionUseWorktree: false,
        pendingSessionIsEphemeral: false,
        pendingSessionGroupId:
          s.pendingSessionGroupId && s.sessionGroupOriginById[s.pendingSessionGroupId] === "cloud"
            ? s.pendingSessionGroupId
            : null,
        activePresetId: null
      }));

      if (fallbackModel?.switched) {
        if (!options?.silent) {
          get().showToast(`已切换至云端，模型已自动切换为 ${fallbackModel.modelLabel}`);
        }
        void cloudClient
          .call("settings.update", { activeModelId: fallbackModel.modelId })
          .catch(() => {});
      } else if (!options?.silent) {
        get().showToast("已切换至云端环境");
      }
      await refreshBaselineContext(get, set);
      return;
    }

    // 切换回本机环境
    const localUrl = (
      platformBridge?.localDaemonUrl ||
      platformBridge?.defaultServerUrl ||
      "http://127.0.0.1:14310"
    )
      .trim()
      .replace(/\/+$/, "");
    const localClient =
      state.localClient ?? createRpcClientForTarget(localUrl, "local-daemon", null, get);
    const localEnv = state.localEnvironment;
    set((s) => ({
      executionMode: "local-daemon",
      client: localClient,
      localClient,
      connected: s.localConnected,
      connectionError: s.localConnectionError,
      mcpCapabilitiesByServer: {},
      mcpCapabilitiesLoadingByServer: {},
      settings: s.localSettings ?? s.settings,
      skills: s.localSkills,
      memories: s.localMemories,
      presets: s.localPresets,
      routines: s.localRoutines,
      environment: localEnv ?? s.environment,
      workspaceTree: s.localWorkspaceTree,
      pendingSessionWorkspaceRoot: options?.folderPath ?? localEnv?.activeRoot ?? null,
      pendingSessionUseWorktree: isEnvironmentGitRepo(localEnv)
        ? Boolean(s.localSettings?.worktreePreferences?.defaultUseWorktree)
        : false,
      pendingSessionGroupId:
        s.pendingSessionGroupId && s.sessionGroupOriginById[s.pendingSessionGroupId] === "local"
          ? s.pendingSessionGroupId
          : null
    }));

    if (options?.folderPath) {
      await get().mountFolder(options.folderPath);
    } else {
      await refreshBaselineContext(get, set);
    }
  },

  /**
   * 桌面统一模式下切换弹窗内配置管理的目标环境（本机 / 云端），按需懒拉取目标端配置与资产。
   * @author ding.shichen
   */
  setConfigTargetMode: async (targetMode: "cloud" | "local-daemon") => {
    set({ configTargetMode: targetMode });
    const state = get();
    if (!isUnifiedDesktopMode(state)) return;

    if (targetMode === "cloud") {
      const cloudClient = state.cloudClient;
      if (!cloudClient) return;
      const needsFetch = state.cloudSettings === null;
      if (!needsFetch) return;
      const [settingsRes, skillsRes, memoriesRes, routinesRes] = await Promise.all([
        cloudClient.call("settings.get").catch(() => null),
        cloudClient.call("skills.list").catch(() => null),
        cloudClient.call("memories.list").catch(() => null),
        cloudClient.call("routine.list").catch(() => null)
      ]);
      set((s) =>
        buildScopedAssetsPatch(s, "cloud", {
          ...(settingsRes ? { settings: settingsRes } : {}),
          ...(Array.isArray(skillsRes) ? { skills: skillsRes } : {}),
          ...(Array.isArray(memoriesRes) ? { memories: memoriesRes } : {}),
          ...(Array.isArray(routinesRes) ? { routines: routinesRes } : {})
        })
      );
      return;
    }

    const localClient = state.localClient;
    if (!localClient || state.localSettings !== null) return;
    const [settingsRes, skillsRes, memoriesRes, routinesRes] = await Promise.all([
      localClient.call("settings.get").catch(() => null),
      localClient.call("skills.list").catch(() => null),
      localClient.call("memories.list").catch(() => null),
      localClient.call("routine.list").catch(() => null)
    ]);
    set((s) =>
      buildScopedAssetsPatch(s, "local-daemon", {
        ...(settingsRes ? { settings: settingsRes } : {}),
        ...(Array.isArray(skillsRes) ? { skills: skillsRes } : {}),
        ...(Array.isArray(memoriesRes) ? { memories: memoriesRes } : {}),
        ...(Array.isArray(routinesRes) ? { routines: routinesRes } : {})
      })
    );
  },

  /**
   * 在桌面端（或支持云端入口的桥接环境）于「本机守护进程」与「云端沙箱」间安全切换。
   * 切换时先快照当前分桶至内存缓存，递增 epoch、断开旧订阅并隔离两套身份；
   * 若目标分桶命中有效缓存，立即恢复列表与上次打开的对话并在后台静默校验更新，未命中则走骨架加载态。
   * @author ding.shichen
   */
  switchExecutionMode: async (
    mode: "cloud" | "local-daemon",
    options?: { workspaceId?: string; sessionId?: string }
  ) => {
    const {
      platformBridge,
      controlCenterClient,
      controlCenterUrl,
      executionMode,
      switchingExecutionMode
    } = get();

    if (mode === "cloud" && platformBridge?.isDesktop && !canSwitchCloudExecutionMode(platformBridge)) {
      throw new Error("当前运行环境不支持云端会话切换。");
    }
    if (mode === "local-daemon" && !platformBridge?.isDesktop) {
      throw new Error("仅桌面端支持切换到本机守护进程模式。");
    }
    if (mode === "cloud" && !controlCenterClient.getAccessToken()) {
      throw new Error("请先登录中控账号后再查看云端会话。");
    }

    // 桌面统一模式下保持双端列表完整并存，直接平滑切换活跃会话或目标端
    if (isUnifiedDesktopMode(get())) {
      if (get().executionMode !== mode) {
        set({
          mcpCapabilitiesByServer: {},
          mcpCapabilitiesLoadingByServer: {}
        });
      }
      if (mode === "local-daemon" && !get().localConnected) {
        await get().retryLocalDaemonConnection();
      }
      if (options?.sessionId) {
        await get().selectSession(options.sessionId, true, undefined, {
          origin: mode === "cloud" ? "cloud" : "local"
        });
        return;
      }
      if (get().activeSessionId === null) {
        await get().switchDraftExecutionMode(mode, { silent: true });
        return;
      }
      const targetOrigin: SessionOrigin = mode === "cloud" ? "cloud" : "local";
      const targetSessions = mode === "cloud" ? get().cloudSessions : get().localSessions;
      const candidate =
        targetSessions.find((item) => !item.isArchived && !item.isEphemeral) ?? targetSessions[0];
      if (candidate) {
        await get().selectSession(candidate.id, true, undefined, { origin: targetOrigin });
      } else {
        await get().createNewSession({ targetMode: mode });
      }
      return;
    }

    if (
      executionMode === mode &&
      !switchingExecutionMode &&
      (!options?.sessionId || get().activeSessionId === options.sessionId)
    ) {
      return;
    }

    snapshotCurrentBucketToCache(get());
    disposeActiveEphemeralSession(get, set);
    storeRuntime.serverEpoch += 1;
    const currentSwitchSeq = ++storeRuntime.switchExecutionModeSeq;
    storeRuntime.selectSessionSeq += 1;
    storeRuntime.sessionActionSeq += 1;
    storeRuntime.cloudBotRefreshSeq += 1;
    storeRuntime.deletingBotIds.clear();
    storeRuntime.deletedBotIds.clear();
    storeRuntime.sideChatReqSeq += 1;
    storeRuntime.activeInitTracking = null;
    storeRuntime.inFlightInit = null;
    storeRuntime.clearActiveSubscription();

    const scope = getAuthScope(get());
    const accountScopeKey = resolveAccountPrefKey(scope);
    const localUrl =
      platformBridge?.localDaemonUrl ||
      platformBridge?.defaultServerUrl ||
      "http://127.0.0.1:14310";
    const initialBucketKey = resolveSessionBucketKey(mode, mode === "cloud" ? scope : null);
    const cachedBucket = getValidSessionBucketCache(initialBucketKey, scope);
    const initialHydration = buildHydrationPatchFromBucket(
      cachedBucket,
      mode,
      mode === "cloud" ? accountScopeKey : null,
      options?.sessionId,
      {
        bucketKey: initialBucketKey,
        authScope: scope
      }
    );
    const targetRpcUrl = (mode === "cloud" ? controlCenterUrl : localUrl).trim().replace(/\/+$/, "");
    const nextClient = createRpcClientForTarget(
      targetRpcUrl,
      mode,
      null,
      get
    );

    set((s) => ({
      executionMode: mode,
      activeWorkspaceId: null,
      client: nextClient,
      switchingExecutionMode: true,
      connected: false,
      connectionError: null,
      ...(mode === "local-daemon"
        ? {
            bots: [],
            orgMembers: [],
            botRouterStates: [],
            sessionTickets: [],
            pendingBotAttentions: [],
            dismissedAttentionIds: {},
            activeThreadRootId: null,
            activeThreadRootEvent: null,
            activeThreadEvents: [],
            activeThreadTickets: [],
            activeThreadLoading: false,
            activeThreadError: null,
            selectedTicketDetail: null,
            selectedTicketLoading: false,
            activeSessionBotProfile: null,
            sessionLibraryFiles: [],
            sessionLibrarySessionId: null,
            imRightPanelTab: "details" as ImRightPanelTab
          }
        : {}),
      ...initialHydration.patch,
      composerDraftEpoch: s.composerDraftEpoch + 1
    }));

    try {
      if (mode === "cloud") {
        let hasHydratedCloudCache = initialHydration.hasListCache;
        try {
          await get().refreshControlCenterData();
        } catch (err) {
          if (currentSwitchSeq !== storeRuntime.switchExecutionModeSeq) return;
          if (hasHydratedCloudCache) {
            const msg = formatConnectionErrorMessage(err, {
              isLocalDaemon: false,
              serverUrl: targetRpcUrl
            });
            const offlineErr =
              get().cloudSyncStatus === "offline" ||
              (typeof navigator !== "undefined" && navigator.onLine === false);
            set({
              connected: false,
              connectionError: msg,
              sessionsLoading: false,
              isShowingCachedBucket: false,
              cloudSyncStatus: offlineErr ? "offline" : "error",
              cloudSyncError: msg,
              dismissedSyncBannerSessionId: null
            });
            return;
          }
          throw err;
        }
        if (currentSwitchSeq !== storeRuntime.switchExecutionModeSeq) return;

        const finalScope = getAuthScope(get());
        const finalBucketKey = resolveSessionBucketKey("cloud", finalScope);
        if (finalBucketKey !== initialBucketKey) {
          const finalCached = getValidSessionBucketCache(finalBucketKey, finalScope);
          const reHydration = buildHydrationPatchFromBucket(
            finalCached,
            "cloud",
            resolveAccountPrefKey(finalScope),
            options?.sessionId,
            {
              bucketKey: finalBucketKey,
              authScope: finalScope
            }
          );
          hasHydratedCloudCache = reHydration.hasListCache;
          set((s) => ({
            activeWorkspaceId: null,
            ...reHydration.patch,
            composerDraftEpoch: s.composerDraftEpoch + 1
          }));
        }
        const cloudInitOpts =
          options?.sessionId || hasHydratedCloudCache
            ? {
                ...(options?.sessionId ? { preferredSessionId: options.sessionId } : {}),
                ...(hasHydratedCloudCache ? { preserveCachedState: true } : {})
              }
            : undefined;
        await get().init(controlCenterUrl, cloudInitOpts);
      } else {
        let precheckedDaemonError: string | undefined;
        let skipEnsureLocalDaemon = false;
        let resolvedLocalUrl = localUrl;
        if (platformBridge?.ensureLocalDaemon) {
          skipEnsureLocalDaemon = true;
          const daemonCheck = await platformBridge
            .ensureLocalDaemon()
            .catch((err) => ({
              ok: false,
              url: undefined as string | undefined,
              error: err instanceof Error ? err.message : String(err)
            }));
          if (currentSwitchSeq !== storeRuntime.switchExecutionModeSeq) return;
          if (daemonCheck.ok) {
            const nextUrl = daemonCheck.url?.trim().replace(/\/+$/, "");
            if (nextUrl) {
              resolvedLocalUrl = nextUrl;
            }
            await get().syncLocalDaemonRuntimeContext();
            if (currentSwitchSeq !== storeRuntime.switchExecutionModeSeq) return;
          } else {
            precheckedDaemonError =
              daemonCheck.error?.trim() || "无法启动本地守护进程，请重试或检查设置";
          }
        } else {
          await get().syncLocalDaemonRuntimeContext();
          if (currentSwitchSeq !== storeRuntime.switchExecutionModeSeq) return;
        }
        await get().init(
          resolvedLocalUrl,
          options?.sessionId ||
            skipEnsureLocalDaemon ||
            precheckedDaemonError ||
            initialHydration.hasListCache
            ? {
                ...(options?.sessionId ? { preferredSessionId: options.sessionId } : {}),
                ...(skipEnsureLocalDaemon ? { skipEnsureLocalDaemon: true } : {}),
                ...(precheckedDaemonError ? { precheckedDaemonError } : {}),
                ...(initialHydration.hasListCache ? { preserveCachedState: true } : {})
              }
            : undefined
        );
      }
    } finally {
      if (currentSwitchSeq === storeRuntime.switchExecutionModeSeq) {
        set({
          switchingExecutionMode: false,
          sessionsLoading: false,
          isShowingCachedBucket: false
        });
      }
    }
  },

  /**
   * 登录后根据云端会话深链（sessionId / workspaceId）鉴权并跳转打开目标云端会话。
   * 无权限或不存在时设置中文提示并保留当前可用工作台，不泄露其他工作区数据。
   * @author ding.shichen
   */
  openCloudSessionDeepLink: async (sessionId: string, workspaceId?: string): Promise<boolean> => {
    const cleanSessionId = sessionId.trim();
    if (!cleanSessionId) {
      const msg = "无效的云端会话深链参数。";
      set({ deepLinkError: msg });
      return false;
    }
    const { controlCenterClient, executionMode, platformBridge, activeWorkspaceId } = get();
    if (!controlCenterClient.getAccessToken()) {
      const msg = "请先登录后再打开云端会话链接。";
      set({ deepLinkError: msg });
      return false;
    }
    if (executionMode === "local-daemon" && !canSwitchCloudExecutionMode(platformBridge)) {
      const msg = "当前运行环境不支持云端会话链接。";
      set({ deepLinkError: msg });
      return false;
    }

    try {
      const resolved =
        typeof controlCenterClient.resolveCloudSession === "function"
          ? await controlCenterClient.resolveCloudSession(cleanSessionId, workspaceId)
          : {
              sessionId: cleanSessionId,
              title: "",
              status: "idle"
            };
      if (!resolved.sessionId) {
        throw new Error("会话不存在或当前账号无权访问。");
      }
      set({ deepLinkError: null });
      if (isUnifiedDesktopMode(get())) {
        await get().selectSession(resolved.sessionId, true, undefined, { origin: "cloud" });
        if (get().activeSessionId !== resolved.sessionId) {
          return false;
        }
      } else if (executionMode !== "cloud") {
        await get().switchExecutionMode("cloud", {
          sessionId: resolved.sessionId
        });
      } else {
        await get().selectSession(resolved.sessionId, true);
        if (get().activeSessionId !== resolved.sessionId) {
          return false;
        }
      }
      return true;
    } catch (err) {
      const knownKind = get().sessions.find((s) => s.id === cleanSessionId)?.kind;
      if (isRevokedCloudSessionError(err, knownKind)) {
        await quietlyExitRevokedSession(get, set, cleanSessionId);
        return false;
      }
      const msg =
        err instanceof Error && /[\u4e00-\u9fff]/.test(err.message)
          ? err.message
          : "无法打开指定云端会话：会话不存在或当前账号无权访问。";
      set({ deepLinkError: msg });
      return false;
    }
  },

  init: async (
    serverUrl: string,
    options?: {
      preferredSessionId?: string;
      isDeepLink?: boolean;
      skipEnsureLocalDaemon?: boolean;
      precheckedDaemonError?: string;
      preserveCachedState?: boolean;
    }
  ) => {
    const normalizedUrl = serverUrl.trim().replace(/\/+$/, "");
    if (storeRuntime.inFlightInit && storeRuntime.inFlightInit.serverUrl === normalizedUrl && !options?.preferredSessionId) {
      return storeRuntime.inFlightInit.promise;
    }
    const currentSeq = ++storeRuntime.initSeq;
    const prevClient = get().client;
    const prevUrl =
      typeof prevClient?.getBaseUrl === "function"
        ? prevClient.getBaseUrl().trim().replace(/\/+$/, "")
        : "";
    const switchedServer = Boolean(prevUrl && prevUrl !== normalizedUrl);

    const client = createRpcClientForTarget(
      normalizedUrl,
      get().executionMode,
      get().activeWorkspaceId,
      get
    );
    if (switchedServer) {
      storeRuntime.clearActiveSubscription();
      const prevEphemeral = get().activeEphemeralSession;
      if (prevEphemeral && prevClient) {
        void prevClient.call("session.delete", { sessionId: prevEphemeral.id }).catch(() => {});
      }
      storeRuntime.serverEpoch += 1;
      storeRuntime.selectSessionSeq += 1;
      storeRuntime.sessionActionSeq += 1;
      storeRuntime.sideChatReqSeq += 1;
    }
    const currentEpoch = storeRuntime.serverEpoch;
    const startActionSeq = storeRuntime.sessionActionSeq;
    const startSelectSeq = storeRuntime.selectSessionSeq;
    const startMountSeq = storeRuntime.workspaceMountSeq;
    const stateBeforeFetch = get();
    const accountScopeKey = resolveAccountPrefKey(getAuthScope(stateBeforeFetch));
    const scopedStoredSessionId = readScopedActiveSessionId(
      stateBeforeFetch.executionMode,
      stateBeforeFetch.executionMode === "cloud" ? accountScopeKey : null
    );
    const legacyWebStoredSessionId =
      stateBeforeFetch.executionMode === "cloud" &&
      (!stateBeforeFetch.currentUser || !stateBeforeFetch.platformBridge?.isDesktop)
        ? (readStoredUiPrefs().activeSessionId ?? null)
        : null;
    const lastStoredSessionId =
      options?.preferredSessionId ??
      (stateBeforeFetch.executionMode === "cloud"
        ? (stateBeforeFetch.cloudLastActiveSessionId ??
            scopedStoredSessionId ??
            (typeof legacyWebStoredSessionId === "string" ? legacyWebStoredSessionId : null))
        : scopedStoredSessionId);
    const tracking = {
      seq: currentSeq,
      epoch: currentEpoch,
      created: new Map<string, SessionSummary>(),
      deleted: new Set<string>()
    };
    storeRuntime.activeInitTracking = tracking;

    set((s) =>
      switchedServer && !options?.preserveCachedState
        ? {
            client,
            connectionError: null,
            sessions: [],
            sessionsLoading: true,
            isShowingCachedBucket: false,
            sessionGroups: [],
            sessionDrafts: {},
            terminalTabsBySession: {},
            activeTerminalIdBySession: {},
            desktopVncUrl: null,
            desktopVncConnecting: false,
            desktopVncError: null,
            browserAutoOpenedForTakeover: false,
            cloudSyncStatus: "synced",
            cloudSyncError: null,
            ...EMPTY_ACTIVE_SESSION_STATE
          }
        : {
            client,
            connectionError: null,
            backgroundRefreshError: null,
            ...(!options?.preserveCachedState && s.sessions.length === 0
              ? { sessionsLoading: true }
              : {}),
            ...(s.executionMode === "cloud" && s.cloudSyncStatus !== "offline"
              ? { cloudSyncStatus: "synced" as const, cloudSyncError: null }
              : {})
          }
    );

    let runSettled = false;
    const run = (async () => {
      const targetIsLocalDaemon = isManagedLocalDaemonUrl(get(), normalizedUrl);
      try {
        if (options?.precheckedDaemonError) {
          throw new Error(options.precheckedDaemonError);
        }
        const ensureLocalDaemon = get().platformBridge?.ensureLocalDaemon;
        if (targetIsLocalDaemon && !options?.skipEnsureLocalDaemon && ensureLocalDaemon) {
          const daemonCheck = await ensureLocalDaemon();
          if (currentSeq !== storeRuntime.initSeq || currentEpoch !== storeRuntime.serverEpoch) return;
          if (!daemonCheck.ok) {
            throw new Error(
              daemonCheck.error?.trim() ||
                `无法启动本地守护进程（${normalizedUrl}），请重试或检查设置`
            );
          }
          const resolvedUrl = daemonCheck.url?.trim().replace(/\/+$/, "");
          if (resolvedUrl && resolvedUrl !== client.getBaseUrl()) {
            client.setBaseUrl(resolvedUrl);
          }
          if (get().controlCenterClient.getAccessToken() && !get().managedTokenExpiresAt) {
            await get().syncLocalDaemonRuntimeContext();
            if (currentSeq !== storeRuntime.initSeq || currentEpoch !== storeRuntime.serverEpoch) return;
          }
        }
        const [sessions, sessionGroupsRaw, settings, skills, memories, presets, routines, tree, env, localProjects] =
          await Promise.all([
            client.call("session.list"),
            client.call("sessionGroup.list").catch(() => [] as SessionGroup[]),
            client.call("settings.get"),
            client.call("skills.list"),
            client.call("memories.list"),
            client.call("preset.list"),
            client.call("routine.list"),
            client.call("workspace.tree", { maxDepth: 3 }),
            client.call("workspace.env"),
            get().executionMode !== "cloud"
              ? loadLocalProjectsWithLegacyImport(client, get().recentWorkspaceRoots)
              : Promise.resolve(null)
          ]);
        if (currentSeq !== storeRuntime.initSeq || currentEpoch !== storeRuntime.serverEpoch) return;
        if (get().executionMode === "cloud") {
          void get().refreshCloudBotsAndMembers();
        }
        const sessionGroups = Array.isArray(sessionGroupsRaw) ? sessionGroupsRaw : [];

        // 合并 init() 在途期间并发新建或删除的会话，避免拉取结果回写时丢失新建会话
        const latestInStore = new Map(get().sessions.map((item) => [item.id, item]));
        const createdList = Array.from(tracking.created.values())
          .reverse()
          .filter((item) => !item.isEphemeral)
          .map((item) => latestInStore.get(item.id) ?? item);
        const createdIds = new Set(createdList.map((item) => item.id));
        const fetchedFiltered = sessions.filter(
          (item) =>
            !item.isEphemeral && !tracking.deleted.has(item.id) && !createdIds.has(item.id)
        );
        const mergedSessions = [...createdList, ...fetchedFiltered];
        const validSessionIds = new Set(mergedSessions.map((item) => item.id));

        // 若 init() 在途期间用户已触发新建/切换/删除会话，禁止再用 lastId 覆写当前选中会话或补建空会话
        const hasConcurrentSessionActivity =
          storeRuntime.sessionActionSeq !== startActionSeq ||
          storeRuntime.selectSessionSeq !== startSelectSeq ||
          createdList.length > 0;

        let resolvedTargetSessionId: string | null = null;
        if (!hasConcurrentSessionActivity) {
          if (options?.isDeepLink && options?.preferredSessionId) {
            const matched = mergedSessions.find(
              (item) => item.id === options.preferredSessionId
            );
            resolvedTargetSessionId = matched ? matched.id : options.preferredSessionId;
          } else if (mergedSessions.length > 0) {
            const target =
              mergedSessions.find((item) => item.id === lastStoredSessionId) ??
              mergedSessions.find((item) => !item.isArchived) ??
              mergedSessions[0]!;
            resolvedTargetSessionId = target.id;
          }
        }

        set((s) => {
          const syncedAtIso = new Date().toISOString();
          const isCloud = s.executionMode === "cloud";
          const isOffline =
            s.cloudSyncStatus === "offline" ||
            (typeof navigator !== "undefined" && navigator.onLine === false);
          const nextSyncById = { ...s.sessionSyncById };
          for (const item of mergedSessions) {
            const prevMeta = nextSyncById[item.id];
            const isConflicted = s.sessionSyncConflict?.sessionId === item.id;
            nextSyncById[item.id] = {
              ...prevMeta,
              origin: prevMeta?.origin ?? (isCloud ? "cloud" : "local"),
              syncStatus: isConflicted
                ? "conflict"
                : isCloud && isOffline
                  ? "offline"
                  : "synced",
              lastSyncedAt: syncedAtIso,
              errorMessage: isConflicted ? prevMeta?.errorMessage : undefined
            };
          }
          const prunedDrafts: Record<string, SessionDraftState> = {};
          for (const [id, draft] of Object.entries(s.sessionDrafts)) {
            if (validSessionIds.has(id)) {
              prunedDrafts[id] = draft;
            }
          }
          const sessionRecentRoots = mergedSessions
            .map((item) => item.worktree?.repoRoot ?? item.workspaceRoot)
            .filter((r): r is string => Boolean(r && r.trim()));
          const envRoot = env?.gitRepoRoot || env?.activeRoot;
          const nextRecentRoots = mergeRecentWorkspaceRoots(sessionRecentRoots, [
            ...(envRoot ? [envRoot] : []),
            ...s.recentWorkspaceRoots
          ]);
          const recentRootsChanged =
            nextRecentRoots.length !== s.recentWorkspaceRoots.length ||
            nextRecentRoots.some((item, idx) => item !== s.recentWorkspaceRoots[idx]);

          const activeRemoved = Boolean(
            s.activeSessionId &&
              s.activeEphemeralSession?.id !== s.activeSessionId &&
              !validSessionIds.has(s.activeSessionId)
          );
          const clearingToEmpty =
            !hasConcurrentSessionActivity &&
            mergedSessions.length === 0 &&
            s.activeSessionId !== null &&
            s.activeEphemeralSession?.id !== s.activeSessionId;
          const shouldClearCurrentActive = activeRemoved || clearingToEmpty;
          const effectiveActiveAfterSet = shouldClearCurrentActive ? null : s.activeSessionId;
          const nextLoadingSessionId =
            !hasConcurrentSessionActivity &&
            resolvedTargetSessionId &&
            resolvedTargetSessionId !== effectiveActiveAfterSet
              ? resolvedTargetSessionId
              : null;

          const mountChangedDuringInit = storeRuntime.workspaceMountSeq !== startMountSeq;
          const sameEnvMode = Boolean(
            s.environment && (!env?.mode || !s.environment.mode || s.environment.mode === env.mode)
          );
          const preserveCurrentEnvironment = Boolean(
            sameEnvMode &&
              (mountChangedDuringInit ||
                hasConcurrentSessionActivity ||
                (Boolean(options?.preserveCachedState) &&
                  effectiveActiveAfterSet !== null &&
                  effectiveActiveAfterSet === resolvedTargetSessionId))
          );
          const effectiveEnv = preserveCurrentEnvironment ? s.environment! : env;

          return {
            connected: true,
            connectionError: null,
            backgroundRefreshError: null,
            sessions: mergedSessions,
            sessionsLoading: false,
            isShowingCachedBucket: false,
            sessionGroups,
            settings,
            skills,
            memories,
            presets,
            routines,
            workspaceTree: preserveCurrentEnvironment ? s.workspaceTree : tree,
            environment: effectiveEnv,
            ...(localProjects ? { projects: localProjects } : {}),
            recentWorkspaceRoots: recentRootsChanged ? nextRecentRoots : s.recentWorkspaceRoots,
            sessionDrafts: prunedDrafts,
            cloudSyncStatus: isCloud && isOffline ? "offline" : "synced",
            cloudSyncError: isCloud && isOffline ? s.cloudSyncError : null,
            lastCloudSyncedAt: isCloud ? syncedAtIso : s.lastCloudSyncedAt,
            sessionSyncById: nextSyncById,
            ...(shouldClearCurrentActive ? EMPTY_ACTIVE_SESSION_STATE : {}),
            ...(nextLoadingSessionId
              ? { loadingSessionId: nextLoadingSessionId, sessionLoadError: null }
              : {}),
            ...(effectiveActiveAfterSet === null
              ? {
                  pendingSessionUseWorktree: isEnvironmentGitRepo(effectiveEnv)
                    ? Boolean(settings?.worktreePreferences?.defaultUseWorktree)
                    : false
                }
              : {})
          };
        });

        const afterListState = get();
        const afterScope = getAuthScope(afterListState);
        const afterBucketKey = resolveSessionBucketKey(
          afterListState.executionMode,
          afterListState.executionMode === "cloud" ? afterScope : null
        );
        if (afterBucketKey) {
          upsertSessionBucketList(afterBucketKey, {
            scope: afterListState.executionMode,
            workspaceId: null,
            orgId: afterScope.orgId,
            userId: afterScope.userId,
            sessions: mergedSessions,
            sessionGroups,
            environment: afterListState.environment ?? env
          });
        }

        if (!hasConcurrentSessionActivity) {
          if (options?.isDeepLink && options?.preferredSessionId) {
            const matched = mergedSessions.find(
              (item) => item.id === options.preferredSessionId
            );
            if (matched) {
              const isCachedSame =
                get().activeSessionId === matched.id &&
                get().activeEphemeralSession?.id !== matched.id;
              await get().selectSession(
                matched.id,
                !isCachedSame,
                undefined,
                isCachedSame ? { backgroundRevalidate: true } : undefined
              );
            } else {
              let deepLinkLoaded = false;
              try {
                await get().selectSession(options.preferredSessionId, true);
                deepLinkLoaded = get().activeSessionId === options.preferredSessionId;
              } catch {
                deepLinkLoaded = false;
              }
              if (!deepLinkLoaded) {
                const hadLoadErr = get().sessionLoadError?.sessionId === options.preferredSessionId;
                if (hadLoadErr) {
                  const msg = "无法打开指定云端会话：会话不存在或当前账号无权访问。";
                  set({ deepLinkError: msg });
                } else {
                  set({ deepLinkError: null });
                }
                if (mergedSessions.length > 0) {
                  const fallback =
                    mergedSessions.find((item) => !item.isArchived) ?? mergedSessions[0]!;
                  await get().selectSession(fallback.id, true);
                } else {
                  await refreshBaselineContext(get, set);
                }
              }
            }
          } else if (mergedSessions.length > 0) {
            // 优先恢复服务端记录或本地对应作用域的上次选中会话，已不存在则回退到首个非归档会话
            const lastId = lastStoredSessionId;
            const target =
              mergedSessions.find((item) => item.id === lastId) ??
              mergedSessions.find((item) => !item.isArchived) ??
              mergedSessions[0]!;
            const isCachedSame =
              get().activeSessionId === target.id &&
              get().activeEphemeralSession?.id !== target.id;
            await get().selectSession(
              target.id,
              !isCachedSame,
              undefined,
              isCachedSame ? { backgroundRevalidate: true } : undefined
            );
          } else {
            await refreshBaselineContext(get, set);
          }
        } else if (get().activeSessionId === null && !get().contextSnapshot) {
          await refreshBaselineContext(get, set);
        }
      } catch (err) {
        if (currentSeq !== storeRuntime.initSeq || currentEpoch !== storeRuntime.serverEpoch) return;
        const msg = formatConnectionErrorMessage(err, {
          isLocalDaemon: targetIsLocalDaemon,
          serverUrl: normalizedUrl
        });
        const offlineErr =
          get().cloudSyncStatus === "offline" ||
          (typeof navigator !== "undefined" && navigator.onLine === false);
        set((s) => ({
          connected: false,
          sessionsLoading: false,
          loadingSessionId: null,
          isShowingCachedBucket: false,
          connectionError: msg,
          ...(s.executionMode === "cloud"
            ? {
                cloudSyncStatus: offlineErr ? ("offline" as const) : ("error" as const),
                cloudSyncError: msg,
                dismissedSyncBannerSessionId: null
              }
            : {})
        }));
      } finally {
        runSettled = true;
        if (currentSeq === storeRuntime.initSeq && currentEpoch === storeRuntime.serverEpoch && get().sessionsLoading) {
          set({ sessionsLoading: false });
        }
        if (storeRuntime.activeInitTracking?.seq === currentSeq) {
          storeRuntime.activeInitTracking = null;
        }
        if (storeRuntime.inFlightInit?.seq === currentSeq) {
          storeRuntime.inFlightInit = null;
        }
      }
    })();

    if (!runSettled) {
      storeRuntime.inFlightInit = { serverUrl: normalizedUrl, seq: currentSeq, promise: run };
    }
    return run;
  },

  setServerUrl: async (url: string) => {
    await get().init(url);
  },

  setPlatformBridge: (bridge: IPlatformBridge) => {
    if (get().platformBridge !== bridge) {
      set({
        platformBridge: bridge,
        deviceLabel: resolveWindowDeviceLabel(bridge),
        appVersion: bridge.appVersion ?? get().appVersion
      });
      if (!bridge.appVersion && bridge.getAppVersion) {
        void bridge
          .getAppVersion()
          .then((ver) => {
            if (typeof ver === "string" && ver.trim() && get().platformBridge === bridge) {
              set({ appVersion: ver.trim() });
            }
          })
          .catch(() => {
            // 忽略读取版本号异常
          });
      }
    }
  }
});
