import type {
  SessionGroup,
  SessionSummary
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
  HarnessStoreSlice
} from "../types.js";
import {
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

type ConnectionAndSyncSliceKeys =
  | "workspaces"
  | "activeWorkspaceId"
  | "cloudLastActiveSessionId"
  | "executionMode"
  | "switchingExecutionMode"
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

export const createConnectionAndSyncSlice: HarnessStoreSlice<ConnectionAndSyncSliceKeys> = (set, get) => ({
  workspaces: [],

  activeWorkspaceId: null,

  cloudLastActiveSessionId: null,

  executionMode: "cloud",

  switchingExecutionMode: false,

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
    const hydration = buildHydrationPatchFromBucket(cachedLocal, "local-daemon", null);
    const normalizedLocalUrl = daemonUrl.replace(/\/+$/, "");
    const nextClient = createRpcClientForTarget(normalizedLocalUrl, "local-daemon", null, get);

    set({
      executionMode: "local-daemon",
      activeWorkspaceId: null,
      client: nextClient,
      connected: false,
      connectionError: null,
      ...hydration.patch
    });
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
    const { client, connected } = get();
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
              ? { ...item, status: s.activeSessionStatus }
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
                return live ? isSessionActiveOrAwaiting(live.status) : false;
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
      const { platformBridge, controlCenterClient, executionMode } = get();
      if (executionMode !== "local-daemon") return;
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
        const syncRes = await fetch(`${daemonUrl}/internal/runtime-context`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(runtimeCtx)
        });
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
   * @author ding.shichen
   */
  refreshCloudSessions: async () => {
    const { client, executionMode, connected, controlCenterUrl } = get();
    if (executionMode !== "cloud") return;
    const isOffline =
      get().cloudSyncStatus === "offline" ||
      (typeof navigator !== "undefined" && navigator.onLine === false);
    if (isOffline) {
      set({
        cloudSyncStatus: "offline",
        cloudSyncError: "当前网络已断开，无法查询云端会话。"
      });
      return;
    }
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
      options?.sessionId
    );
    const targetRpcUrl = (mode === "cloud" ? controlCenterUrl : localUrl).trim().replace(/\/+$/, "");
    const nextClient = createRpcClientForTarget(
      targetRpcUrl,
      mode,
      null,
      get
    );

    set({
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
            selectedTicketDetail: null,
            selectedTicketLoading: false,
            activeSessionBotProfile: null,
            sessionLibraryFiles: [],
            sessionLibrarySessionId: null,
            imRightPanelTab: "details" as ImRightPanelTab
          }
        : {}),
      ...initialHydration.patch
    });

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
            options?.sessionId
          );
          hasHydratedCloudCache = reHydration.hasListCache;
          set({
            activeWorkspaceId: null,
            ...reHydration.patch
          });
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
        if (platformBridge?.ensureLocalDaemon) {
          skipEnsureLocalDaemon = true;
          const daemonCheck = await platformBridge
            .ensureLocalDaemon()
            .catch((err) => ({
              ok: false,
              error: err instanceof Error ? err.message : String(err)
            }));
          if (currentSwitchSeq !== storeRuntime.switchExecutionModeSeq) return;
          if (daemonCheck.ok) {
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
          localUrl,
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
      get().showToast(msg);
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
      if (executionMode !== "cloud") {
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
        err instanceof Error && err.message.trim()
          ? err.message
          : "无法打开指定云端会话：会话不存在或当前账号无权访问。";
      set({ deepLinkError: msg });
      get().showToast(msg);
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
          if (get().controlCenterClient.getAccessToken() && !get().managedTokenExpiresAt) {
            await get().syncLocalDaemonRuntimeContext();
            if (currentSeq !== storeRuntime.initSeq || currentEpoch !== storeRuntime.serverEpoch) return;
          }
        }
        const [sessions, sessionGroupsRaw, settings, skills, memories, presets, routines, tree, env] =
          await Promise.all([
            client.call("session.list"),
            client.call("sessionGroup.list").catch(() => [] as SessionGroup[]),
            client.call("settings.get"),
            client.call("skills.list"),
            client.call("memories.list"),
            client.call("preset.list"),
            client.call("routine.list"),
            client.call("workspace.tree", { maxDepth: 3 }),
            client.call("workspace.env")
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
                  get().showToast(msg);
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
