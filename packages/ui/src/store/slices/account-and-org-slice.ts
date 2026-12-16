import type {
  HarnessEventEnvelope,
  MessageSender,
  UpdateMyProfileInput,
  UsageDashboardStats
} from "@tracking-harness/protocol";
import {
  clearBotAvatarCache,
  seedBotAvatarCache
} from "../../utils/bot-avatar-cache.js";
import {
  arrayBufferToBase64
} from "../../utils/file-encoding.js";
import {
  clearCloudSessionBuckets
} from "../../utils/session-memory-cache.js";
import {
  buildScopedAssetsPatch,
  isUnifiedDesktopMode,
  mergeUnifiedSessionGroups,
  mergeUnifiedSessions
} from "../helpers/unified-desktop.js";
import {
  getBrowserTimeZone
} from "../../utils/usage-heatmap.js";
import type {
  HarnessStoreSlice
} from "../types.js";
import {
  storeRuntime
} from "../runtime-context.js";
import {
  EMPTY_ACTIVE_SESSION_STATE,
  syncCurrentBucketMetaToCache
} from "../helpers/session-cache-and-drafts.js";

type AccountAndOrgSliceKeys =
  | "myUsageRange"
  | "myUsageDashboard"
  | "myUsageHeatmap"
  | "myUsageLogs"
  | "selectedHeatmapDate"
  | "selectedDateLogs"
  | "selectedDateLogsLoading"
  | "selectedDateLogsError"
  | "myQuotas"
  | "myAuthSessions"
  | "localUsageSummary"
  | "localUsageHeatmap"
  | "accountUsageLoading"
  | "accountUsageDetailsLoading"
  | "accountUsageError"
  | "orgMembers"
  | "loadAccountUsageData"
  | "loadAccountUsageDetails"
  | "selectHeatmapDate"
  | "switchOrganization"
  | "revokeAuthSession"
  | "updateMyDisplayName"
  | "updateMyProfile"
  | "uploadUserAvatar";

function createEmptyUsageDashboard(range: "today" | "7d" | "30d"): UsageDashboardStats {
  const now = new Date().toISOString();
  return {
    range,
    from: now,
    to: now,
    totals: {
      requests: 0,
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
      costUsd: 0,
      orgCostUsd: 0,
      personalByokCostUsd: 0,
      orgTokens: 0,
      personalByokTokens: 0
    },
    byDay: [],
    byModel: [],
    byUser: [],
    byWorkspace: []
  };
}

export const createAccountAndOrgSlice: HarnessStoreSlice<AccountAndOrgSliceKeys> = (set, get) => ({
  myUsageRange: "30d",

  myUsageDashboard: null,

  myUsageHeatmap: null,

  myUsageLogs: [],

  selectedHeatmapDate: null,

  selectedDateLogs: [],

  selectedDateLogsLoading: false,

  selectedDateLogsError: null,

  myQuotas: [],

  myAuthSessions: [],

  localUsageSummary: null,

  localUsageHeatmap: null,

  accountUsageLoading: false,

  accountUsageDetailsLoading: false,

  accountUsageError: null,

  orgMembers: [],

  loadAccountUsageData: async (range) => {
    const state = get();
    const { controlCenterClient, client, executionMode, connected } = state;
    if (!controlCenterClient.getAccessToken()) return;
    const unified = isUnifiedDesktopMode(state);
    const canFetchLocal = unified
      ? Boolean(state.localConnected && state.localClient)
      : executionMode === "local-daemon" && connected;
    const localRpc = unified ? state.localClient : client;
    const targetRange = range ?? get().myUsageRange ?? "30d";
    const tz = getBrowserTimeZone();
    const reqSeq = ++storeRuntime.accountUsageReqSeq;
    const detailsReqSeq = ++storeRuntime.accountUsageDetailsReqSeq;
    set({
      myUsageRange: targetRange,
      accountUsageLoading: true,
      accountUsageError: null
    });
    try {
      const fetchMyUsage =
        typeof controlCenterClient.getMyUsage === "function"
          ? controlCenterClient.getMyUsage(targetRange, tz)
          : Promise.resolve({ dashboard: createEmptyUsageDashboard(targetRange), logs: [] });
      const fetchLocalSummary =
        canFetchLocal && localRpc
          ? localRpc.call("usage.localSummary", { range: targetRange, timezone: tz }).catch(() => null)
          : Promise.resolve(null);

      const [meRes, usageRes, heatmapRes, quotasRes, sessionsRes, localUsageRes, localHeatmapRes] =
        await Promise.all([
          typeof controlCenterClient.getMe === "function"
            ? controlCenterClient.getMe().catch(() => null)
            : Promise.resolve(null),
          fetchMyUsage,
          typeof controlCenterClient.getMyUsageHeatmap === "function"
            ? controlCenterClient.getMyUsageHeatmap(tz).catch(() => null)
            : Promise.resolve(null),
          typeof controlCenterClient.getMyQuotas === "function"
            ? controlCenterClient.getMyQuotas()
            : Promise.resolve([]),
          typeof controlCenterClient.listMySessions === "function"
            ? controlCenterClient.listMySessions()
            : Promise.resolve([]),
          fetchLocalSummary,
          canFetchLocal && localRpc
            ? localRpc.call("usage.localHeatmap", { timezone: tz }).catch(() => null)
            : Promise.resolve(null)
        ]);
      if (reqSeq !== storeRuntime.accountUsageReqSeq) return;
      const shouldApplyDetails = detailsReqSeq === storeRuntime.accountUsageDetailsReqSeq;
      const keepLocal = unified || executionMode === "local-daemon";
      set((s) => ({
        ...(meRes
          ? {
              currentUser: meRes.user,
              activeOrg: meRes.activeOrg,
              orgRole: meRes.orgRole,
              organizations: meRes.organizations,
              currentSessionId: meRes.currentSessionId ?? null
            }
          : {}),
        ...(shouldApplyDetails
          ? {
              myUsageDashboard: usageRes.dashboard,
              myUsageLogs: usageRes.logs,
              localUsageSummary:
                keepLocal ? (localUsageRes ?? s.localUsageSummary) : null,
              accountUsageDetailsLoading: false
            }
          : {}),
        myUsageHeatmap: heatmapRes ?? s.myUsageHeatmap,
        myQuotas: quotasRes,
        myAuthSessions: sessionsRes,
        localUsageHeatmap:
          keepLocal ? (localHeatmapRes ?? s.localUsageHeatmap) : null,
        accountUsageLoading: false,
        accountUsageError: null
      }));
    } catch (err) {
      if (reqSeq !== storeRuntime.accountUsageReqSeq) return;
      set({
        accountUsageLoading: false,
        ...(detailsReqSeq === storeRuntime.accountUsageDetailsReqSeq
          ? { accountUsageDetailsLoading: false }
          : {}),
        accountUsageError: err instanceof Error ? err.message : String(err)
      });
    }
  },

  loadAccountUsageDetails: async (range) => {
    const state = get();
    const { controlCenterClient, client, executionMode, connected } = state;
    if (!controlCenterClient.getAccessToken()) return;
    const unified = isUnifiedDesktopMode(state);
    const canFetchLocal = unified
      ? Boolean(state.localConnected && state.localClient)
      : executionMode === "local-daemon" && connected;
    const localRpc = unified ? state.localClient : client;
    const targetRange = range ?? get().myUsageRange ?? "30d";
    const tz = getBrowserTimeZone();
    const detailsReqSeq = ++storeRuntime.accountUsageDetailsReqSeq;
    set({
      myUsageRange: targetRange,
      accountUsageDetailsLoading: true,
      accountUsageError: null
    });
    try {
      const [usageRes, localUsageRes] = await Promise.all([
        typeof controlCenterClient.getMyUsage === "function"
          ? controlCenterClient.getMyUsage(targetRange, tz)
          : Promise.resolve({ dashboard: createEmptyUsageDashboard(targetRange), logs: [] }),
        canFetchLocal && localRpc
          ? localRpc.call("usage.localSummary", { range: targetRange, timezone: tz }).catch(() => null)
          : Promise.resolve(null)
      ]);
      if (detailsReqSeq !== storeRuntime.accountUsageDetailsReqSeq) return;
      const keepLocal = unified || executionMode === "local-daemon";
      set((s) => ({
        myUsageDashboard: usageRes.dashboard,
        myUsageLogs: usageRes.logs,
        localUsageSummary:
          keepLocal ? (localUsageRes ?? s.localUsageSummary) : null,
        accountUsageDetailsLoading: false,
        accountUsageError: null
      }));
    } catch (err) {
      if (detailsReqSeq !== storeRuntime.accountUsageDetailsReqSeq) return;
      set({
        accountUsageDetailsLoading: false,
        accountUsageError: err instanceof Error ? err.message : String(err)
      });
    }
  },

  selectHeatmapDate: async (date) => {
    const { controlCenterClient } = get();
    const reqSeq = ++storeRuntime.heatmapDateLogsSeq;
    if (!date) {
      set({
        selectedHeatmapDate: null,
        selectedDateLogs: [],
        selectedDateLogsLoading: false,
        selectedDateLogsError: null
      });
      return;
    }
    const tz = getBrowserTimeZone();
    const canFetchLogs =
      Boolean(controlCenterClient.getAccessToken()) &&
      typeof controlCenterClient.getMyUsageLogsByDate === "function";
    set({
      selectedHeatmapDate: date,
      selectedDateLogs: [],
      selectedDateLogsLoading: canFetchLogs,
      selectedDateLogsError: null
    });
    if (!canFetchLogs) return;
    try {
      const res = await controlCenterClient.getMyUsageLogsByDate(date, tz, 100);
      if (reqSeq !== storeRuntime.heatmapDateLogsSeq) return;
      set({
        selectedDateLogs: res.items ?? [],
        selectedDateLogsLoading: false,
        selectedDateLogsError: null
      });
    } catch (err) {
      if (reqSeq !== storeRuntime.heatmapDateLogsSeq) return;
      set({
        selectedDateLogs: [],
        selectedDateLogsLoading: false,
        selectedDateLogsError: err instanceof Error ? err.message : String(err)
      });
    }
  },

  switchOrganization: async (orgId: string) => {
    const {
      activeOrg,
      controlCenterClient,
      controlCenterUrl,
      platformBridge,
      executionMode,
      client,
      showToast
    } = get();
    if (!orgId || orgId === activeOrg?.id) return;

    const saved = await platformBridge?.loadAuthSession?.().catch(() => null);
    const refreshToken = controlCenterClient.getRefreshToken() || saved?.refreshToken || "";
    if (!refreshToken) {
      throw new Error("刷新会话不可用，请重新登录以切换组织。");
    }

    const tokens = await controlCenterClient.refreshWithToken(refreshToken, orgId);
    clearBotAvatarCache();
    await platformBridge?.saveAuthSession?.({
      controlCenterUrl,
      refreshToken: tokens.refreshToken
    });

    clearCloudSessionBuckets();
    storeRuntime.accountUsageReqSeq += 1;
    storeRuntime.accountUsageDetailsReqSeq += 1;
    storeRuntime.heatmapDateLogsSeq += 1;

    const unified = isUnifiedDesktopMode(get());
    if (executionMode === "cloud" || unified) {
      storeRuntime.cloudBotRefreshSeq += 1;
      storeRuntime.deletingBotIds.clear();
      storeRuntime.deletedBotIds.clear();
      if (executionMode === "cloud") {
        storeRuntime.selectSessionSeq += 1;
        storeRuntime.sessionActionSeq += 1;
        storeRuntime.serverEpoch += 1;
        storeRuntime.activeInitTracking = null;
        storeRuntime.sideChatReqSeq += 1;
        storeRuntime.clearActiveSubscription();
      }
    }

    set((s) => {
      const unifiedMerged = unified
        ? mergeUnifiedSessions(s.localSessions, [])
        : null;
      const unifiedGroups = unified
        ? mergeUnifiedSessionGroups(s.localSessionGroups, [])
        : null;
      return {
        currentUser: tokens.user,
        activeOrg: tokens.activeOrg,
        orgRole: tokens.orgRole,
        organizations: tokens.organizations ?? s.organizations,
        bots: [],
        orgMembers: [],
        myUsageDashboard: null,
        myUsageHeatmap: null,
        myUsageLogs: [],
        selectedHeatmapDate: null,
        selectedDateLogs: [],
        selectedDateLogsLoading: false,
        selectedDateLogsError: null,
        accountUsageDetailsLoading: false,
        myQuotas: [],
        shareModalOpen: false,
        shareTargetArtifactId: null,
        orgShares: [],
        sharedPreviewOpen: false,
        sharedPreviewError: null,
        sharedPreviewDetail: null,
        mcpOAuthConnections: [],
        cloudConnections: [],
        mcpCapabilitiesByServer: {},
        mcpCapabilitiesLoadingByServer: {},
        ...(unified
          ? {
              cloudSessions: [],
              cloudSessionGroups: [],
              cloudSettings: null,
              cloudSkills: [],
              cloudMemories: [],
              cloudPresets: [],
              cloudRoutines: [],
              sessions: unifiedMerged!.sessions,
              sessionOriginById: unifiedMerged!.sessionOriginById,
              sessionGroups: unifiedGroups!.sessionGroups,
              sessionGroupOriginById: unifiedGroups!.sessionGroupOriginById,
              cloudLastActiveSessionId: null,
              cloudSyncStatus: "synced" as const,
              cloudSyncError: null,
              lastCloudSyncedAt: null,
              sessionSyncConflict: null,
              dismissedSyncBannerSessionId: null,
              ...(executionMode === "cloud"
                ? {
                    ...EMPTY_ACTIVE_SESSION_STATE,
                    desktopVncUrl: null,
                    desktopVncConnecting: false,
                    desktopVncError: null,
                    browserAutoOpenedForTakeover: false
                  }
                : {})
            }
          : executionMode === "cloud"
            ? {
                workspaces: [],
                activeWorkspaceId: null,
                cloudLastActiveSessionId: null,
                sessions: [],
                sessionsLoading: true,
                isShowingCachedBucket: false,
                sessionGroups: [],
                sessionDrafts: {},
                desktopVncUrl: null,
                desktopVncConnecting: false,
                desktopVncError: null,
                browserAutoOpenedForTakeover: false,
                cloudSyncStatus: "synced" as const,
                cloudSyncError: null,
                lastCloudSyncedAt: null,
                sessionSyncById: {},
                sessionSyncConflict: null,
                dismissedSyncBannerSessionId: null,
                ...EMPTY_ACTIVE_SESSION_STATE
              }
            : {})
      };
    });

    const startEpoch = storeRuntime.serverEpoch;
    try {
      await get().refreshControlCenterData();
      if (unified) {
        await get().syncLocalDaemonRuntimeContext();
        const localClient = get().localClient;
        if (get().localConnected && localClient) {
          const refreshedLocalSettings = await localClient.call("settings.get", {}).catch(() => null);
          if (refreshedLocalSettings) {
            set((s) => buildScopedAssetsPatch(s, "local-daemon", { settings: refreshedLocalSettings }));
          }
        }
        await get().refreshCloudSessions();
        if (executionMode === "cloud") {
          const fallback = get().sessions.find((item) => !item.isArchived);
          if (fallback) {
            await get().selectSession(fallback.id, false);
          } else {
            await get().createNewSession();
          }
        }
      } else if (executionMode === "local-daemon") {
        await get().syncLocalDaemonRuntimeContext();
        if (get().connected) {
          const refreshedSettings = await client.call("settings.get", {}).catch(() => null);
          if (refreshedSettings) {
            set({ settings: refreshedSettings });
          }
        }
      } else {
        storeRuntime.inFlightInit = null;
        await get().init(controlCenterUrl);
      }
      await get().loadAccountUsageData(get().myUsageRange);
      showToast(`已切换组织至 ${tokens.activeOrg.name}`);
    } finally {
      if (!unified && executionMode === "cloud" && startEpoch === storeRuntime.serverEpoch) {
        set({ sessionsLoading: false, isShowingCachedBucket: false });
      }
    }
  },

  revokeAuthSession: async (sessionId: string) => {
    const { controlCenterClient, currentSessionId, showToast } = get();
    if (!controlCenterClient.getAccessToken()) return;
    await controlCenterClient.revokeMySession(sessionId);
    if (currentSessionId && sessionId === currentSessionId) {
      await get().logoutFromControlCenter();
      return;
    }
    set((s) => ({
      myAuthSessions: s.myAuthSessions.filter((item) => item.id !== sessionId)
    }));
    showToast("已下线远程登录设备");
  },

  updateMyDisplayName: async (displayName: string) => {
    const trimmed = displayName.trim();
    if (!trimmed) {
      throw new Error("显示名称不能为空。");
    }
    return get().updateMyProfile({ displayName: trimmed });
  },

  updateMyProfile: async (input: UpdateMyProfileInput) => {
    const payload: UpdateMyProfileInput = {};
    if (input.displayName !== undefined) {
      const trimmed = input.displayName.trim();
      if (!trimmed) {
        throw new Error("显示名称不能为空。");
      }
      payload.displayName = trimmed;
    }
    if (input.avatar !== undefined) {
      payload.avatar = input.avatar;
    }
    if (payload.displayName === undefined && payload.avatar === undefined) {
      throw new Error("请提供需要更新的个人资料。");
    }

    const { controlCenterClient, showToast } = get();
    const updatedUser = await controlCenterClient.updateMyProfile(payload);
    const applyUserToSender = (sender: MessageSender | undefined): MessageSender | undefined => {
      if (!sender || sender.kind !== "user" || sender.id !== updatedUser.id) return sender;
      const { avatar: _oldAvatar, ...restSender } = sender;
      return {
        ...restSender,
        name: updatedUser.displayName,
        ...(updatedUser.avatar ? { avatar: updatedUser.avatar } : {})
      };
    };
    const applyUserToEnvelope = (env: HarnessEventEnvelope | null): HarnessEventEnvelope | null => {
      if (!env) return env;
      const ev = env.event;
      if (
        (ev.type === "message.user" || ev.type === "message.completed") &&
        ev.sender?.kind === "user" &&
        ev.sender.id === updatedUser.id
      ) {
        return {
          ...env,
          event: {
            ...ev,
            sender: applyUserToSender(ev.sender)
          }
        };
      }
      return env;
    };

    set((s) => {
      const hasSelfMember = s.orgMembers.some((m) => m.userId === updatedUser.id);
      const nextOrgMembers = hasSelfMember
        ? s.orgMembers.map((m) => {
            if (m.userId !== updatedUser.id) return m;
            const { avatar: _oldAvatar, ...restMember } = m;
            return {
              ...restMember,
              displayName: updatedUser.displayName,
              ...(updatedUser.avatar ? { avatar: updatedUser.avatar } : {})
            };
          })
        : s.orgMembers;

      return {
        currentUser: updatedUser,
        orgMembers: nextOrgMembers,
        sessions: s.sessions.map((sess) => {
          if (!sess.participants) return sess;
          let changed = false;
          const nextParticipants = sess.participants.map((part) => {
            if (part.type !== "user" || part.id !== updatedUser.id) return part;
            changed = true;
            const { avatar: _oldAvatar, ...restPart } = part;
            return {
              ...restPart,
              name: updatedUser.displayName,
              ...(updatedUser.avatar ? { avatar: updatedUser.avatar } : {})
            };
          });
          return changed ? { ...sess, participants: nextParticipants } : sess;
        }),
        messages: s.messages.map((msg) => {
          const nextSender = applyUserToSender(msg.sender);
          return nextSender !== msg.sender ? { ...msg, sender: nextSender } : msg;
        }),
        activeThreadRootEvent: applyUserToEnvelope(s.activeThreadRootEvent),
        activeThreadEvents: s.activeThreadEvents.map((env) => applyUserToEnvelope(env) ?? env)
      };
    });
    clearCloudSessionBuckets();
    syncCurrentBucketMetaToCache(get());

    if (payload.avatar !== undefined && payload.displayName === undefined) {
      showToast(payload.avatar === null ? "已恢复默认头像" : "头像已更新");
    } else if (payload.displayName !== undefined && payload.avatar === undefined) {
      showToast("显示名称已更新");
    } else {
      showToast("个人资料已更新");
    }
    return updatedUser;
  },

  uploadUserAvatar: async (file) => {
    const { controlCenterClient, activeOrg, currentUser } = get();
    const baseUrl = controlCenterClient.getBaseUrl();
    const buffer =
      typeof file.arrayBuffer === "function"
        ? await file.arrayBuffer()
        : await new Response(file).arrayBuffer();
    const contentBase64 = arrayBufferToBase64(buffer);
    const uploaded = await controlCenterClient.uploadUserAvatar({
      contentBase64,
      mimeType: file.type || undefined
    });
    const dataUrl = `data:${uploaded.mimeType};base64,${contentBase64}`;
    if (
      get().currentUser?.id === currentUser?.id &&
      get().activeOrg?.id === activeOrg?.id &&
      controlCenterClient.getBaseUrl() === baseUrl
    ) {
      seedBotAvatarCache(baseUrl, uploaded.url, dataUrl);
    }
    return {
      kind: "upload",
      avatarId: uploaded.avatarId,
      url: uploaded.url
    };
  }
});
