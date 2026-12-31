import {
  collapseLatestFinalFiles,
  filterFinalArtifacts,
  formatSessionExport,
  getProjectPrimaryDirectory,
  resolveConversationSortTimestamp,
  type EnvironmentInfo,
  type SessionDetail,
  type SessionExportFormat,
  type SessionExportResult,
  type SessionSearchParams,
  type SessionSearchResponse,
  type WorkspaceTreeNode
} from "@tracking-harness/protocol";
import type {
  SessionSyncStatus
} from "../../utils/cloud-session-sync.js";
import {
  mergeRecentWorkspaceRoots,
  normalizeWorkspacePathKey
} from "../../utils/preferences.js";
import type {
  AuxPanelKind,
  SessionDraftState,
  SessionLocateTarget,
  PendingSearchLocateState,
  HarnessUiState,
  HarnessStoreSlice
} from "../types.js";
import {
  countRunningBackgroundTasks,
  stripRightSplitPanels,
  isBotOrGroupSession,
  isEnvironmentGitRepo,
  isControlCenterVncUrl,
  stripVncTicketParam,
  resolveActiveSession
} from "../selectors.js";
import {
  initialUiPrefs,
  storeRuntime
} from "../runtime-context.js";
import {
  disposeActiveEphemeralSession,
  EMPTY_ACTIVE_SESSION_STATE,
  isRevokedCloudSessionError,
  quietlyExitRevokedSession,
  syncCurrentBucketMetaToCache,
  writeSessionDraft,
  removeSessionDraft,
  omitSessionKey,
  resolveCurrentDraftOwnerId,
  buildComposerDraftSwitchPatch
} from "../helpers/session-cache-and-drafts.js";
import {
  buildMessagesFromEvents
} from "../helpers/history-event-replay.js";
import { collectActiveEvents } from "../helpers/active-event-log.js";
import {
  reconcileBackgroundTasksWithLiveSnapshot
} from "../helpers/background-tasks.js";
import {
  attachFallbackTodosToMessages
} from "../helpers/message-segment-reducers.js";
import {
  refreshBaselineContext,
  resolveTakeoverVncUrlIfNeeded,
  persistCloudLastActiveSession,
  syncPresetMcpConnectors
} from "../helpers/auth-and-takeover-helpers.js";
import {
  buildSessionPoolUpdatePatch,
  isUnifiedDesktopMode,
  resolveClientForMode,
  resolveClientForOrigin,
  resolveGroupOrigin,
  resolveSessionOrigin
} from "../helpers/unified-desktop.js";

/**
 * 在云端模式下离开具体会话进入未发送草稿态时，清除上一会话专属的沙箱容器 ID 与 Git 信息，
 * 避免右侧「运行环境」悬停提示继续显示已离开会话的沙箱 ID。
 * @author ding.shichen
 */
function clearCloudDraftEnvironment(
  env: EnvironmentInfo | null,
  isCloudSandbox: boolean
): EnvironmentInfo | null {
  if (!isCloudSandbox || !env) return env;
  const {
    sandboxId: _sandboxId,
    gitBranch: _gitBranch,
    gitDirtyCount: _gitDirtyCount,
    gitRepoRoot: _gitRepoRoot,
    ...rest
  } = env;
  return {
    ...rest,
    hostLabel: "云端沙箱",
    mode: "sandbox",
    workspaceRoots: [],
    activeRoot: "",
    vncAvailable: false
  };
}

type SessionLifecycleSliceKeys =
  | "currentSessionId"
  | "sessions"
  | "localSessions"
  | "cloudSessions"
  | "sessionOriginById"
  | "sessionsLoading"
  | "isShowingCachedBucket"
  | "backgroundRefreshError"
  | "activeEphemeralSession"
  | "activeSessionId"
  | "loadingSessionId"
  | "sessionLoadError"
  | "activeSessionStatus"
  | "activeSessionSpaceStatus"
  | "activeSessionSnapshotUnavailable"
  | "wakingSessionSpace"
  | "activeEvents"
  | "activeEventAppendLog"
  | "checkpoints"
  | "pendingSessionReasoningEffort"
  | "pendingSessionGroupId"
  | "pendingSessionPermissionMode"
  | "pendingSessionProjectId"
  | "pendingSessionWorkspaceRoot"
  | "pendingSessionUseWorktree"
  | "pendingSessionIsEphemeral"
  | "recentWorkspaceRoots"
  | "activeSessionControl"
  | "sessionControlTakenOverBy"
  | "takingOverControl"
  | "activeCloudSessions"
  | "sessionUsage"
  | "lastSeenSeq"
  | "suppressViewportAutoScroll"
  | "pendingSearchTarget"
  | "activeSearchHighlightQuery"
  | "highlightedMessageId"
  | "setPendingSessionUseWorktree"
  | "setPendingSessionIsEphemeral"
  | "closeEphemeralSession"
  | "createNewSession"
  | "selectSession"
  | "wakeActiveSessionSpace"
  | "searchSessions"
  | "clearPendingSearchTarget"
  | "clearSearchHighlight"
  | "highlightMessageTemporarily"
  | "toggleSessionUnread"
  | "toggleSessionPin"
  | "toggleSessionMute"
  | "renameSession"
  | "moveSessionToGroup"
  | "toggleSessionArchive"
  | "deleteSession"
  | "exportSession"
  | "getSessionWorktreeStatus"
  | "cleanupSessionWorktree";

/**
 * 从 Worktree 会话切回或回退到无会话草稿态时，优先将后端工作区重新挂载回所属主仓库目录，
 * 避免无参 `workspace.env` 返回守护进程启动时的默认目录；若挂载未返回有效环境，则回退 `workspace.env`。
 *
 * @author ding.shichen
 */
async function restoreDraftEnvironmentAfterWorktree(
  client: HarnessUiState["client"],
  repoRoot: string,
  isCloudSandbox: boolean
): Promise<{ env: EnvironmentInfo | null; tree: WorkspaceTreeNode[] | null }> {
  const trimmedRepoRoot = repoRoot.trim();
  let nextEnv: EnvironmentInfo | null = null;
  if (!isCloudSandbox && trimmedRepoRoot) {
    storeRuntime.workspaceMountSeq += 1;
    const mounted = await client
      .call("workspace.mount", { rootPath: trimmedRepoRoot })
      .catch(() => null);
    if (mounted && typeof mounted.activeRoot === "string" && mounted.activeRoot.trim()) {
      nextEnv = mounted;
    }
  }
  if (!nextEnv) {
    nextEnv = await client.call("workspace.env").catch(() => null);
  }
  const tree = await client.call("workspace.tree", { maxDepth: 3 }).catch(() => null);
  return {
    env: nextEnv,
    tree: Array.isArray(tree) ? tree : null
  };
}

export const createSessionLifecycleSlice: HarnessStoreSlice<SessionLifecycleSliceKeys> = (set, get) => ({
  currentSessionId: null,

  sessions: [],

  localSessions: [],

  cloudSessions: [],

  sessionOriginById: {},

  sessionsLoading: false,

  isShowingCachedBucket: false,

  backgroundRefreshError: null,

  activeEphemeralSession: null,

  activeSessionId: null,

  loadingSessionId: null,

  sessionLoadError: null,

  activeSessionStatus: "idle",

  activeSessionSpaceStatus: null,

  activeSessionSnapshotUnavailable: false,

  wakingSessionSpace: false,

  activeEvents: [],

  activeEventAppendLog: null,

  checkpoints: [],

  pendingSessionReasoningEffort: null,

  pendingSessionGroupId: null,

  pendingSessionPermissionMode: null,

  pendingSessionProjectId: undefined,

  pendingSessionWorkspaceRoot: null,

  pendingSessionUseWorktree: false,

  pendingSessionIsEphemeral: false,

  recentWorkspaceRoots: initialUiPrefs.recentWorkspaceRoots,

  activeSessionControl: null,

  sessionControlTakenOverBy: null,

  takingOverControl: false,

  activeCloudSessions: [],

  sessionUsage: null,

  lastSeenSeq: 0,

  suppressViewportAutoScroll: false,

  pendingSearchTarget: null,

  activeSearchHighlightQuery: null,

  highlightedMessageId: null,

  setPendingSessionUseWorktree: (enabled: boolean) => set({ pendingSessionUseWorktree: enabled }),

  setPendingSessionIsEphemeral: (enabled: boolean) =>
    set((s) => ({
      pendingSessionIsEphemeral: enabled,
      ...(enabled
        ? {
            pendingSessionGroupId: null,
            pendingSessionUseWorktree: false,
            activePresetId: null
          }
        : {
            pendingSessionUseWorktree: isEnvironmentGitRepo(s.environment)
              ? Boolean(s.settings?.worktreePreferences?.defaultUseWorktree)
              : false
          })
    })),

  closeEphemeralSession: async () => {
    const startEpoch = storeRuntime.serverEpoch;
    const { activeEphemeralSession, sessions, showToast } = get();
    storeRuntime.selectSessionSeq += 1;
    storeRuntime.sessionActionSeq += 1;
    storeRuntime.sideChatReqSeq += 1;
    storeRuntime.clearActiveSubscription();
    if (activeEphemeralSession) {
      await get()
        .client.call("session.delete", { sessionId: activeEphemeralSession.id })
        .catch(() => {});
    }
    if (startEpoch !== storeRuntime.serverEpoch) return;
    set((s) => {
      const isCloudSandbox =
        s.environment?.mode === "sandbox" ||
        (s.executionMode === "cloud" && (s.authStatus === "authenticated" || Boolean(s.currentUser)));
      return {
        ...EMPTY_ACTIVE_SESSION_STATE,
        environment: clearCloudDraftEnvironment(s.environment, isCloudSandbox),
        composerDraftEpoch: s.composerDraftEpoch + 1,
        pendingSessionIsEphemeral: false
      };
    });
    showToast("已结束临时会话并彻底清理本地记录");
    const fallback = sessions.find((item) => !item.isArchived && !item.isEphemeral);
    if (fallback) {
      try {
        await get().selectSession(fallback.id, false);
      } catch {
        // 回退会话加载失败时保持空画布
      }
    } else {
      void refreshBaselineContext(get, set);
    }
  },

  createNewSession: async (options) => {
    disposeActiveEphemeralSession(get, set);
    const startEpoch = storeRuntime.serverEpoch;
    storeRuntime.draftMaterializeSeq += 1;
    storeRuntime.sessionActionSeq += 1;
    storeRuntime.selectSessionSeq += 1;
    storeRuntime.sideChatReqSeq += 1;
    storeRuntime.inFlightOptimisticTurn = null;
    storeRuntime.clearActiveSubscription();
    if (storeRuntime.highlightMessageTimer) {
      clearTimeout(storeRuntime.highlightMessageTimer);
      storeRuntime.highlightMessageTimer = null;
    }

    const preState = get();
    const unified = isUnifiedDesktopMode(preState);
    const isEphemeral = Boolean(options?.isEphemeral);
    const requestedGroupOrigin =
      !isEphemeral && options?.groupId ? resolveGroupOrigin(preState, options.groupId) : null;
    const targetMode: "local-daemon" | "cloud" = unified
      ? options?.targetMode ??
        (requestedGroupOrigin === "cloud" ? "cloud" : "local-daemon")
      : preState.executionMode;
    const targetClient = unified ? resolveClientForMode(preState, targetMode) : preState.client;
    const targetSettings = unified
      ? (targetMode === "cloud" ? preState.cloudSettings : preState.localSettings) ?? preState.settings
      : preState.settings;
    const targetPresets = unified
      ? (targetMode === "cloud" ? preState.cloudPresets : preState.localPresets)
      : preState.presets;
    const targetBaseEnv = unified
      ? targetMode === "cloud"
        ? clearCloudDraftEnvironment(preState.environment, true)
        : preState.localEnvironment ?? preState.environment
      : preState.environment;

    const {
      sessions,
      activeSessionId,
      authStatus,
      currentUser,
      pendingSessionWorkspaceRoot: prevPendingWorkspaceRoot
    } = preState;
    const client = targetClient;
    const presets = targetPresets;
    const settings = targetSettings;
    const environment = targetBaseEnv;
    const executionMode = targetMode;

    const prevActiveSession = activeSessionId
      ? sessions.find((item) => item.id === activeSessionId)
      : undefined;
    const prevHadWorktree =
      Boolean(prevActiveSession?.worktree) &&
      (!unified || resolveSessionOrigin(preState, activeSessionId) === "local") &&
      targetMode === "local-daemon";
    const preset =
      !isEphemeral && options?.presetId
        ? presets.find((p) => p.id === options.presetId)
        : undefined;
    if (!isEphemeral && options?.presetId && !preset) {
      throw new Error("未找到指定的环境预设。");
    }
    const isCloudSandbox =
      targetMode === "cloud" && (authStatus === "authenticated" || Boolean(currentUser));
    const prevWorktreeRepoRoot = prevActiveSession?.worktree?.repoRoot?.trim() || null;
    const prevIsLocalSession = Boolean(
      prevActiveSession &&
        (!unified || resolveSessionOrigin(preState, prevActiveSession.id) === "local")
    );
    const resolvedPendingProjectId: string | null | undefined =
      isCloudSandbox || isEphemeral
        ? undefined
        : options?.projectId !== undefined
          ? options.projectId
          : prevIsLocalSession
            ? prevActiveSession?.projectId
              ? prevActiveSession.projectId
              : prevActiveSession?.isScratchWorkspace
                ? null
                : undefined
            : preState.pendingSessionProjectId;
    const targetProject =
      typeof resolvedPendingProjectId === "string"
        ? preState.projects.find((p) => p.id === resolvedPendingProjectId)
        : undefined;
    const targetProjectPrimary = getProjectPrimaryDirectory(targetProject);
    const isExplicitNoDirDraft =
      !isCloudSandbox &&
      !isEphemeral &&
      (resolvedPendingProjectId === null || (Boolean(targetProject) && !targetProjectPrimary));

    const inheritedRoot = !isCloudSandbox
      ? prevWorktreeRepoRoot ||
        prevPendingWorkspaceRoot?.trim() ||
        environment?.activeRoot?.trim() ||
        (prevIsLocalSession ? prevActiveSession?.workspaceRoot?.trim() : null) ||
        null
      : null;
    const targetRoot =
      preset?.workspaceRoots.find((r) => Boolean(r && r.trim())) ??
      (targetProjectPrimary ? targetProjectPrimary.path : null) ??
      null;
    const draftWorkspaceRoot = isExplicitNoDirDraft ? null : (targetRoot ?? inheritedRoot);
    const prevRoot = environment?.activeRoot ?? "";
    const defaultUseWorktree =
      !isEphemeral && !isCloudSandbox && !isExplicitNoDirDraft && isEnvironmentGitRepo(environment)
        ? (options?.useWorktree ?? Boolean(settings?.worktreePreferences?.defaultUseWorktree))
        : false;

    set((s) => ({
      ...(unified && s.executionMode !== targetMode
        ? {
            executionMode: targetMode,
            client: targetClient,
            connected: targetMode === "cloud" ? s.cloudConnected : s.localConnected,
            connectionError: targetMode === "cloud" ? s.cloudConnectionError : s.localConnectionError,
            mcpCapabilitiesByServer: {},
            mcpCapabilitiesLoadingByServer: {},
            settings:
              (targetMode === "cloud" ? s.cloudSettings : s.localSettings) ?? s.settings,
            skills: targetMode === "cloud" ? s.cloudSkills : s.localSkills,
            memories: targetMode === "cloud" ? s.cloudMemories : s.localMemories,
            presets: targetMode === "cloud" ? s.cloudPresets : s.localPresets,
            routines: targetMode === "cloud" ? s.cloudRoutines : s.localRoutines,
            workspaceTree: targetMode === "cloud" ? [] : s.localWorkspaceTree
          }
        : {}),
      sessionDrafts:
        s.activeSessionId && s.activeEphemeralSession?.id !== s.activeSessionId
          ? writeSessionDraft(s.sessionDrafts, s.activeSessionId, {
              inlineComments: s.inlineComments,
              pendingAttachments: s.pendingAttachments,
              composerText: s.composerText,
              replyTarget: s.composerReplyTarget
            })
          : s.sessionDrafts,
      ...EMPTY_ACTIVE_SESSION_STATE,
      environment: isCloudSandbox
        ? clearCloudDraftEnvironment(s.environment, true)
        : (targetBaseEnv ?? s.environment),
      composerDraftEpoch: s.composerDraftEpoch + 1,
      openPanels: s.browserAutoOpenedForTakeover
        ? s.openPanels.filter((p) => p !== "browser")
        : s.openPanels,
      browserAutoOpenedForTakeover: false,
      pendingSessionGroupId: isEphemeral ? null : (options?.groupId ?? null),
      pendingSessionPermissionMode: preset?.permissionMode ?? null,
      pendingSessionProjectId: resolvedPendingProjectId,
      pendingSessionWorkspaceRoot: draftWorkspaceRoot,
      pendingSessionUseWorktree: defaultUseWorktree,
      pendingSessionIsEphemeral: isEphemeral,
      ...(isExplicitNoDirDraft ? { workspaceTree: [] } : {}),
      activePresetId: preset?.id ?? null
    }));

    if (!preset && !isCloudSandbox && targetProjectPrimary) {
      const rootChanged =
        normalizeWorkspacePathKey(prevRoot) !== normalizeWorkspacePathKey(targetProjectPrimary.path);
      if (rootChanged) {
        try {
          storeRuntime.workspaceMountSeq += 1;
          const mountedEnv = await client.call("workspace.mount", {
            rootPath: targetProjectPrimary.path
          });
          const [tree, skills, memories, latestSettings] = await Promise.all([
            client.call("workspace.tree", { maxDepth: 3 }).catch(() => null),
            client.call("skills.list").catch(() => null),
            client.call("memories.list").catch(() => null),
            client.call("settings.get").catch(() => null)
          ]);
          if (startEpoch === storeRuntime.serverEpoch && get().activeSessionId === null) {
            set((s) => ({
              environment: mountedEnv,
              ...(Array.isArray(tree) ? { workspaceTree: tree } : {}),
              ...(Array.isArray(skills) ? { skills } : {}),
              ...(Array.isArray(memories) ? { memories } : {}),
              ...(latestSettings && Array.isArray(latestSettings.mcpServers)
                ? { settings: latestSettings }
                : {}),
              pendingSessionWorkspaceRoot: mountedEnv.activeRoot || targetProjectPrimary.path,
              pendingSessionUseWorktree: isEnvironmentGitRepo(mountedEnv)
                ? (options?.useWorktree ??
                  Boolean((latestSettings ?? settings)?.worktreePreferences?.defaultUseWorktree))
                : false
            }));
          }
        } catch {
          // 忽略挂载失败（如目录已移动或测试简化 mock）
        }
      }
    }

    if (preset) {
      const rootChanged =
        Boolean(targetRoot) &&
        prevRoot.replaceAll("\\", "/") !== targetRoot!.replaceAll("\\", "/");
      if (rootChanged) {
        storeRuntime.workspaceMountSeq += 1;
        const mountedEnv = await client.call("workspace.mount", {
          rootPath: targetRoot!
        });
        const [tree, skills, memories, latestSettings] = await Promise.all([
          client.call("workspace.tree", { maxDepth: 3 }),
          client.call("skills.list"),
          client.call("memories.list"),
          client.call("settings.get").catch(() => null)
        ]);
        if (startEpoch !== storeRuntime.serverEpoch || get().activeSessionId !== null) return;
        const mountedPresetRoot = mountedEnv.gitRepoRoot || mountedEnv.activeRoot || targetRoot;
        set((s) => ({
          environment: mountedEnv,
          workspaceTree: tree,
          skills,
          memories,
          ...(latestSettings && Array.isArray(latestSettings.mcpServers)
            ? { settings: latestSettings }
            : {}),
          recentWorkspaceRoots: mergeRecentWorkspaceRoots(
            s.recentWorkspaceRoots,
            mountedPresetRoot ? [mountedPresetRoot] : []
          ),
          pendingSessionUseWorktree: isEnvironmentGitRepo(mountedEnv)
            ? (options?.useWorktree ?? Boolean((latestSettings ?? settings)?.worktreePreferences?.defaultUseWorktree))
            : false
        }));
      }
      await syncPresetMcpConnectors(get, set, preset);
      if (startEpoch !== storeRuntime.serverEpoch || get().activeSessionId !== null) return;
      set({
        activePresetId: preset.id,
        pendingSessionPermissionMode: preset.permissionMode,
        pendingSessionWorkspaceRoot: draftWorkspaceRoot
      });
      get().showToast(`已按环境预设「${preset.name}」新建对话`);
    } else if (prevHadWorktree) {
      try {
        const { env: baseEnv, tree: baseTree } = await restoreDraftEnvironmentAfterWorktree(
          client,
          prevWorktreeRepoRoot ?? "",
          isCloudSandbox
        );
        if (startEpoch === storeRuntime.serverEpoch && get().activeSessionId === null) {
          const restoredRoot =
            (!isCloudSandbox
              ? baseEnv?.activeRoot?.trim() || prevWorktreeRepoRoot
              : null) || null;
          set((s) => ({
            ...(baseEnv ? { environment: baseEnv } : {}),
            workspaceTree: Array.isArray(baseTree) ? baseTree : s.workspaceTree,
            ...(restoredRoot ? { pendingSessionWorkspaceRoot: restoredRoot } : {}),
            pendingSessionUseWorktree: isEnvironmentGitRepo(baseEnv ?? s.environment)
              ? (options?.useWorktree ??
                Boolean(s.settings?.worktreePreferences?.defaultUseWorktree))
              : false
          }));
        }
      } catch {
        // 忽略离线或测试 mock 环境下的基础工作区还原失败
      }
    }

    if (startEpoch === storeRuntime.serverEpoch && get().activeSessionId === null) {
      await refreshBaselineContext(get, set);
    }
  },

  selectSession: async (
    sessionId: string,
    pushHistory = true,
    locateTarget?: SessionLocateTarget,
    options?: { backgroundRevalidate?: boolean; wake?: boolean; origin?: "local" | "cloud" }
  ) => {
    const reqSeq = ++storeRuntime.selectSessionSeq;
    storeRuntime.draftMaterializeSeq += 1;
    storeRuntime.sessionActionSeq += 1;
    const startEpoch = storeRuntime.serverEpoch;
    const initialState = get();
    const unified = isUnifiedDesktopMode(initialState);
    const targetOrigin = options?.origin ?? resolveSessionOrigin(initialState, sessionId);
    const targetMode: "local-daemon" | "cloud" =
      targetOrigin === "cloud" ? "cloud" : "local-daemon";
    const client = unified ? resolveClientForMode(initialState, targetMode) : initialState.client;
    storeRuntime.clearActiveSubscription();
    storeRuntime.notifiedInterruptForRun.delete(sessionId);

    const prevEphemeral = get().activeEphemeralSession;
    if (prevEphemeral && prevEphemeral.id !== sessionId) {
      const ephemeralClient = unified
        ? resolveClientForOrigin(get(), resolveSessionOrigin(get(), prevEphemeral.id))
        : get().client;
      set({ activeEphemeralSession: null });
      void ephemeralClient.call("session.delete", { sessionId: prevEphemeral.id }).catch(() => {});
    }

    // 桌面统一模式下跨端切换会话：平滑切换 client / executionMode 与对应端配置，不清空侧边栏
    if (unified && get().executionMode !== targetMode) {
      set((s) => ({
        executionMode: targetMode,
        client,
        connected: targetMode === "cloud" ? s.cloudConnected : s.localConnected,
        connectionError: targetMode === "cloud" ? s.cloudConnectionError : s.localConnectionError,
        mcpCapabilitiesByServer: {},
        mcpCapabilitiesLoadingByServer: {},
        settings:
          (targetMode === "cloud" ? s.cloudSettings : s.localSettings) ?? s.settings,
        skills: targetMode === "cloud" ? s.cloudSkills : s.localSkills,
        memories: targetMode === "cloud" ? s.cloudMemories : s.localMemories,
        presets: targetMode === "cloud" ? s.cloudPresets : s.localPresets,
        routines: targetMode === "cloud" ? s.cloudRoutines : s.localRoutines,
        ...(targetMode === "local-daemon"
          ? {
              ...(s.localEnvironment ? { environment: s.localEnvironment } : {}),
              workspaceTree: s.localWorkspaceTree
            }
          : {
              workspaceTree: []
            })
      }));
    }

    const prevActiveSession = resolveActiveSession(get());
    const prevWorktreePath = prevActiveSession?.worktree?.path;
    const preSelectState = get();
    const prevWorkspaceRoot =
      prevActiveSession?.workspaceRoot ?? preSelectState.environment?.activeRoot ?? "";
    if (preSelectState.activeSessionId !== sessionId && preSelectState.expandedWorkbenchPane !== null) {
      set({ expandedWorkbenchPane: null });
    }
    const isBackgroundRevalidate = Boolean(
      options?.backgroundRevalidate && preSelectState.activeSessionId === sessionId
    );
    const isMaterializingOptimisticTurn =
      storeRuntime.inFlightOptimisticTurn !== null &&
      storeRuntime.inFlightOptimisticTurn.epoch === startEpoch &&
      (storeRuntime.inFlightOptimisticTurn.targetSessionId === null ||
        storeRuntime.inFlightOptimisticTurn.targetSessionId === sessionId);
    const shouldShowDetailLoading =
      !isBackgroundRevalidate &&
      !isMaterializingOptimisticTurn &&
      (preSelectState.activeSessionId !== sessionId ||
        preSelectState.messages.length === 0 ||
        Boolean(preSelectState.sessionLoadError));
    const hasMessageLocateTarget = Boolean(
      locateTarget && (locateTarget.messageId || locateTarget.toolCallId || locateTarget.artifactId)
    );
    if (shouldShowDetailLoading || (preSelectState.executionMode === "cloud" && !isBackgroundRevalidate)) {
      set((s) => ({
        ...(shouldShowDetailLoading
          ? {
              loadingSessionId: sessionId,
              sessionLoadError: null,
              suppressViewportAutoScroll: hasMessageLocateTarget,
              ...buildComposerDraftSwitchPatch(s, sessionId, {
                targetIsEphemeral:
                  s.pendingSessionIsEphemeral && s.activeEphemeralSession?.id === sessionId
              })
            }
          : !isBackgroundRevalidate
            ? { suppressViewportAutoScroll: hasMessageLocateTarget }
            : {}),
        ...(s.executionMode === "cloud" && !isBackgroundRevalidate
          ? {
              sessionSyncById: {
                ...s.sessionSyncById,
                [sessionId]: {
                  ...s.sessionSyncById[sessionId],
                  origin: s.sessionSyncById[sessionId]?.origin ?? "cloud",
                  syncStatus: s.cloudSyncStatus === "offline" ? "offline" : "synced",
                  errorMessage: undefined
                }
              }
            }
          : {})
      }));
    } else if (!isBackgroundRevalidate) {
      set({ suppressViewportAutoScroll: hasMessageLocateTarget });
    }
    let detail: SessionDetail;
    try {
      detail = await client.call("session.get", {
        sessionId,
        ...(locateTarget?.targetSeq && locateTarget.targetSeq > 0
          ? { includeSeq: locateTarget.targetSeq }
          : {}),
        ...(options?.wake ? { wake: true } : {})
      });
    } catch (err) {
      if (reqSeq !== storeRuntime.selectSessionSeq || startEpoch !== storeRuntime.serverEpoch) return;
      const errMsg = err instanceof Error ? err.message : String(err);
      const isCloudMode = get().executionMode === "cloud";
      const knownKind = get().sessions.find((s) => s.id === sessionId)?.kind;
      if (isCloudMode && isRevokedCloudSessionError(err, knownKind)) {
        await quietlyExitRevokedSession(get, set, sessionId);
        return;
      }
      const offlineNow =
        get().cloudSyncStatus === "offline" ||
        (typeof navigator !== "undefined" && navigator.onLine === false);
      const nextSyncStatus: SessionSyncStatus = offlineNow ? "offline" : "error";
      if (isBackgroundRevalidate) {
        set((s) => ({
          loadingSessionId: null,
          wakingSessionSpace: false,
          isShowingCachedBucket: false,
          ...(isCloudMode
            ? {
                cloudSyncStatus: nextSyncStatus,
                cloudSyncError: errMsg,
                dismissedSyncBannerSessionId: null,
                sessionSyncById: {
                  ...s.sessionSyncById,
                  [sessionId]: {
                    ...s.sessionSyncById[sessionId],
                    origin: s.sessionSyncById[sessionId]?.origin ?? "cloud",
                    syncStatus: nextSyncStatus,
                    errorMessage: errMsg
                  }
                }
              }
            : {
                backgroundRefreshError: { sessionId, message: errMsg }
              })
        }));
        return;
      }
      set((s) => ({
        loadingSessionId: null,
        wakingSessionSpace: false,
        sessionLoadError: { sessionId, message: errMsg },
        ...(s.composerDraftSessionId === sessionId && s.activeSessionId !== sessionId
          ? buildComposerDraftSwitchPatch(s, s.activeSessionId)
          : {}),
        ...(isCloudMode
          ? {
              cloudSyncStatus: nextSyncStatus,
              cloudSyncError: errMsg,
              dismissedSyncBannerSessionId: null,
              sessionSyncById: {
                ...s.sessionSyncById,
                [sessionId]: {
                  ...s.sessionSyncById[sessionId],
                  origin: s.sessionSyncById[sessionId]?.origin ?? "cloud",
                  syncStatus: nextSyncStatus,
                  errorMessage: errMsg
                }
              }
            }
          : {})
      }));
      return;
    }
    if (reqSeq !== storeRuntime.selectSessionSeq || startEpoch !== storeRuntime.serverEpoch) return;
    const syncedAtNow = new Date().toISOString();
    const isEphemeralTarget = Boolean(detail.session.isEphemeral);
    const nextWorktreePath = detail.session.worktree?.path;

    const { navHistory, navCursor } = get();
    const built = buildMessagesFromEvents(detail.events, detail.session.status);

    let nextHistory = navHistory;
    let nextCursor = navCursor;
    if (!isEphemeralTarget && pushHistory && navHistory[navCursor] !== sessionId) {
      nextHistory = [...navHistory.slice(0, navCursor + 1), sessionId];
      nextCursor = nextHistory.length - 1;
    }

    const wasUnread =
      !isEphemeralTarget &&
      (detail.session.isUnread ||
        get().sessions.find((s) => s.id === sessionId)?.isUnread === true);

    const visibleDetailArtifacts = filterFinalArtifacts(detail.artifacts);
    const visibleDetailLibraryFiles = Array.isArray(detail.libraryFiles)
      ? collapseLatestFinalFiles(detail.libraryFiles)
      : [];

    const locatedArtifactId =
      locateTarget?.artifactId &&
      visibleDetailArtifacts.some((a) => a.artifactId === locateTarget.artifactId)
        ? locateTarget.artifactId
        : null;
    const nextActiveArtifactId =
      locatedArtifactId ??
      visibleDetailArtifacts[visibleDetailArtifacts.length - 1]?.artifactId ??
      null;

    const nextPendingSearchTarget: PendingSearchLocateState | null = locateTarget
      ? { ...locateTarget, sessionId, seq: ++storeRuntime.searchLocateSeq }
      : null;
    const nextSearchHighlightQuery = locateTarget?.query?.trim() || null;
    const subscribeAfterSeq =
      locateTarget?.targetSeq &&
      detail.hasMoreEvents &&
      typeof detail.session.lastSeq === "number" &&
      detail.session.lastSeq > built.lastSeq
        ? detail.session.lastSeq
        : built.lastSeq;
    if (storeRuntime.highlightMessageTimer) {
      clearTimeout(storeRuntime.highlightMessageTimer);
      storeRuntime.highlightMessageTimer = null;
    }

    const isImTargetSession = isBotOrGroupSession(detail.session);
    const isDormantCloudSpace =
      get().executionMode === "cloud" &&
      !isImTargetSession &&
      (detail.spaceStatus === "stopped" ||
        detail.spaceStatus === "error" ||
        detail.spaceStatus === "purged");

    // 切换或刷新会话时递增 Side Chat 请求序号，使在途旧请求失效并解除新会话锁定
    storeRuntime.sideChatReqSeq += 1;

    set((s) => {
      const isSameSession = s.activeSessionId === sessionId;
      const draftAlreadySwitched = resolveCurrentDraftOwnerId(s) === sessionId;
      let nextDrafts = s.sessionDrafts;
      if (draftAlreadySwitched) {
        if (!isEphemeralTarget) {
          nextDrafts = writeSessionDraft(nextDrafts, sessionId, {
            inlineComments: s.inlineComments,
            pendingAttachments: s.pendingAttachments,
            composerText: s.composerText,
            replyTarget: s.composerReplyTarget
          });
        }
      } else {
        const outgoingOwnerId = resolveCurrentDraftOwnerId(s);
        const prevWasEphemeral = prevEphemeral?.id === outgoingOwnerId;
        if (!isSameSession && outgoingOwnerId && !prevWasEphemeral) {
          nextDrafts = writeSessionDraft(nextDrafts, outgoingOwnerId, {
            inlineComments: s.inlineComments,
            pendingAttachments: s.pendingAttachments,
            composerText: s.composerText,
            replyTarget: s.composerReplyTarget
          });
        }
      }

      const targetDraft: SessionDraftState = isEphemeralTarget
        ? { inlineComments: [], pendingAttachments: [], composerText: "", replyTarget: null }
        : draftAlreadySwitched || isSameSession
          ? {
              inlineComments: s.inlineComments,
              pendingAttachments: s.pendingAttachments,
              composerText: s.composerText,
              replyTarget: s.composerReplyTarget
            }
          : (nextDrafts[sessionId] ?? {
              inlineComments: [],
              pendingAttachments: [],
              composerText: "",
              replyTarget: null
            });

      if (!draftAlreadySwitched && isSameSession && !isEphemeralTarget) {
        nextDrafts = writeSessionDraft(nextDrafts, sessionId, targetDraft);
      }

      const nextActiveDiffId =
        isSameSession &&
        s.activeDiffId &&
        detail.diffs.some((d) => d.diffId === s.activeDiffId)
          ? s.activeDiffId
          : null;
      const locatedPlanId =
        !isImTargetSession &&
        locateTarget?.planId &&
        built.planRecords.some((p) => p.planId === locateTarget.planId)
          ? locateTarget.planId
          : null;
      const locatedDiffId =
        !isImTargetSession &&
        locateTarget?.diffId &&
        detail.diffs.some((d) => d.diffId === locateTarget.diffId)
          ? locateTarget.diffId
          : null;
      const locatedBgTaskId =
        !isImTargetSession &&
        locateTarget?.ticketId &&
        built.backgroundTasks.some((t) => t.taskId === locateTarget.ticketId)
          ? locateTarget.ticketId
          : null;
      const locatedImTicketId =
        isImTargetSession && locateTarget?.ticketId ? locateTarget.ticketId : null;

      const nextActiveSubagentId =
        !isImTargetSession &&
        isSameSession &&
        s.activeSubagentId &&
        built.subagentRuns.some((r) => r.toolCallId === s.activeSubagentId)
          ? s.activeSubagentId
          : null;
      const nextActiveBackgroundTaskId =
        locatedBgTaskId ??
        (!isImTargetSession &&
        isSameSession &&
        s.activeBackgroundTaskId &&
        built.backgroundTasks.some((t) => t.taskId === s.activeBackgroundTaskId)
          ? s.activeBackgroundTaskId
          : null);
      const nextActivePlanId =
        locatedPlanId ??
        (!isImTargetSession && isSameSession
          ? s.activePlanId &&
            built.planRecords.some((p) => p.planId === s.activePlanId)
            ? s.activePlanId
            : s.openPanels.includes("plan") &&
                built.pendingInterrupt?.kind === "approval" &&
                built.pendingInterrupt.approvalKind === "plan"
              ? built.pendingInterrupt.interruptId
              : null
          : null);

      const preserveOptimisticTurn =
        storeRuntime.inFlightOptimisticTurn !== null &&
        storeRuntime.inFlightOptimisticTurn.epoch === startEpoch &&
        (storeRuntime.inFlightOptimisticTurn.targetSessionId === null ||
          storeRuntime.inFlightOptimisticTurn.targetSessionId === sessionId) &&
        built.messages.length === 0;
      if (preserveOptimisticTurn && storeRuntime.inFlightOptimisticTurn) {
        storeRuntime.inFlightOptimisticTurn.targetSessionId = sessionId;
      } else if (
        storeRuntime.inFlightOptimisticTurn &&
        storeRuntime.inFlightOptimisticTurn.targetSessionId !== null &&
        storeRuntime.inFlightOptimisticTurn.targetSessionId !== sessionId
      ) {
        storeRuntime.inFlightOptimisticTurn = null;
      }

      const isImTarget = isBotOrGroupSession(detail.session);
      const isTakeoverSession =
        !isImTarget &&
        (built.pendingInterrupt?.kind === "takeover" ||
          detail.session.status === "awaiting_takeover");
      const sameTakeoverInterrupt =
        isSameSession &&
        isTakeoverSession &&
        (built.pendingInterrupt?.kind === "takeover"
          ? s.pendingInterrupt?.kind === "takeover" &&
            s.pendingInterrupt.interruptId === built.pendingInterrupt.interruptId
          : s.activeSessionStatus === "awaiting_takeover");
      const wasBrowserVisible =
        s.activeArtifactId === null && s.openPanels.includes("browser");
      const preserveCollapsedTakeover =
        sameTakeoverInterrupt && !wasBrowserVisible;
      const resolvedNextArtifactId = isImTarget
        ? null
        : isTakeoverSession && !preserveCollapsedTakeover
          ? null
          : nextActiveArtifactId;
      const nextImLibraryPreviewArtifactId = isImTarget
        ? locatedArtifactId ??
          (isSameSession &&
          s.imLibraryPreviewArtifactId &&
          visibleDetailArtifacts.some((a) => a.artifactId === s.imLibraryPreviewArtifactId)
            ? s.imLibraryPreviewArtifactId
            : null)
        : null;
      const nextImLibraryPreviewFile =
        isImTarget && !locatedArtifactId && isSameSession ? s.imLibraryPreviewFile : null;
      const rawNextOpenPanels = isImTarget
        ? []
        : isTakeoverSession
          ? preserveCollapsedTakeover
            ? s.openPanels
            : [...stripRightSplitPanels(s.openPanels), "browser" as AuxPanelKind]
          : resolvedNextArtifactId
            ? stripRightSplitPanels(s.openPanels)
            : locatedPlanId
              ? [...stripRightSplitPanels(s.openPanels), "plan" as AuxPanelKind]
              : locatedDiffId
                ? [...stripRightSplitPanels(s.openPanels), "diff" as AuxPanelKind]
                : locatedBgTaskId
                  ? [...stripRightSplitPanels(s.openPanels), "background" as AuxPanelKind]
                  : s.browserAutoOpenedForTakeover
                    ? s.openPanels.filter((p) => p !== "browser")
                    : s.openPanels;
      const nextOpenPanels = rawNextOpenPanels.filter((p) => {
        if (p === "subagent" && nextActiveSubagentId === null) return false;
        if (p === "background" && nextActiveBackgroundTaskId === null) return false;
        if (p === "plan" && nextActivePlanId === null) return false;
        return true;
      });
      const nextAutoOpenedForTakeover = isImTarget
        ? false
        : isTakeoverSession
          ? (isSameSession ? s.browserAutoOpenedForTakeover : false) ||
            (!preserveCollapsedTakeover && !wasBrowserVisible)
          : false;

      const reconciledBackgroundTasks =
        isDormantCloudSpace || detail.session.runningBackgroundTaskCount === 0
          ? reconcileBackgroundTasksWithLiveSnapshot(built.backgroundTasks, [])
          : built.backgroundTasks;
      const resolvedRunningBgCount = isDormantCloudSpace
        ? 0
        : (detail.session.runningBackgroundTaskCount ??
          countRunningBackgroundTasks(reconciledBackgroundTasks));

      return {
        activeSessionId: sessionId,
        loadingSessionId: null,
        sessionLoadError: null,
        backgroundRefreshError: null,
        isShowingCachedBucket: false,
        activeEphemeralSession: isEphemeralTarget
          ? { ...detail.session, runningBackgroundTaskCount: resolvedRunningBgCount }
          : null,
        activeSessionStatus: detail.session.status,
        activeSessionSpaceStatus: detail.spaceStatus ?? null,
        activeSessionSnapshotUnavailable: Boolean(detail.snapshotUnavailable),
        wakingSessionSpace: false,
        ...(isDormantCloudSpace ? { workspaceTree: [] } : {}),
        activeEvents: detail.events,
        activeEventAppendLog: null,
        checkpoints: detail.checkpoints ?? built.checkpoints,
        pendingSessionReasoningEffort: null,
        pendingSessionGroupId: null,
        pendingSessionPermissionMode: null,
        pendingSessionWorkspaceRoot: null,
        pendingSessionUseWorktree: false,
        pendingSessionIsEphemeral: false,
        messages:
          preserveOptimisticTurn && storeRuntime.inFlightOptimisticTurn
            ? [storeRuntime.inFlightOptimisticTurn.userMsg, storeRuntime.inFlightOptimisticTurn.astMsg]
            : attachFallbackTodosToMessages(
                built.messages,
                detail.todos,
                detail.session.updatedAt
              ),
        subagentRuns: built.subagentRuns,
        backgroundTasks: reconciledBackgroundTasks,
        planRecords: built.planRecords,
        activeBackgroundTaskId: nextActiveBackgroundTaskId,
        activePlanId: nextActivePlanId,
        planApprovalDraft:
          isSameSession &&
          s.planApprovalDraft &&
          built.pendingInterrupt?.kind === "approval" &&
          built.pendingInterrupt.approvalKind === "plan" &&
          s.planApprovalDraft.interruptId === built.pendingInterrupt.interruptId
            ? s.planApprovalDraft
            : null,
        stoppingBackgroundTaskIds: isSameSession ? s.stoppingBackgroundTaskIds : [],
        pendingAttachments: targetDraft.pendingAttachments,
        todos: detail.todos,
        diffs: detail.diffs,
        artifacts: visibleDetailArtifacts,
        contextSnapshot: detail.context ?? null,
        compactions: built.compactions,
        sessionUsage: detail.usage ?? built.sessionUsage,
        environment: detail.environment ?? s.environment,
        recentWorkspaceRoots: (() => {
          const selectedRoot =
            detail.session.worktree?.repoRoot ??
            detail.environment?.gitRepoRoot ??
            detail.environment?.activeRoot ??
            detail.session.workspaceRoot;
          return selectedRoot
            ? mergeRecentWorkspaceRoots(s.recentWorkspaceRoots, [selectedRoot])
            : s.recentWorkspaceRoots;
        })(),
        pendingInterrupt:
          preserveCollapsedTakeover &&
          built.pendingInterrupt?.kind === "takeover" &&
          isControlCenterVncUrl(built.pendingInterrupt.vncUrl)
            ? { ...built.pendingInterrupt, vncUrl: undefined }
            : built.pendingInterrupt,
        sessionTickets: Array.isArray(detail.tickets) ? detail.tickets : built.sessionTickets,
        pendingBotAttentions: Array.isArray(detail.pendingAttentions)
          ? detail.pendingAttentions
          : built.pendingBotAttentions,
        botRouterStates:
          built.botRouterStates.length > 0
            ? built.botRouterStates
            : isSameSession
              ? s.botRouterStates.filter((a) => a.optimistic)
              : [],
        ...(isSameSession
          ? {}
          : {
              dismissedAttentionIds: {},
              activeThreadRootId: null,
              activeThreadRootEvent: null,
              activeThreadEvents: [],
              activeThreadTickets: [],
              activeThreadLoading: false,
              activeThreadError: null,
              selectedTicketDetail: null,
              selectedTicketLoading: false
            }),
        interruptSubmitting: false,
        interruptError: null,
        takeoverVncBaseUrl:
          built.pendingInterrupt?.kind === "takeover" &&
          isControlCenterVncUrl(built.pendingInterrupt.vncUrl)
            ? stripVncTicketParam(built.pendingInterrupt.vncUrl)
            : null,
        takeoverVncConnecting: false,
        takeoverVncDisconnected: false,
        takeoverVncError: null,
        desktopVncUrl: isSameSession ? s.desktopVncUrl : null,
        desktopVncConnecting: isSameSession ? s.desktopVncConnecting : false,
        desktopVncError: isSameSession ? s.desktopVncError : null,
        sessionError: built.sessionError,
        mcpWarnings: built.mcpWarnings,
        activeSessionControl: detail.session.control ?? built.latestControl ?? null,
        sessionControlTakenOverBy: null,
        takingOverControl: false,
        composerDraftSessionId: sessionId,
        ...(draftAlreadySwitched
          ? {}
          : {
              inlineComments: targetDraft.inlineComments,
              composerText: targetDraft.composerText ?? "",
              composerReplyTarget: targetDraft.replyTarget ?? null,
              composerDraftEpoch: isSameSession ? s.composerDraftEpoch : s.composerDraftEpoch + 1
            }),
        sessionDrafts: nextDrafts,
        lastSeenSeq: subscribeAfterSeq,
        activeArtifactId: resolvedNextArtifactId,
        activeArtifactFile: !isImTarget && isSameSession && !resolvedNextArtifactId ? s.activeArtifactFile : null,
        imLibraryPreviewArtifactId: nextImLibraryPreviewArtifactId,
        imLibraryPreviewFile: nextImLibraryPreviewFile,
        activeDiffId: locatedDiffId ?? nextActiveDiffId,
        activeSubagentId: nextActiveSubagentId,
        expandedWorkbenchPane: isSameSession ? s.expandedWorkbenchPane : null,
        activePresetId: isSameSession ? s.activePresetId : null,
        pendingSearchTarget: nextPendingSearchTarget,
        activeSearchHighlightQuery: nextSearchHighlightQuery ?? (isSameSession && isBackgroundRevalidate ? s.activeSearchHighlightQuery : null),
        highlightedMessageId: null,
        ...(isBackgroundRevalidate ? {} : { suppressViewportAutoScroll: hasMessageLocateTarget }),
        filePreviewTarget: !isImTarget && isSameSession ? s.filePreviewTarget : null,
        activeSessionBotProfile: detail.botProfile
          ? { sessionId, ...detail.botProfile }
          : null,
        sessionLibraryFiles: visibleDetailLibraryFiles,
        sessionLibrarySessionId: sessionId,
        imRightPanelTab:
          isImTarget && locatedImTicketId
            ? "tasks"
            : isImTarget && locatedArtifactId
              ? "library"
              : isSameSession
                ? detail.session.kind === "group"
                  ? s.imRightPanelTab
                  : detail.session.kind === "user_dm"
                    ? s.imRightPanelTab === "details" || s.imRightPanelTab === "library"
                      ? s.imRightPanelTab
                      : "details"
                    : s.imRightPanelTab !== "members"
                      ? s.imRightPanelTab
                      : "details"
                : "details",
        ...(isImTarget && (locatedArtifactId || locatedImTicketId) ? { rightInspectorOpen: true } : {}),
        openPanels: nextOpenPanels,
        browserAutoOpenedForTakeover: nextAutoOpenedForTakeover,
        ...(isTakeoverSession
          ? {
              takeoverSurface:
                built.pendingInterrupt?.kind === "takeover" &&
                built.pendingInterrupt.target === "desktop"
                  ? ("desktop" as const)
                  : ("browser" as const)
            }
          : {}),
        sideChatMessages: [],
        sideChatLoading: false,
        sideChatModelWarning: false,
        traceRuns: isSameSession ? s.traceRuns : [],
        traceSpansByRunId: isSameSession ? s.traceSpansByRunId : {},
        tracePayloadsBySpanId: isSameSession ? s.tracePayloadsBySpanId : {},
        selectedTraceRunId: isSameSession ? s.selectedTraceRunId : null,
        traceLoadingRunId: null,
        traceLoadingSpanId: null,
        navHistory: nextHistory,
        navCursor: nextCursor,
        cloudSyncStatus:
          (s.cloudSyncStatus === "offline" ||
            (typeof navigator !== "undefined" && navigator.onLine === false)) &&
          s.executionMode === "cloud"
            ? "offline"
            : "synced",
        cloudSyncError: s.cloudSyncStatus === "offline" ? s.cloudSyncError : null,
        lastCloudSyncedAt:
          s.executionMode === "cloud" ? syncedAtNow : s.lastCloudSyncedAt,
        sessionSyncById: {
          ...s.sessionSyncById,
          [sessionId]: {
            ...s.sessionSyncById[sessionId],
            origin:
              s.sessionSyncById[sessionId]?.origin ??
              (s.executionMode === "cloud" ? "cloud" : "local"),
            syncStatus:
              s.sessionSyncConflict?.sessionId === sessionId
                ? "conflict"
                : (s.cloudSyncStatus === "offline" ||
                      (typeof navigator !== "undefined" && navigator.onLine === false)) &&
                    s.executionMode === "cloud"
                  ? "offline"
                  : "synced",
            lastSyncedAt: syncedAtNow,
            errorMessage: undefined
          }
        },
        ...(() => {
          const updateList = (list: typeof s.sessions) => {
            let found = false;
            const mapped = list.map((item) => {
              if (item.id !== sessionId) return item;
              found = true;
              return {
                ...item,
                status: detail.session.status,
                runningBackgroundTaskCount: resolvedRunningBgCount,
                title: detail.session.title,
                ...(detail.session.kind ? { kind: detail.session.kind } : {}),
                ...(detail.session.botId ? { botId: detail.session.botId } : {}),
                ...(detail.session.lastMessagePreview !== undefined
                  ? { lastMessagePreview: detail.session.lastMessagePreview }
                  : {}),
                ...(detail.session.participants ? { participants: detail.session.participants } : {}),
                ...(detail.session.readOnly ? { readOnly: true } : { readOnly: undefined }),
                workspaceRoot: detail.session.workspaceRoot,
                updatedAt: detail.session.updatedAt,
                ...(detail.session.lastUserMessageAt
                  ? { lastUserMessageAt: detail.session.lastUserMessageAt }
                  : {}),
                ...(detail.session.control ? { control: detail.session.control } : {}),
                isUnread: wasUnread ? false : item.isUnread,
                ...(detail.session.isMuted !== undefined ? { isMuted: detail.session.isMuted } : {}),
                worktree: detail.session.worktree
              };
            });
            if (!found && !isEphemeralTarget) {
              return [
                {
                  ...detail.session,
                  runningBackgroundTaskCount: resolvedRunningBgCount,
                  ...(wasUnread ? { isUnread: false } : {})
                },
                ...mapped
              ];
            }
            return mapped;
          };
          return buildSessionPoolUpdatePatch(s, targetOrigin, updateList);
        })()
      };
    });

    const nextWorkspaceRoot =
      detail.environment?.activeRoot ?? detail.session.workspaceRoot ?? "";
    const prevRootKey = normalizeWorkspacePathKey(prevWorkspaceRoot);
    const nextRootKey = normalizeWorkspacePathKey(nextWorkspaceRoot);
    if (
      !isDormantCloudSpace &&
      (prevWorktreePath !== nextWorktreePath ||
        (prevRootKey && nextRootKey && prevRootKey !== nextRootKey))
    ) {
      void get().refreshWorkspaceTree();
    }
    if (!isDormantCloudSpace) {
      void get().loadTraceRuns(sessionId);
    }

    if (wasUnread) {
      void client.call("session.update", { sessionId, isUnread: false }).catch(() => {});
    }

    storeRuntime.clearActiveSubscription();
    const isCloudDirectSession = get().executionMode === "cloud" && !isImTargetSession;
    storeRuntime.activeUnsub = isCloudDirectSession
      ? client.subscribe(
          sessionId,
          subscribeAfterSeq,
          (env) => {
            get().applyEventEnvelope(env);
          },
          {
            startDormant: isDormantCloudSpace,
            onDormantChange: (dormant) => {
              const cur = get();
              if (cur.activeSessionId !== sessionId || cur.executionMode !== "cloud") return;
              if (dormant) {
                set({ activeSessionSpaceStatus: "stopped", wakingSessionSpace: false });
              } else {
                set({
                  activeSessionSpaceStatus: "running",
                  activeSessionSnapshotUnavailable: false,
                  wakingSessionSpace: false
                });
              }
            }
          }
        )
      : client.subscribe(sessionId, subscribeAfterSeq, (env) => {
          get().applyEventEnvelope(env);
        });
    if (built.pendingInterrupt?.kind === "takeover" && get().openPanels.includes("browser")) {
      void resolveTakeoverVncUrlIfNeeded(get, set, built.pendingInterrupt);
    }
    if (!isImTargetSession && !isDormantCloudSpace) {
      void get().refreshBackgroundTasks(sessionId);
    }
    if (!isEphemeralTarget) {
      syncCurrentBucketMetaToCache(get());
      persistCloudLastActiveSession(get, set, sessionId, {
        force: prevActiveSession?.id !== sessionId
      });
    }
  },

  wakeActiveSessionSpace: async (): Promise<boolean> => {
    const state = get();
    const targetSessionId = state.activeSessionId;
    if (!targetSessionId || state.executionMode !== "cloud" || state.wakingSessionSpace) {
      return false;
    }
    const activeSession = resolveActiveSession(state);
    if (isBotOrGroupSession(activeSession)) {
      return false;
    }
    set({ wakingSessionSpace: true });
    try {
      await get().selectSession(targetSessionId, false, undefined, {
        backgroundRevalidate: true,
        wake: true
      });
      const after = get();
      if (after.activeSessionId !== targetSessionId) {
        return false;
      }
      if (after.activeSessionSpaceStatus === "running") {
        if (after.openPanels.includes("files")) {
          void get().refreshWorkspaceTree();
        }
        return true;
      }
      const errMsg = after.cloudSyncError;
      if (errMsg) {
        after.showToast(`唤醒沙箱失败：${errMsg}`);
      }
      set({ wakingSessionSpace: false });
      return false;
    } catch (err) {
      set({ wakingSessionSpace: false });
      const msg = err instanceof Error ? err.message : String(err);
      get().showToast(`唤醒沙箱失败：${msg}`);
      return false;
    }
  },

  searchSessions: async (
    params: SessionSearchParams,
    options?: { sourceFilter?: "all" | "local" | "cloud" }
  ): Promise<SessionSearchResponse> => {
    const state = get();
    if (!isUnifiedDesktopMode(state)) {
      return state.client.call("session.search", params);
    }
    const sourceFilter = options?.sourceFilter ?? "all";
    const localClient = state.localClient;
    const cloudClient = state.cloudClient;

    const offset = params.offset ?? 0;
    const limit = params.limit ?? 20;

    if (sourceFilter === "local") {
      if (!localClient || !state.localConnected) {
        return { query: params.query, items: [], total: 0, limit, offset, hasMore: false };
      }
      return localClient.call("session.search", params);
    }
    if (sourceFilter === "cloud") {
      if (!cloudClient || !state.cloudConnected) {
        return { query: params.query, items: [], total: 0, limit, offset, hasMore: false };
      }
      const res = await cloudClient.call("session.search", params);
      if (Array.isArray(res.items) && res.items.length > 0) {
        set((s) => {
          const nextMap = { ...s.sessionOriginById };
          for (const hit of res.items) {
            if (!nextMap[hit.sessionId]) nextMap[hit.sessionId] = "cloud";
          }
          return { sessionOriginById: nextMap };
        });
      }
      return res;
    }

    const fetchLimit = offset + limit;
    const mergedParams: SessionSearchParams = {
      ...params,
      offset: 0,
      limit: fetchLimit
    };

    const [localRes, cloudRes] = await Promise.all([
      localClient && state.localConnected
        ? localClient.call("session.search", mergedParams).catch(() => null)
        : Promise.resolve(null),
      cloudClient && state.cloudConnected
        ? cloudClient.call("session.search", mergedParams).catch(() => null)
        : Promise.resolve(null)
    ]);

    const originUpdates: Record<string, "local" | "cloud"> = {};
    const combined: SessionSearchResponse["items"] = [];
    const seen = new Set<string>();

    if (localRes && Array.isArray(localRes.items)) {
      for (const item of localRes.items) {
        originUpdates[item.sessionId] = "local";
        if (!seen.has(item.sessionId)) {
          seen.add(item.sessionId);
          combined.push(item);
        }
      }
    }
    if (cloudRes && Array.isArray(cloudRes.items)) {
      for (const item of cloudRes.items) {
        originUpdates[item.sessionId] = "cloud";
        if (!seen.has(item.sessionId)) {
          seen.add(item.sessionId);
          combined.push(item);
        }
      }
    }

    if (Object.keys(originUpdates).length > 0) {
      set((s) => ({
        sessionOriginById: {
          ...originUpdates,
          ...s.sessionOriginById
        }
      }));
    }

    combined.sort((a, b) => {
      const timeDiff = resolveConversationSortTimestamp(b) - resolveConversationSortTimestamp(a);
      if (timeDiff !== 0) return timeDiff;
      return (b.matchCount ?? 0) - (a.matchCount ?? 0);
    });

    const total = (localRes?.total ?? 0) + (cloudRes?.total ?? 0);
    const paged = combined.slice(offset, offset + limit);
    const hasMore =
      combined.length > offset + limit ||
      Boolean(localRes?.hasMore) ||
      Boolean(cloudRes?.hasMore);

    return {
      query: params.query,
      items: paged,
      total: Math.max(total, combined.length),
      limit,
      offset,
      hasMore
    };
  },

  clearPendingSearchTarget: () => set({ pendingSearchTarget: null }),

  clearSearchHighlight: () => set({ activeSearchHighlightQuery: null }),

  highlightMessageTemporarily: (messageId: string) => {
    if (storeRuntime.highlightMessageTimer) {
      clearTimeout(storeRuntime.highlightMessageTimer);
    }
    set({ highlightedMessageId: messageId });
    storeRuntime.highlightMessageTimer = setTimeout(() => {
      storeRuntime.highlightMessageTimer = null;
      if (get().highlightedMessageId === messageId) {
        set({ highlightedMessageId: null });
      }
    }, 3000);
  },

  toggleSessionUnread: async (sessionId: string) => {
    const state = get();
    const { sessions, showToast } = state;
    const target = sessions.find((s) => s.id === sessionId);
    if (!target) return;
    const origin = resolveSessionOrigin(state, sessionId);
    const targetClient = resolveClientForOrigin(state, origin);
    const nextUnread = !target.isUnread;
    try {
      const updated = await targetClient.call("session.update", {
        sessionId,
        isUnread: nextUnread
      });
      set((s) =>
        buildSessionPoolUpdatePatch(s, origin, (list) =>
          list.map((item) => (item.id === sessionId ? updated : item))
        )
      );
      syncCurrentBucketMetaToCache(get());
      showToast(nextUnread ? "已标记为未读" : "已标记为已读");
    } catch (err) {
      showToast(`更新未读状态失败：${err instanceof Error ? err.message : String(err)}`);
    }
  },

  toggleSessionPin: async (sessionId: string) => {
    const state = get();
    const { sessions, showToast } = state;
    const target = sessions.find((s) => s.id === sessionId);
    if (!target) return;
    const origin = resolveSessionOrigin(state, sessionId);
    const targetClient = resolveClientForOrigin(state, origin);
    const nextPinned = !target.isPinned;
    try {
      const updated = await targetClient.call("session.update", {
        sessionId,
        isPinned: nextPinned
      });
      set((s) =>
        buildSessionPoolUpdatePatch(s, origin, (list) =>
          list.map((item) => (item.id === sessionId ? updated : item))
        )
      );
      syncCurrentBucketMetaToCache(get());
      showToast(nextPinned ? "已置顶对话" : "已取消置顶");
    } catch (err) {
      showToast(`更新置顶状态失败：${err instanceof Error ? err.message : String(err)}`);
    }
  },

  toggleSessionMute: async (sessionId: string) => {
    const state = get();
    const { sessions, showToast } = state;
    const target = sessions.find((s) => s.id === sessionId);
    if (!target || !isBotOrGroupSession(target)) return;
    const origin = resolveSessionOrigin(state, sessionId);
    const targetClient = resolveClientForOrigin(state, origin);
    const nextMuted = !target.isMuted;
    try {
      const updated = await targetClient.call("session.update", {
        sessionId,
        isMuted: nextMuted
      });
      set((s) =>
        buildSessionPoolUpdatePatch(s, origin, (list) =>
          list.map((item) => (item.id === sessionId ? updated : item))
        )
      );
      syncCurrentBucketMetaToCache(get());
      showToast(nextMuted ? "已开启免打扰" : "已关闭免打扰");
    } catch (err) {
      showToast(`更新免打扰状态失败：${err instanceof Error ? err.message : String(err)}`);
    }
  },

  renameSession: async (sessionId: string, title: string) => {
    const trimmed = title.trim();
    if (!trimmed) return;
    const state = get();
    const { sessions, showToast } = state;
    const target = sessions.find((s) => s.id === sessionId);
    if (target?.kind === "bot_dm" || target?.kind === "user_dm") return;
    if (target && target.title === trimmed) return;
    const origin = resolveSessionOrigin(state, sessionId);
    const targetClient = resolveClientForOrigin(state, origin);
    try {
      const updated = await targetClient.call("session.update", {
        sessionId,
        title: trimmed
      });
      set((s) =>
        buildSessionPoolUpdatePatch(s, origin, (list) =>
          list.map((item) => (item.id === sessionId ? updated : item))
        )
      );
      syncCurrentBucketMetaToCache(get());
      showToast("已重命名对话");
    } catch (err) {
      showToast(`重命名对话失败：${err instanceof Error ? err.message : String(err)}`);
    }
  },

  moveSessionToGroup: async (sessionId: string, groupId: string | null) => {
    const state = get();
    const { sessionGroups, sessions, activeSessionId, showToast } = state;
    const target = sessions.find((s) => s.id === sessionId);
    if (target && isBotOrGroupSession(target) && groupId !== null) {
      showToast("Bot 私聊与群聊不能加入会话分组");
      return;
    }
    const origin = resolveSessionOrigin(state, sessionId);
    if (groupId !== null && isUnifiedDesktopMode(state)) {
      const grpOrigin = resolveGroupOrigin(state, groupId);
      if (grpOrigin !== origin) {
        showToast("无法跨环境移动会话到另一端的分组");
        return;
      }
    }
    const targetClient = resolveClientForOrigin(state, origin);
    try {
      const updated = await targetClient.call("session.update", {
        sessionId,
        groupId
      });
      set((s) =>
        buildSessionPoolUpdatePatch(s, origin, (list) =>
          list.map((item) => (item.id === sessionId ? updated : item))
        )
      );
      syncCurrentBucketMetaToCache(get());
      if (activeSessionId === sessionId && !isBotOrGroupSession(updated)) {
        void refreshBaselineContext(get, set);
      }
      if (groupId) {
        const grp = sessionGroups.find((g) => g.id === groupId);
        showToast(grp ? `已移动到分组「${grp.name}」` : "已移动到分组");
      } else {
        showToast("已移出分组");
      }
    } catch (err) {
      showToast(`移动分组失败：${err instanceof Error ? err.message : String(err)}`);
    }
  },

  toggleSessionArchive: async (
    sessionId: string,
    options?: {
      cleanupWorktree?: boolean;
      forceCleanupWorktree?: boolean;
      deleteWorktreeBranch?: boolean;
    }
  ) => {
    const state = get();
    const { sessions, activeSessionId, showToast } = state;
    const target = sessions.find((s) => s.id === sessionId);
    if (!target) return;
    const origin = resolveSessionOrigin(state, sessionId);
    const targetClient = resolveClientForOrigin(state, origin);
    const nextArchived = !target.isArchived;
    if (nextArchived && options?.cleanupWorktree && target.worktree) {
      await get().cleanupSessionWorktree({
        sessionId,
        force: options.forceCleanupWorktree,
        deleteBranch: options.deleteWorktreeBranch
      });
    }
    let updated: Awaited<ReturnType<typeof targetClient.call<"session.update">>>;
    try {
      updated = await targetClient.call("session.update", {
        sessionId,
        isArchived: nextArchived
      });
    } catch (err) {
      showToast(`${nextArchived ? "归档" : "取消归档"}对话失败：${err instanceof Error ? err.message : String(err)}`);
      return;
    }
    set((s) =>
      buildSessionPoolUpdatePatch(s, origin, (list) =>
        list.map((item) => (item.id === sessionId ? updated : item))
      )
    );
    const nextSessions = get().sessions;
    syncCurrentBucketMetaToCache(get());
    showToast(nextArchived ? "已归档对话" : "已取消归档");

    if (nextArchived && activeSessionId === sessionId) {
      const fallback = nextSessions.find((item) => !item.isArchived && item.id !== sessionId);
      if (fallback) {
        await get().selectSession(fallback.id, true);
      } else {
        const { executionMode, authStatus, currentUser, environment } = get();
        const isCloudSandbox =
          environment?.mode === "sandbox" ||
          (executionMode === "cloud" && (authStatus === "authenticated" || Boolean(currentUser)));
        const preservedRepoRoot = target.worktree?.repoRoot?.trim() || "";
        const preservedRoot = !isCloudSandbox
          ? preservedRepoRoot ||
            target.workspaceRoot?.trim() ||
            environment?.activeRoot?.trim() ||
            null
          : null;
        storeRuntime.selectSessionSeq += 1;
        storeRuntime.sessionActionSeq += 1;
        storeRuntime.sideChatReqSeq += 1;
        storeRuntime.clearActiveSubscription();
        set((s) => ({
          ...EMPTY_ACTIVE_SESSION_STATE,
          environment: clearCloudDraftEnvironment(s.environment, isCloudSandbox),
          pendingSessionWorkspaceRoot: preservedRoot,
          composerDraftEpoch: s.composerDraftEpoch + 1,
          sessionDrafts: writeSessionDraft(s.sessionDrafts, sessionId, {
            inlineComments: s.inlineComments,
            pendingAttachments: s.pendingAttachments,
            composerText: s.composerText,
            replyTarget: s.composerReplyTarget
          })
        }));
        syncCurrentBucketMetaToCache(get());
        if (target.worktree) {
          void restoreDraftEnvironmentAfterWorktree(targetClient, preservedRepoRoot, isCloudSandbox)
            .then(({ env: baseEnv, tree: baseTree }) => {
              if (get().activeSessionId === null) {
                const restoredRoot =
                  (!isCloudSandbox
                    ? baseEnv?.activeRoot?.trim() || preservedRepoRoot
                    : null) || null;
                set((s) => ({
                  ...(baseEnv ? { environment: baseEnv } : {}),
                  workspaceTree: Array.isArray(baseTree) ? baseTree : s.workspaceTree,
                  ...(restoredRoot ? { pendingSessionWorkspaceRoot: restoredRoot } : {}),
                  pendingSessionUseWorktree: isEnvironmentGitRepo(baseEnv ?? s.environment)
                    ? Boolean(s.settings?.worktreePreferences?.defaultUseWorktree)
                    : false
                }));
                void refreshBaselineContext(get, set);
              }
            })
            .catch(() => {});
        }
        void refreshBaselineContext(get, set);
      }
    }
  },

  deleteSession: async (
    sessionId: string,
    options?: {
      removeWorktree?: boolean;
      forceRemoveWorktree?: boolean;
      deleteWorktreeBranch?: boolean;
    }
  ): Promise<boolean> => {
    const startEpoch = storeRuntime.serverEpoch;
    storeRuntime.sessionActionSeq += 1;
    const state = get();
    const { showToast, sessions } = state;
    const targetSession = sessions.find((item) => item.id === sessionId);
    const origin = resolveSessionOrigin(state, sessionId);
    const targetClient = resolveClientForOrigin(state, origin);
    if (get().activeSessionId === sessionId) {
      storeRuntime.clearActiveSubscription();
    }
    const hasWorktreeOpts =
      options !== undefined &&
      (options.removeWorktree !== undefined ||
        options.forceRemoveWorktree !== undefined ||
        options.deleteWorktreeBranch !== undefined);
    let deleteRes:
      | { deleted?: boolean; worktreeRemoved?: boolean; worktreeError?: string }
      | undefined;
    try {
      deleteRes = await targetClient.call(
        "session.delete",
        hasWorktreeOpts
          ? {
              sessionId,
              removeWorktree: options?.removeWorktree ?? false,
              forceRemoveWorktree: options?.forceRemoveWorktree ?? false,
              deleteWorktreeBranch: options?.deleteWorktreeBranch ?? false
            }
          : { sessionId }
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      showToast(targetSession?.kind === "group" ? `解散群聊失败：${msg}` : `删除对话失败：${msg}`);
      return false;
    }
    if (deleteRes && deleteRes.deleted === false) {
      showToast(
        deleteRes.worktreeError
          ? `删除对话失败：${deleteRes.worktreeError}`
          : targetSession?.kind === "group"
            ? "解散群聊失败"
            : "删除对话失败"
      );
      return false;
    }
    if (startEpoch !== storeRuntime.serverEpoch) return false;
    if (storeRuntime.activeInitTracking && storeRuntime.activeInitTracking.epoch === startEpoch) {
      storeRuntime.activeInitTracking.deleted.add(sessionId);
      storeRuntime.activeInitTracking.created.delete(sessionId);
    }

    const { activeSessionId, navHistory, navCursor } = get();

    // 同步清理导航栈并维持当前游标对齐
    let removedBeforeOrAtCursor = 0;
    const filteredHistory: string[] = [];
    navHistory.forEach((id, idx) => {
      if (id === sessionId) {
        if (idx <= navCursor) removedBeforeOrAtCursor += 1;
      } else {
        filteredHistory.push(id);
      }
    });
    const nextCursor =
      filteredHistory.length === 0
        ? -1
        : Math.max(0, Math.min(navCursor - removedBeforeOrAtCursor, filteredHistory.length - 1));

    const deletingActive = activeSessionId === sessionId;
    const { executionMode, authStatus, currentUser, environment } = get();
    const isCloudSandbox =
      environment?.mode === "sandbox" ||
      (executionMode === "cloud" && (authStatus === "authenticated" || Boolean(currentUser)));
    const preservedRepoRoot = targetSession?.worktree?.repoRoot?.trim() || "";
    const preservedRoot = !isCloudSandbox
      ? preservedRepoRoot ||
        targetSession?.workspaceRoot?.trim() ||
        environment?.activeRoot?.trim() ||
        null
      : null;
    if (deletingActive) {
      storeRuntime.selectSessionSeq += 1;
      storeRuntime.sideChatReqSeq += 1;
      storeRuntime.clearActiveSubscription();
    }

    set((s) => ({
      ...buildSessionPoolUpdatePatch(s, origin, (list) =>
        list.filter((item) => item.id !== sessionId)
      ),
      navHistory: filteredHistory,
      navCursor: nextCursor,
      sessionDrafts: removeSessionDraft(s.sessionDrafts, sessionId),
      terminalTabsBySession: omitSessionKey(s.terminalTabsBySession, sessionId),
      activeTerminalIdBySession: omitSessionKey(s.activeTerminalIdBySession, sessionId),
      ...(deletingActive
        ? {
            ...EMPTY_ACTIVE_SESSION_STATE,
            environment: clearCloudDraftEnvironment(s.environment, isCloudSandbox),
            pendingSessionWorkspaceRoot: preservedRoot,
            composerDraftEpoch: s.composerDraftEpoch + 1
          }
        : {})
    }));
    const nextSessions = get().sessions;
    syncCurrentBucketMetaToCache(get());
    showToast(
      deleteRes?.worktreeRemoved
        ? "已删除对话并清理独立 Git Worktree"
        : targetSession?.kind === "group"
          ? "已解散群聊"
          : "已删除对话"
    );

    if (deletingActive) {
      const fallback =
        nextSessions.find((item) => !item.isArchived) ?? nextSessions[0];
      if (fallback) {
        try {
          await get().selectSession(fallback.id, false);
        } catch {
          // 回退会话加载失败时保持空画布，避免已删除会话残留
        }
      } else {
        if (targetSession?.worktree) {
          void restoreDraftEnvironmentAfterWorktree(targetClient, preservedRepoRoot, isCloudSandbox)
            .then(({ env: baseEnv, tree: baseTree }) => {
              if (get().activeSessionId === null) {
                const restoredRoot =
                  (!isCloudSandbox
                    ? baseEnv?.activeRoot?.trim() || preservedRepoRoot
                    : null) || null;
                set((s) => ({
                  ...(baseEnv ? { environment: baseEnv } : {}),
                  workspaceTree: Array.isArray(baseTree) ? baseTree : s.workspaceTree,
                  ...(restoredRoot ? { pendingSessionWorkspaceRoot: restoredRoot } : {}),
                  pendingSessionUseWorktree: isEnvironmentGitRepo(baseEnv ?? s.environment)
                    ? Boolean(s.settings?.worktreePreferences?.defaultUseWorktree)
                    : false
                }));
                void refreshBaselineContext(get, set);
              }
            })
            .catch(() => {});
        }
        void refreshBaselineContext(get, set);
      }
    } else if (
      origin === "cloud" &&
      get().cloudLastActiveSessionId === sessionId
    ) {
      const nextFallback =
        nextSessions.find((item) => !item.isArchived) ?? nextSessions[0];
      persistCloudLastActiveSession(get, set, nextFallback?.id ?? null);
    }
    if (deletingActive && nextSessions.length === 0) {
      persistCloudLastActiveSession(get, set, null);
    }
    return true;
  },

  exportSession: async (sessionId: string, format: SessionExportFormat) => {
    const state = get();
    const origin = resolveSessionOrigin(state, sessionId);
    const targetClient = resolveClientForOrigin(state, origin);
    const { showToast } = state;
    try {
      let result: SessionExportResult | undefined;
      try {
        result = await targetClient.call("session.export", { sessionId, format });
      } catch (err) {
        const fallbackSession = resolveActiveSession(get());
        if (!fallbackSession || fallbackSession.id !== sessionId) {
          throw err;
        }
        result = formatSessionExport(
          {
            session: fallbackSession,
            events: collectActiveEvents(get()),
            todos: get().todos,
            diffs: get().diffs,
            artifacts: get().artifacts,
            checkpoints: get().checkpoints,
            usage: get().sessionUsage ?? undefined,
            environment: get().environment ?? undefined
          },
          format
        );
      }
      if (!result) {
        const fallbackSession = resolveActiveSession(get());
        if (fallbackSession && fallbackSession.id === sessionId) {
          result = formatSessionExport(
            {
              session: fallbackSession,
              events: collectActiveEvents(get()),
              todos: get().todos,
              diffs: get().diffs,
              artifacts: get().artifacts,
              checkpoints: get().checkpoints,
              usage: get().sessionUsage ?? undefined,
              environment: get().environment ?? undefined
            },
            format
          );
        }
      }
      if (!result) {
        throw new Error("未获取到会话导出内容。");
      }
      if (
        typeof document !== "undefined" &&
        typeof Blob !== "undefined" &&
        typeof URL !== "undefined"
      ) {
        const blob = new Blob([result.content], { type: result.mimeType });
        const url = URL.createObjectURL(blob);
        const link = document.createElement("a");
        link.href = url;
        link.download = result.fileName;
        link.style.display = "none";
        document.body.appendChild(link);
        link.click();
        document.body.removeChild(link);
        window.setTimeout(() => URL.revokeObjectURL(url), 1000);
      }
      showToast(
        format === "markdown"
          ? `已导出 Markdown：${result.fileName}`
          : `已导出 JSON：${result.fileName}`
      );
      return result;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      showToast(`导出对话失败：${msg}`);
      return null;
    }
  },

  getSessionWorktreeStatus: async (sessionId: string) => {
    const state = get();
    const targetClient = resolveClientForOrigin(state, resolveSessionOrigin(state, sessionId));
    return targetClient.call("session.worktreeStatus", { sessionId });
  },

  cleanupSessionWorktree: async ({ sessionId, force = false, deleteBranch = false }) => {
    const state = get();
    const origin = resolveSessionOrigin(state, sessionId);
    const targetClient = resolveClientForOrigin(state, origin);
    const { activeSessionId, showToast } = state;
    const res = await targetClient.call("session.cleanupWorktree", {
      sessionId,
      force,
      deleteBranch
    });
    set((s) =>
      buildSessionPoolUpdatePatch(s, origin, (list) =>
        list.map((item) => (item.id === sessionId ? res.session : item))
      )
    );
    if (activeSessionId === sessionId) {
      try {
        const env = await targetClient.call("workspace.env", { sessionId });
        if (get().activeSessionId === sessionId) {
          set({ environment: env });
        }
      } catch {
        // 忽略离线或测试简化 mock 环境下的环境查询异常
      }
      await get().refreshWorkspaceTree();
    }
    syncCurrentBucketMetaToCache(get());
    if (res.removed) {
      showToast(res.branchDeleted ? "已清理独立 Git Worktree 并删除分支" : "已清理独立 Git Worktree");
    }
    return { removed: res.removed, branchDeleted: res.branchDeleted };
  }
});
