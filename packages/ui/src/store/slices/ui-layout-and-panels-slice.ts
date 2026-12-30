import {
  getEnabledModels,
  reconcileSessionReasoningEffortForModel,
  type PermissionMode,
  type ReasoningEffort,
  type ViewDensity
} from "@tracking-harness/protocol";
import {
  resolveEffectiveTheme,
  type FontSizePreset,
  type ResolvedTheme,
  type SendShortcutMode,
  type ThemePreference,
  type UpdateCheckMode
} from "../../utils/preferences.js";
import type {
  AvailableAppUpdateInfo,
  AuxPanelKind,
  ExpandedWorkbenchPane,
  ImRightPanelTab,
  FilePreviewTarget,
  HarnessStoreSlice
} from "../types.js";
import {
  countRunningBackgroundTasks,
  RIGHT_SPLIT_PANELS,
  stripRightSplitPanels,
  clearConsumedCloudVncTicketOnHide,
  isBotOrGroupSession,
  isControlCenterVncUrl,
  isSessionActiveOrAwaiting,
  hasVncTicketParam,
  stripVncTicketParam,
  buildControlCenterVncBaseUrl,
  resolveActiveSession
} from "../selectors.js";
import {
  storedPrefs,
  initialUiPrefs,
  storeRuntime
} from "../runtime-context.js";
import {
  refreshBaselineContext,
  resolveTakeoverVncUrlIfNeeded
} from "../helpers/auth-and-takeover-helpers.js";
import {
  buildScopedAssetsPatch,
  buildSessionPoolUpdatePatch,
  isUnifiedDesktopMode,
  resolveActiveConfigMode,
  resolveClientForMode,
  resolveSessionOrigin
} from "../helpers/unified-desktop.js";
import {
  applyBackgroundTaskOutputPage,
  reconcileBackgroundTasksWithLiveSnapshot
} from "../helpers/background-tasks.js";
import {
  isPlanApprovalInterrupt,
  resolveDefaultPlanTargetMode
} from "../helpers/plan-records.js";

type UiLayoutAndPanelsSliceKeys =
  | "themePreference"
  | "theme"
  | "fontSizePreset"
  | "sendShortcut"
  | "notificationsEnabled"
  | "preventSleepEnabled"
  | "preventSleepActive"
  | "updateCheckMode"
  | "appVersion"
  | "appUpdateStatus"
  | "availableAppUpdate"
  | "appUpdateProgress"
  | "appUpdateError"
  | "appUpdateLastCheckedAt"
  | "dismissedAppUpdateVersion"
  | "startupUpdateCheckedForUrl"
  | "leftSidebarOpen"
  | "rightInspectorOpen"
  | "viewDensity"
  | "openPanels"
  | "expandedWorkbenchPane"
  | "activeArtifactId"
  | "activeArtifactFile"
  | "imLibraryPreviewArtifactId"
  | "imLibraryPreviewFile"
  | "activeDiffId"
  | "activeSubagentId"
  | "activeBackgroundTaskId"
  | "activePlanId"
  | "planApprovalDraft"
  | "stoppingBackgroundTaskIds"
  | "browserPaneMode"
  | "takeoverSurface"
  | "browserAutoOpenedForTakeover"
  | "takeoverVncBaseUrl"
  | "takeoverVncConnecting"
  | "takeoverVncDisconnected"
  | "takeoverVncError"
  | "desktopVncUrl"
  | "desktopVncConnecting"
  | "desktopVncError"
  | "searchModalOpen"
  | "customizeModalOpen"
  | "customizeTargetBotId"
  | "routinesModalOpen"
  | "settingsModalOpen"
  | "settingsFocusSection"
  | "settingsFocusProjectId"
  | "sessionSortMode"
  | "worktreeCleanupModal"
  | "filePreviewTarget"
  | "toastMessage"
  | "traceRuns"
  | "traceSpansByRunId"
  | "tracePayloadsBySpanId"
  | "selectedTraceRunId"
  | "traceLoadingRunId"
  | "traceLoadingSpanId"
  | "traceStorageStats"
  | "setThemePreference"
  | "toggleTheme"
  | "setFontSizePreset"
  | "setSendShortcut"
  | "setNotificationsEnabled"
  | "setPreventSleepEnabled"
  | "setUpdateCheckMode"
  | "dismissAppUpdatePrompt"
  | "triggerStartupAppUpdateCheck"
  | "checkForAppUpdate"
  | "downloadAppUpdate"
  | "installAppUpdate"
  | "toggleLeftSidebar"
  | "toggleRightInspector"
  | "setRightInspectorOpen"
  | "setImRightPanelTab"
  | "openImRightPanelTab"
  | "openImLibraryArtifact"
  | "openImLibraryFile"
  | "setPermissionMode"
  | "setActiveModel"
  | "setSessionReasoningEffort"
  | "cycleViewDensity"
  | "setViewDensity"
  | "togglePanel"
  | "setExpandedWorkbenchPane"
  | "toggleExpandedWorkbenchPane"
  | "openBrowserPanel"
  | "setBrowserPaneMode"
  | "setTakeoverSurface"
  | "refreshTakeoverVncTicket"
  | "invalidateTakeoverVncTicket"
  | "markTakeoverVncConnected"
  | "connectSandboxDesktopVnc"
  | "disconnectSandboxDesktopVnc"
  | "openArtifact"
  | "openArtifactFile"
  | "openDiff"
  | "openSubagentPanel"
  | "closeSubagentPanel"
  | "openBackgroundTaskPanel"
  | "closeBackgroundTaskPanel"
  | "openPlanPanel"
  | "closePlanPanel"
  | "setPlanApprovalDraft"
  | "refreshBackgroundTasks"
  | "loadBackgroundTaskOutput"
  | "stopBackgroundTask"
  | "stopAllBackgroundTasks"
  | "openTracePanel"
  | "loadTraceRuns"
  | "selectTraceRun"
  | "loadTraceSpanPayload"
  | "loadTraceStorageStats"
  | "clearTracePayloads"
  | "setModalOpen"
  | "openSettings"
  | "clearSettingsFocusSection"
  | "clearSettingsFocusProjectId"
  | "setSessionSortMode"
  | "openWorktreeCleanupModal"
  | "closeWorktreeCleanupModal"
  | "openFilePreview"
  | "closeFilePreview";

export const createUiLayoutAndPanelsSlice: HarnessStoreSlice<UiLayoutAndPanelsSliceKeys> = (set, get) => ({
  themePreference: initialUiPrefs.themePreference,

  theme: initialUiPrefs.theme,

  fontSizePreset: initialUiPrefs.fontSizePreset,

  sendShortcut: initialUiPrefs.sendShortcut,

  notificationsEnabled: initialUiPrefs.notificationsEnabled,

  preventSleepEnabled: initialUiPrefs.preventSleepEnabled,

  preventSleepActive: false,

  updateCheckMode: initialUiPrefs.updateCheckMode,

  appVersion: null,

  appUpdateStatus: "idle",

  availableAppUpdate: null,

  appUpdateProgress: null,

  appUpdateError: null,

  appUpdateLastCheckedAt: null,

  dismissedAppUpdateVersion: null,

  startupUpdateCheckedForUrl: null,

  leftSidebarOpen: storedPrefs.leftSidebarOpen !== false,

  rightInspectorOpen: storedPrefs.rightInspectorOpen !== false,

  viewDensity: initialUiPrefs.viewDensity,

  openPanels: [],

  expandedWorkbenchPane: null,

  activeArtifactId: null,

  activeArtifactFile: null,

  imLibraryPreviewArtifactId: null,

  imLibraryPreviewFile: null,

  activeDiffId: null,

  activeSubagentId: null,

  activeBackgroundTaskId: null,

  activePlanId: null,

  planApprovalDraft: null,

  stoppingBackgroundTaskIds: [],

  browserPaneMode: "preview",

  takeoverSurface: "browser",

  browserAutoOpenedForTakeover: false,

  takeoverVncBaseUrl: null,

  takeoverVncConnecting: false,

  takeoverVncDisconnected: false,

  takeoverVncError: null,

  desktopVncUrl: null,

  desktopVncConnecting: false,

  desktopVncError: null,

  searchModalOpen: false,

  customizeModalOpen: false,

  customizeTargetBotId: null,

  routinesModalOpen: false,

  settingsModalOpen: false,

  settingsFocusSection: null,

  settingsFocusProjectId: null,

  sessionSortMode: initialUiPrefs.sessionSortMode,

  worktreeCleanupModal: null,

  filePreviewTarget: null,

  toastMessage: null,

  traceRuns: [],

  traceSpansByRunId: {},

  tracePayloadsBySpanId: {},

  selectedTraceRunId: null,

  traceLoadingRunId: null,

  traceLoadingSpanId: null,

  traceStorageStats: null,

  setThemePreference: (pref: ThemePreference) => {
    const resolved = resolveEffectiveTheme(pref);
    set({ themePreference: pref, theme: resolved });
  },

  toggleTheme: () =>
    set((s) => {
      const nextTheme: ResolvedTheme = s.theme === "light" ? "dark" : "light";
      return { themePreference: nextTheme, theme: nextTheme };
    }),

  setFontSizePreset: (preset: FontSizePreset) => set({ fontSizePreset: preset }),

  setSendShortcut: (mode: SendShortcutMode) => set({ sendShortcut: mode }),

  setNotificationsEnabled: (enabled: boolean) => set({ notificationsEnabled: enabled }),

  setPreventSleepEnabled: (enabled: boolean) => set({ preventSleepEnabled: enabled }),

  setUpdateCheckMode: (mode: UpdateCheckMode) => {
    set({ updateCheckMode: mode });
  },

  dismissAppUpdatePrompt: () => {
    const version = get().availableAppUpdate?.version ?? null;
    if (version) {
      set({ dismissedAppUpdateVersion: version });
    }
  },

  triggerStartupAppUpdateCheck: async () => {
    const state = get();
    const bridge = state.platformBridge;
    if (!bridge?.isDesktop || !bridge.checkForAppUpdate) {
      return;
    }
    if (state.updateCheckMode === "off") {
      return;
    }
    const targetUrl = (state.controlCenterUrl || bridge.defaultControlCenterUrl || "").trim();
    if (!targetUrl) {
      return;
    }
    if (state.startupUpdateCheckedForUrl === targetUrl) {
      return;
    }
    set({ startupUpdateCheckedForUrl: targetUrl });
    await get().checkForAppUpdate({ trigger: "startup" });
  },

  checkForAppUpdate: async (options) => {
    const trigger = options?.trigger ?? "manual";
    const state = get();
    const bridge = state.platformBridge;
    if (!bridge?.isDesktop || !bridge.checkForAppUpdate) {
      if (trigger === "manual") {
        set({
          appUpdateStatus: "error",
          appUpdateError: "当前运行环境不支持应用内检查更新。"
        });
      }
      return;
    }
    if (
      state.appUpdateStatus === "checking" ||
      state.appUpdateStatus === "downloading" ||
      state.appUpdateStatus === "installing"
    ) {
      return;
    }
    const targetUrl = (state.controlCenterUrl || bridge.defaultControlCenterUrl || "").trim();
    if (!targetUrl) {
      if (trigger === "manual") {
        set({
          appUpdateStatus: "error",
          appUpdateError: "尚未配置中控服务地址，无法检查更新。"
        });
      }
      return;
    }

    set({
      appUpdateStatus: "checking",
      appUpdateError: null,
      ...(trigger === "manual" ? { dismissedAppUpdateVersion: null } : {})
    });

    try {
      const result = await bridge.checkForAppUpdate(targetUrl);
      const checkedAt = Date.now();
      const resolvedCurrentVersion =
        result.currentVersion?.trim() || get().appVersion || bridge.appVersion || null;

      if (!result.available || !result.version?.trim()) {
        set({
          appVersion: resolvedCurrentVersion,
          appUpdateStatus: trigger === "manual" ? "up_to_date" : "idle",
          availableAppUpdate: null,
          appUpdateProgress: null,
          appUpdateError: null,
          appUpdateLastCheckedAt: checkedAt
        });
        return;
      }

      const nextInfo: AvailableAppUpdateInfo = {
        version: result.version.trim(),
        currentVersion: resolvedCurrentVersion ?? "0.0.0",
        notes: result.notes ?? null,
        pubDate: result.pubDate ?? null
      };

      if (result.alreadyDownloaded) {
        set({
          appVersion: resolvedCurrentVersion,
          appUpdateStatus: "ready",
          availableAppUpdate: nextInfo,
          appUpdateProgress: {
            version: nextInfo.version,
            downloadedBytes: 0,
            totalBytes: null,
            percent: 100,
            finished: true
          },
          appUpdateError: null,
          appUpdateLastCheckedAt: checkedAt
        });
        return;
      }

      set({
        appVersion: resolvedCurrentVersion,
        appUpdateStatus: "available",
        availableAppUpdate: nextInfo,
        appUpdateProgress: null,
        appUpdateError: null,
        appUpdateLastCheckedAt: checkedAt
      });

      if (get().updateCheckMode === "auto") {
        await get().downloadAppUpdate({ silent: trigger === "startup" });
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (trigger === "startup") {
        set({
          appUpdateStatus: get().availableAppUpdate ? get().appUpdateStatus : "idle",
          appUpdateError: null
        });
      } else {
        set({
          appUpdateStatus: "error",
          appUpdateError: msg || "检查更新失败，请稍后重试。"
        });
      }
    }
  },

  downloadAppUpdate: async (options) => {
    const silent = Boolean(options?.silent);
    const state = get();
    const bridge = state.platformBridge;
    const available = state.availableAppUpdate;
    if (!bridge?.isDesktop || !bridge.downloadAppUpdate || !available) {
      return;
    }
    if (
      state.appUpdateStatus === "downloading" ||
      state.appUpdateStatus === "installing" ||
      state.appUpdateStatus === "ready"
    ) {
      return;
    }

    set({
      appUpdateStatus: "downloading",
      appUpdateError: null,
      appUpdateProgress: {
        version: available.version,
        downloadedBytes: 0,
        totalBytes: null,
        percent: 0,
        finished: false
      }
    });

    try {
      const res = await bridge.downloadAppUpdate((progress) => {
        set({ appUpdateProgress: progress });
      });
      set({
        appUpdateStatus: "ready",
        appUpdateError: null,
        appUpdateProgress: {
          version: res.version || available.version,
          downloadedBytes: res.totalBytes,
          totalBytes: res.totalBytes,
          percent: 100,
          finished: true
        }
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      set({
        appUpdateStatus: silent ? "available" : "error",
        appUpdateError: silent ? null : msg || "下载更新包失败，请重试。"
      });
    }
  },

  installAppUpdate: async () => {
    const state = get();
    const bridge = state.platformBridge;
    if (!bridge?.isDesktop || !bridge.installAppUpdate) {
      return;
    }
    if (state.appUpdateStatus !== "ready") {
      return;
    }

    set({ appUpdateStatus: "installing", appUpdateError: null });
    try {
      await bridge.installAppUpdate();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      set({
        appUpdateStatus: "ready",
        appUpdateError: msg || "安装更新失败，请重试。"
      });

      // 更新安装前壳层已停止本地守护进程；安装失败后同步触发守护进程恢复与本机连接重建
      const latest = get();
      const latestBridge = latest.platformBridge;
      if (latestBridge?.isDesktop) {
        try {
          if (isUnifiedDesktopMode(latest)) {
            await latest.retryLocalDaemonConnection();
          } else {
            let localUrl = (
              latestBridge.localDaemonUrl ||
              latestBridge.defaultServerUrl ||
              "http://127.0.0.1:14310"
            )
              .trim()
              .replace(/\/+$/, "");
            if (latestBridge.ensureLocalDaemon) {
              const daemonCheck = await latestBridge.ensureLocalDaemon();
              if (!daemonCheck.ok) {
                return;
              }
              if (daemonCheck.url?.trim()) {
                localUrl = daemonCheck.url.trim().replace(/\/+$/, "");
              }
            }
            if (
              latest.authStatus === "authenticated" &&
              latest.executionMode === "local-daemon" &&
              localUrl
            ) {
              await get().syncLocalDaemonRuntimeContext();
              await get().init(localUrl, {
                preserveCachedState: true,
                skipEnsureLocalDaemon: true
              });
            }
          }
        } catch {
          // 忽略后台恢复异常，保留安装失败提示供用户重试
        }
      }
    }
  },

  toggleLeftSidebar: () => set((s) => ({ leftSidebarOpen: !s.leftSidebarOpen })),

  /**
   * 切换右侧检查器可见态；当 Side Chat 处于打开态时先关闭它并立即展示检查器，避免幽灵切换。
   * @author ding.shichen
   */
  toggleRightInspector: () =>
    set((s) =>
      s.sideChatOpen
        ? { sideChatOpen: false, rightInspectorOpen: true }
        : {
            rightInspectorOpen: !s.rightInspectorOpen,
            ...(s.rightInspectorOpen && s.expandedWorkbenchPane === "im-library"
              ? { expandedWorkbenchPane: null }
              : {})
          }
    ),

  setRightInspectorOpen: (open: boolean) =>
    set((s) =>
      open
        ? { rightInspectorOpen: true, sideChatOpen: false }
        : {
            rightInspectorOpen: false,
            ...(s.expandedWorkbenchPane === "im-library" ? { expandedWorkbenchPane: null } : {})
          }
    ),

  setImRightPanelTab: (tab: ImRightPanelTab) =>
    set((s) => ({
      imRightPanelTab: tab,
      ...(tab !== "library" && s.expandedWorkbenchPane === "im-library"
        ? { expandedWorkbenchPane: null }
        : {}),
      ...(tab !== "library" && s.imLibraryPreviewArtifactId !== null
        ? { imLibraryPreviewArtifactId: null }
        : {}),
      ...(tab !== "library" && s.imLibraryPreviewFile !== null
        ? { imLibraryPreviewFile: null }
        : {})
    })),

  openImRightPanelTab: (tab: ImRightPanelTab) =>
    set((s) => ({
      imRightPanelTab: tab,
      rightInspectorOpen: true,
      sideChatOpen: false,
      ...(tab !== "library" && s.expandedWorkbenchPane === "im-library"
        ? { expandedWorkbenchPane: null }
        : {}),
      ...(tab !== "library" && s.imLibraryPreviewArtifactId !== null
        ? { imLibraryPreviewArtifactId: null }
        : {}),
      ...(tab !== "library" && s.imLibraryPreviewFile !== null
        ? { imLibraryPreviewFile: null }
        : {})
    })),

  openImLibraryArtifact: (artifactId: string | null) =>
    set((s) =>
      artifactId !== null
        ? {
            imLibraryPreviewArtifactId: artifactId,
            imLibraryPreviewFile: null,
            imRightPanelTab: "library",
            rightInspectorOpen: true,
            sideChatOpen: false
          }
        : {
            ...(s.imLibraryPreviewArtifactId !== null ? { imLibraryPreviewArtifactId: null } : {}),
            ...(s.expandedWorkbenchPane === "im-library" && s.imLibraryPreviewFile === null
              ? { expandedWorkbenchPane: null }
              : {})
          }
    ),

  openImLibraryFile: (target: FilePreviewTarget | null) =>
    set((s) =>
      target !== null
        ? {
            imLibraryPreviewFile: target,
            imLibraryPreviewArtifactId: null,
            imRightPanelTab: "library",
            rightInspectorOpen: true,
            sideChatOpen: false
          }
        : {
            ...(s.imLibraryPreviewFile !== null ? { imLibraryPreviewFile: null } : {}),
            ...(s.expandedWorkbenchPane === "im-library" && s.imLibraryPreviewArtifactId === null
              ? { expandedWorkbenchPane: null }
              : {})
          }
    ),

  setPermissionMode: async (mode: PermissionMode) => {
    const { activeSessionId, client } = get();
    if (!activeSessionId) {
      set({ pendingSessionPermissionMode: mode, activePresetId: null });
      return;
    }
    const activeSess = resolveActiveSession(get());
    if (get().executionMode === "cloud" && isBotOrGroupSession(activeSess)) {
      return;
    }
    const updated = await client.call("session.updateMode", {
      sessionId: activeSessionId,
      permissionMode: mode
    });
    set((s) => ({
      activePresetId: null,
      sessions: s.sessions.map((item) => (item.id === updated.id ? updated : item))
    }));
  },

  setActiveModel: async (modelId: string) => {
    const { activeSessionId, client } = get();
    await get().updateSettings({ activeModelId: modelId });
    const targetModel = getEnabledModels(get().settings).find((m) => m.id === modelId);
    const activeSess = resolveActiveSession(get());
    if (!activeSessionId) {
      const pendingEffort = get().pendingSessionReasoningEffort;
      if (pendingEffort !== null) {
        const reconciled = reconcileSessionReasoningEffortForModel(targetModel, pendingEffort);
        if (reconciled !== pendingEffort) {
          set({ pendingSessionReasoningEffort: reconciled });
        }
      }
      return;
    }
    if (!(get().executionMode === "cloud" && isBotOrGroupSession(activeSess))) {
      const currentEffort = activeSess?.reasoningEffort;
      const reconciled =
        currentEffort !== undefined
          ? reconcileSessionReasoningEffortForModel(targetModel, currentEffort)
          : undefined;
      const shouldResetEffort =
        currentEffort !== undefined && reconciled !== currentEffort;
      const updated = await client.call("session.updateMode", {
        sessionId: activeSessionId,
        modelId,
        ...(shouldResetEffort ? { reasoningEffort: reconciled } : {})
      });
      set((s) => ({
        sessions: s.sessions.map((item) => (item.id === updated.id ? updated : item))
      }));
      await refreshBaselineContext(get, set);
    }
  },

  setSessionReasoningEffort: async (effort: ReasoningEffort | null) => {
    const { activeSessionId, client } = get();
    if (!activeSessionId) {
      set({ pendingSessionReasoningEffort: effort });
      return;
    }
    const activeSess = resolveActiveSession(get());
    if (get().executionMode === "cloud" && isBotOrGroupSession(activeSess)) {
      return;
    }
    const updated = await client.call("session.updateMode", {
      sessionId: activeSessionId,
      reasoningEffort: effort
    });
    set((s) => ({
      pendingSessionReasoningEffort: null,
      sessions: s.sessions.map((item) => (item.id === updated.id ? updated : item))
    }));
  },

  cycleViewDensity: () =>
    set((s) => ({
      viewDensity:
        s.viewDensity === "summary"
          ? "normal"
          : s.viewDensity === "normal"
            ? "verbose"
            : "summary"
    })),

  setViewDensity: (density: ViewDensity) => set({ viewDensity: density }),

  setExpandedWorkbenchPane: (pane: ExpandedWorkbenchPane | null) =>
    set({ expandedWorkbenchPane: pane }),

  toggleExpandedWorkbenchPane: (pane: ExpandedWorkbenchPane) =>
    set((s) => ({
      expandedWorkbenchPane: s.expandedWorkbenchPane === pane ? null : pane
    })),

  togglePanel: (panel: AuxPanelKind) => {
    if (isBotOrGroupSession(resolveActiveSession(get()))) {
      if (!get().openPanels.includes(panel)) {
        return;
      }
      set((s) => ({
        openPanels: s.openPanels.filter((p) => p !== panel),
        expandedWorkbenchPane: null
      }));
      return;
    }
    let shouldRefreshVncTicket = false;
    set((s) => {
      if (RIGHT_SPLIT_PANELS.has(panel)) {
        // 防御逻辑：即使因外部状态注入导致 activeArtifactId 与 openPanels 并存，单击也应立即清掉 Artifact 并展示目标面板
        const hasAnyArtifact = s.activeArtifactId !== null || s.activeArtifactFile !== null;
        const isCurrentlyVisible =
          !hasAnyArtifact && s.openPanels.includes(panel);
        const wasBrowserVisible =
          !hasAnyArtifact && s.openPanels.includes("browser");
        const isTakeoverState =
          s.pendingInterrupt?.kind === "takeover" ||
          s.activeSessionStatus === "awaiting_takeover";
        const nextPanels = isCurrentlyVisible
          ? s.openPanels.filter((p) => p !== panel)
          : [...stripRightSplitPanels(s.openPanels), panel];
        const willShowBrowser = nextPanels.includes("browser");

        if (
          panel === "browser" &&
          !isCurrentlyVisible &&
          isTakeoverState &&
          s.pendingInterrupt?.kind === "takeover" &&
          !hasVncTicketParam(s.pendingInterrupt.vncUrl) &&
          s.takeoverVncBaseUrl
        ) {
          shouldRefreshVncTicket = true;
        }

        const shouldClearExpanded =
          s.expandedWorkbenchPane === "artifact" ||
          (isCurrentlyVisible && s.expandedWorkbenchPane === panel) ||
          (!isCurrentlyVisible &&
            s.expandedWorkbenchPane !== null &&
            s.expandedWorkbenchPane !== panel &&
            s.expandedWorkbenchPane !== "terminal" &&
            s.expandedWorkbenchPane !== "file");

        const nextSubagentId =
          panel === "subagent"
            ? isCurrentlyVisible
              ? s.activeSubagentId
              : s.activeSubagentId &&
                  s.subagentRuns.some((r) => r.toolCallId === s.activeSubagentId)
                ? s.activeSubagentId
                : ([...s.subagentRuns].reverse().find((r) => r.status === "running")?.toolCallId ??
                  s.subagentRuns[s.subagentRuns.length - 1]?.toolCallId ??
                  null)
            : s.activeSubagentId;

        const nextBackgroundTaskId =
          panel === "background"
            ? isCurrentlyVisible
              ? s.activeBackgroundTaskId
              : s.activeBackgroundTaskId &&
                  s.backgroundTasks.some((t) => t.taskId === s.activeBackgroundTaskId)
                ? s.activeBackgroundTaskId
                : ([...s.backgroundTasks].reverse().find((t) => t.status === "running")?.taskId ??
                  s.backgroundTasks[s.backgroundTasks.length - 1]?.taskId ??
                  null)
            : s.activeBackgroundTaskId;

        const nextPlanId =
          panel === "plan"
            ? isCurrentlyVisible
              ? s.activePlanId
              : s.activePlanId &&
                  (s.planRecords.some((p) => p.planId === s.activePlanId) ||
                    (isPlanApprovalInterrupt(s.pendingInterrupt) &&
                      s.pendingInterrupt.interruptId === s.activePlanId))
                ? s.activePlanId
                : (isPlanApprovalInterrupt(s.pendingInterrupt)
                    ? s.pendingInterrupt.interruptId
                    : s.planRecords[s.planRecords.length - 1]?.planId ?? null)
            : s.activePlanId;

        return {
          openPanels: nextPanels,
          activeArtifactId: null,
          activeArtifactFile: null,
          ...(panel === "subagent" ? { activeSubagentId: nextSubagentId } : {}),
          ...(panel === "background" ? { activeBackgroundTaskId: nextBackgroundTaskId } : {}),
          ...(panel === "plan" ? { activePlanId: nextPlanId } : {}),
          ...(shouldClearExpanded ? { expandedWorkbenchPane: null } : {}),
          ...(isTakeoverState && wasBrowserVisible && !willShowBrowser
            ? clearConsumedCloudVncTicketOnHide(s)
            : {}),
          ...(panel === "browser" && !isTakeoverState
            ? { browserAutoOpenedForTakeover: false }
            : {})
        };
      }
      const exists = s.openPanels.includes(panel);
      const nextPanels = exists
        ? s.openPanels.filter((p) => p !== panel)
        : [...s.openPanels, panel];
      const shouldClearTerminalExpand =
        panel === "terminal" && exists && s.expandedWorkbenchPane === "terminal";
      return {
        openPanels:
          s.activeArtifactId || s.activeArtifactFile
            ? stripRightSplitPanels(nextPanels)
            : nextPanels,
        activeArtifactId: s.activeArtifactId,
        activeArtifactFile: s.activeArtifactFile,
        ...(shouldClearTerminalExpand ? { expandedWorkbenchPane: null } : {})
      };
    });
    if (shouldRefreshVncTicket) {
      void get().refreshTakeoverVncTicket();
    }
  },

  /**
   * 打开内置浏览器 / 人工接管面板，并同步切换浏览器或沙箱桌面视图。
   * @author ding.shichen
   */
  openBrowserPanel: (mode = "preview", options) => {
    if (isBotOrGroupSession(resolveActiveSession(get()))) {
      return;
    }
    let shouldRefreshVncTicket = false;
    set((s) => {
      const wasVisible =
        s.activeArtifactId === null &&
        s.activeArtifactFile === null &&
        s.openPanels.includes("browser");
      const isTakeover =
        s.pendingInterrupt?.kind === "takeover" ||
        s.activeSessionStatus === "awaiting_takeover" ||
        Boolean(options?.autoForTakeover);
      const nextSurface: "browser" | "desktop" = mode === "desktop" ? "desktop" : "browser";
      const nextPaneMode: "preview" | "desktop" = mode === "desktop" ? "desktop" : "preview";
      if (
        isTakeover &&
        s.pendingInterrupt?.kind === "takeover" &&
        !hasVncTicketParam(s.pendingInterrupt.vncUrl) &&
        s.takeoverVncBaseUrl
      ) {
        shouldRefreshVncTicket = true;
      }
      return {
        openPanels: [...stripRightSplitPanels(s.openPanels), "browser"],
        activeArtifactId: null,
        activeArtifactFile: null,
        ...(s.expandedWorkbenchPane !== null && s.expandedWorkbenchPane !== "browser"
          ? { expandedWorkbenchPane: null }
          : {}),
        browserAutoOpenedForTakeover: isTakeover
          ? s.browserAutoOpenedForTakeover || !wasVisible
          : false,
        ...(isTakeover
          ? { takeoverSurface: nextSurface }
          : { browserPaneMode: nextPaneMode })
      };
    });
    if (shouldRefreshVncTicket) {
      void get().refreshTakeoverVncTicket();
    }
  },

  setBrowserPaneMode: (mode: "preview" | "desktop") => set({ browserPaneMode: mode }),

  setTakeoverSurface: (surface: "browser" | "desktop") => set({ takeoverSurface: surface }),

  /**
   * 为当前 Human Takeover 中断重新向中控申请一次性 VNC 票据并写回安全连接地址。
   * @author ding.shichen
   */
  refreshTakeoverVncTicket: async () => {
    const { pendingInterrupt, takeoverVncConnecting } = get();
    if (takeoverVncConnecting || pendingInterrupt?.kind !== "takeover") {
      return null;
    }
    const strippedInterrupt = isControlCenterVncUrl(pendingInterrupt.vncUrl)
      ? {
          ...pendingInterrupt,
          vncUrl: stripVncTicketParam(pendingInterrupt.vncUrl) ?? undefined
        }
      : pendingInterrupt;
    if (strippedInterrupt !== pendingInterrupt) {
      set({
        pendingInterrupt: strippedInterrupt,
        takeoverVncBaseUrl:
          strippedInterrupt.vncUrl ?? get().takeoverVncBaseUrl,
        takeoverVncDisconnected: false,
        takeoverVncError: null
      });
    }
    return resolveTakeoverVncUrlIfNeeded(get, set, strippedInterrupt);
  },

  /**
   * VNC 连接断开或票据失效时，立即清除带有已消费一次性票据的 URL，防止匿名复用或使用失效凭据。
   * @author ding.shichen
   */
  invalidateTakeoverVncTicket: (reason?: string) =>
    set((s) => {
      const nextBaseUrl =
        s.takeoverVncBaseUrl ??
        (s.pendingInterrupt?.kind === "takeover" && isControlCenterVncUrl(s.pendingInterrupt.vncUrl)
          ? stripVncTicketParam(s.pendingInterrupt.vncUrl)
          : null) ??
        (isControlCenterVncUrl(s.desktopVncUrl)
          ? stripVncTicketParam(s.desktopVncUrl)
          : null);
      return {
        takeoverVncBaseUrl: nextBaseUrl,
        takeoverVncConnecting: false,
        takeoverVncDisconnected: true,
        takeoverVncError: reason?.trim() || null,
        ...(s.pendingInterrupt?.kind === "takeover" &&
        isControlCenterVncUrl(s.pendingInterrupt.vncUrl)
          ? {
              pendingInterrupt: { ...s.pendingInterrupt, vncUrl: undefined }
            }
          : {}),
        ...(isControlCenterVncUrl(s.desktopVncUrl) ? { desktopVncUrl: null } : {})
      };
    }),

  markTakeoverVncConnected: () =>
    set({
      takeoverVncConnecting: false,
      takeoverVncDisconnected: false,
      takeoverVncError: null
    }),

  /**
   * 主动向中控申请一次性 VNC 票据或读取本地守护进程健康端点以连接沙箱桌面。
   * @author ding.shichen
   */
  connectSandboxDesktopVnc: async () => {
    const {
      authStatus,
      activeWorkspaceId,
      activeSessionId,
      executionMode,
      controlCenterClient,
      controlCenterUrl,
      client,
      environment,
      desktopVncConnecting
    } = get();
    if (desktopVncConnecting) {
      return get().desktopVncUrl;
    }
    set({ desktopVncConnecting: true, desktopVncError: null });
    const targetSessionId = activeSessionId?.trim() || null;
    const vncTargetId = targetSessionId || activeWorkspaceId || null;
    try {
      if (
        authStatus === "authenticated" &&
        vncTargetId &&
        controlCenterClient.getAccessToken()
      ) {
        const { ticket } = await controlCenterClient.createWsTicket(
          "vnc",
          targetSessionId ? undefined : activeWorkspaceId,
          targetSessionId ?? undefined
        );
        const baseVncUrl = buildControlCenterVncBaseUrl(
          controlCenterUrl,
          client.getBaseUrl(),
          vncTargetId
        );
        const url = `${baseVncUrl}?ticket=${encodeURIComponent(ticket)}`;
        set({
          desktopVncUrl: url,
          desktopVncConnecting: false,
          desktopVncError: null,
          takeoverVncBaseUrl: baseVncUrl,
          takeoverVncDisconnected: false,
          takeoverVncError: null
        });
        return url;
      }

      if (executionMode === "cloud" || vncTargetId) {
        const msg = "未获取到有效中控凭证，无法申请安全 VNC 连接票据。";
        set({ desktopVncConnecting: false, desktopVncError: msg });
        return null;
      }

      const baseUrl = client.getBaseUrl().trim().replace(/\/+$/, "");
      if (baseUrl && typeof fetch === "function") {
        const res = await fetch(`${baseUrl}/health`);
        if (res.ok) {
          const health = (await res.json()) as { vncEndpoint?: string };
          if (typeof health.vncEndpoint === "string" && health.vncEndpoint.trim()) {
            const url = health.vncEndpoint.trim();
            set({ desktopVncUrl: url, desktopVncConnecting: false, desktopVncError: null });
            return url;
          }
        }
      }

      const msg = environment?.vncAvailable
        ? "当前未能获取到远程桌面连接地址，请稍后重试。"
        : "当前运行环境未启用远程桌面。";
      set({ desktopVncConnecting: false, desktopVncError: msg });
      return null;
    } catch (err) {
      const msg = err instanceof Error ? err.message : "连接远程桌面失败，请重试。";
      set({ desktopVncConnecting: false, desktopVncError: msg });
      return null;
    }
  },

  disconnectSandboxDesktopVnc: () =>
    set({
      desktopVncUrl: null,
      desktopVncConnecting: false,
      desktopVncError: null
    }),

  openArtifact: (artifactId: string | null) =>
    set((s) => {
      if (artifactId !== null && isBotOrGroupSession(resolveActiveSession(s))) {
        return {};
      }
      const wasBrowserVisible =
        s.activeArtifactId === null &&
        s.activeArtifactFile === null &&
        s.openPanels.includes("browser");
      const isTakeoverState =
        s.pendingInterrupt?.kind === "takeover" ||
        s.activeSessionStatus === "awaiting_takeover";
      const shouldClearExpanded =
        artifactId === null
          ? s.expandedWorkbenchPane === "artifact"
          : s.expandedWorkbenchPane !== null && s.expandedWorkbenchPane !== "artifact";
      return {
        activeArtifactId: artifactId,
        activeArtifactFile: null,
        openPanels: artifactId ? stripRightSplitPanels(s.openPanels) : s.openPanels,
        ...(shouldClearExpanded ? { expandedWorkbenchPane: null } : {}),
        ...(artifactId && wasBrowserVisible && isTakeoverState
          ? clearConsumedCloudVncTicketOnHide(s)
          : {})
      };
    }),

  openArtifactFile: (target: FilePreviewTarget | null) => {
    const curState = get();
    if (target !== null && isBotOrGroupSession(resolveActiveSession(curState))) {
      curState.openImLibraryFile(target);
      return;
    }
    set((s) => {
      const wasBrowserVisible =
        s.activeArtifactId === null &&
        s.activeArtifactFile === null &&
        s.openPanels.includes("browser");
      const isTakeoverState =
        s.pendingInterrupt?.kind === "takeover" ||
        s.activeSessionStatus === "awaiting_takeover";
      const shouldClearExpanded =
        target === null
          ? s.expandedWorkbenchPane === "artifact"
          : s.expandedWorkbenchPane !== null && s.expandedWorkbenchPane !== "artifact";
      return {
        activeArtifactId: null,
        activeArtifactFile: target,
        openPanels: target ? stripRightSplitPanels(s.openPanels) : s.openPanels,
        ...(shouldClearExpanded ? { expandedWorkbenchPane: null } : {}),
        ...(target && wasBrowserVisible && isTakeoverState
          ? clearConsumedCloudVncTicketOnHide(s)
          : {})
      };
    });
  },

  openDiff: (diffId: string | null) =>
    set((s) => {
      if (diffId !== null && isBotOrGroupSession(resolveActiveSession(s))) {
        return {};
      }
      const wasBrowserVisible =
        s.activeArtifactId === null &&
        s.activeArtifactFile === null &&
        s.openPanels.includes("browser");
      const isTakeoverState =
        s.pendingInterrupt?.kind === "takeover" ||
        s.activeSessionStatus === "awaiting_takeover";
      const shouldClearExpanded =
        diffId === null
          ? s.expandedWorkbenchPane === "diff"
          : s.expandedWorkbenchPane !== null && s.expandedWorkbenchPane !== "diff";
      return {
        activeDiffId: diffId,
        activeArtifactId: diffId ? null : s.activeArtifactId,
        activeArtifactFile: diffId ? null : s.activeArtifactFile,
        ...(shouldClearExpanded ? { expandedWorkbenchPane: null } : {}),
        openPanels: diffId
          ? [...stripRightSplitPanels(s.openPanels), "diff"]
          : s.openPanels.filter((p) => p !== "diff"),
        ...(diffId && wasBrowserVisible && isTakeoverState
          ? clearConsumedCloudVncTicketOnHide(s)
          : {})
      };
    }),

  openSubagentPanel: (toolCallId: string) =>
    set((s) => {
      if (isBotOrGroupSession(resolveActiveSession(s))) {
        return {};
      }
      const wasBrowserVisible =
        s.activeArtifactId === null &&
        s.activeArtifactFile === null &&
        s.openPanels.includes("browser");
      const isTakeoverState =
        s.pendingInterrupt?.kind === "takeover" ||
        s.activeSessionStatus === "awaiting_takeover";
      const shouldClearExpanded =
        s.expandedWorkbenchPane !== null && s.expandedWorkbenchPane !== "subagent";
      return {
        activeSubagentId: toolCallId,
        activeArtifactId: null,
        activeArtifactFile: null,
        ...(shouldClearExpanded ? { expandedWorkbenchPane: null } : {}),
        openPanels: [...stripRightSplitPanels(s.openPanels), "subagent"],
        ...(wasBrowserVisible && isTakeoverState
          ? clearConsumedCloudVncTicketOnHide(s)
          : {})
      };
    }),

  closeSubagentPanel: () =>
    set((s) => ({
      activeSubagentId: null,
      openPanels: s.openPanels.filter((p) => p !== "subagent"),
      ...(s.expandedWorkbenchPane === "subagent" ? { expandedWorkbenchPane: null } : {})
    })),

  openBackgroundTaskPanel: (taskId?: string) =>
    set((s) => {
      if (isBotOrGroupSession(resolveActiveSession(s))) {
        return {};
      }
      const wasBrowserVisible =
        s.activeArtifactId === null &&
        s.activeArtifactFile === null &&
        s.openPanels.includes("browser");
      const isTakeoverState =
        s.pendingInterrupt?.kind === "takeover" ||
        s.activeSessionStatus === "awaiting_takeover";
      const shouldClearExpanded =
        s.expandedWorkbenchPane !== null && s.expandedWorkbenchPane !== "background";
      const resolvedTaskId =
        taskId ??
        (s.activeBackgroundTaskId &&
        s.backgroundTasks.some((t) => t.taskId === s.activeBackgroundTaskId)
          ? s.activeBackgroundTaskId
          : ([...s.backgroundTasks].reverse().find((t) => t.status === "running")?.taskId ??
            s.backgroundTasks[s.backgroundTasks.length - 1]?.taskId ??
            null));
      return {
        activeBackgroundTaskId: resolvedTaskId,
        activeArtifactId: null,
        activeArtifactFile: null,
        ...(shouldClearExpanded ? { expandedWorkbenchPane: null } : {}),
        openPanels: [...stripRightSplitPanels(s.openPanels), "background"],
        ...(wasBrowserVisible && isTakeoverState
          ? clearConsumedCloudVncTicketOnHide(s)
          : {})
      };
    }),

  closeBackgroundTaskPanel: () =>
    set((s) => ({
      activeBackgroundTaskId: null,
      openPanels: s.openPanels.filter((p) => p !== "background"),
      ...(s.expandedWorkbenchPane === "background" ? { expandedWorkbenchPane: null } : {})
    })),

  openPlanPanel: (planId?: string) =>
    set((s) => {
      if (isBotOrGroupSession(resolveActiveSession(s))) {
        return {};
      }
      const wasBrowserVisible =
        s.activeArtifactId === null &&
        s.activeArtifactFile === null &&
        s.openPanels.includes("browser");
      const isTakeoverState =
        s.pendingInterrupt?.kind === "takeover" ||
        s.activeSessionStatus === "awaiting_takeover";
      const shouldClearExpanded =
        s.expandedWorkbenchPane !== null && s.expandedWorkbenchPane !== "plan";
      const pendingPlanId = isPlanApprovalInterrupt(s.pendingInterrupt)
        ? s.pendingInterrupt.interruptId
        : null;
      const resolvedPlanId =
        planId ??
        pendingPlanId ??
        (s.activePlanId && s.planRecords.some((p) => p.planId === s.activePlanId)
          ? s.activePlanId
          : (s.planRecords[s.planRecords.length - 1]?.planId ?? null));
      return {
        activePlanId: resolvedPlanId,
        activeArtifactId: null,
        activeArtifactFile: null,
        ...(shouldClearExpanded ? { expandedWorkbenchPane: null } : {}),
        openPanels: [...stripRightSplitPanels(s.openPanels), "plan"],
        ...(wasBrowserVisible && isTakeoverState
          ? clearConsumedCloudVncTicketOnHide(s)
          : {})
      };
    }),

  closePlanPanel: () =>
    set((s) => ({
      activePlanId: null,
      openPanels: s.openPanels.filter((p) => p !== "plan"),
      ...(s.expandedWorkbenchPane === "plan" ? { expandedWorkbenchPane: null } : {})
    })),

  setPlanApprovalDraft: (draft) =>
    set((s) => {
      const fallbackMode =
        isPlanApprovalInterrupt(s.pendingInterrupt) &&
        s.pendingInterrupt.interruptId === draft.interruptId
          ? resolveDefaultPlanTargetMode(s.pendingInterrupt)
          : "auto";
      const base =
        s.planApprovalDraft && s.planApprovalDraft.interruptId === draft.interruptId
          ? s.planApprovalDraft
          : {
              interruptId: draft.interruptId,
              selectedMode: fallbackMode,
              feedback: ""
            };
      return {
        planApprovalDraft: {
          interruptId: draft.interruptId,
          selectedMode: draft.selectedMode ?? base.selectedMode,
          feedback: draft.feedback ?? base.feedback
        }
      };
    }),

  refreshBackgroundTasks: async (sessionId?: string) => {
    const targetSessionId = sessionId ?? get().activeSessionId;
    if (!targetSessionId) return;
    if (isBotOrGroupSession(resolveActiveSession(get()))) return;
    try {
      const liveRecords = await get().client.call("backgroundTask.list", {
        sessionId: targetSessionId
      });
      if (get().activeSessionId !== targetSessionId) return;
      set((s) => {
        const nextTasks = reconcileBackgroundTasksWithLiveSnapshot(s.backgroundTasks, liveRecords);
        const runningCount = countRunningBackgroundTasks(nextTasks);
        return {
          backgroundTasks: nextTasks,
          ...(s.activeEphemeralSession?.id === targetSessionId
            ? {
                activeEphemeralSession: {
                  ...s.activeEphemeralSession,
                  runningBackgroundTaskCount: runningCount
                }
              }
            : {}),
          ...buildSessionPoolUpdatePatch(s, resolveSessionOrigin(s, targetSessionId), (list) =>
            list.map((item) =>
              item.id === targetSessionId
                ? { ...item, runningBackgroundTaskCount: runningCount }
                : item
            )
          ),
          activeCloudSessions:
            runningCount === 0 && !isSessionActiveOrAwaiting(s.activeSessionStatus)
              ? s.activeCloudSessions.filter((entry) => entry.session.id !== targetSessionId)
              : s.activeCloudSessions.map((entry) =>
                  entry.session.id === targetSessionId
                    ? {
                        ...entry,
                        session: {
                          ...entry.session,
                          runningBackgroundTaskCount: runningCount
                        }
                      }
                    : entry
                )
        };
      });
    } catch {
      // 忽略旧版服务端或离线态查询失败，保留事件流回放结果
    }
  },

  loadBackgroundTaskOutput: async (taskId, options) => {
    const targetSessionId = get().activeSessionId;
    if (!targetSessionId || !taskId) return null;
    set((s) => ({
      backgroundTasks: s.backgroundTasks.map((t) =>
        t.taskId === taskId ? { ...t, loadingOutput: true, outputError: null } : t
      )
    }));
    try {
      const page = await get().client.call("backgroundTask.readOutput", {
        sessionId: targetSessionId,
        taskId,
        ...(options?.offsetChars !== undefined ? { offsetChars: options.offsetChars } : {}),
        ...(options?.limitChars !== undefined ? { limitChars: options.limitChars } : {}),
        ...(options?.tailChars !== undefined ? { tailChars: options.tailChars } : {})
      });
      if (get().activeSessionId !== targetSessionId) return page;
      set((s) => ({
        backgroundTasks: applyBackgroundTaskOutputPage(
          s.backgroundTasks,
          page,
          options?.append ? "append" : "replace"
        )
      }));
      return page;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (get().activeSessionId === targetSessionId) {
        set((s) => ({
          backgroundTasks: s.backgroundTasks.map((t) =>
            t.taskId === taskId ? { ...t, loadingOutput: false, outputError: msg } : t
          )
        }));
      }
      return null;
    }
  },

  stopBackgroundTask: async (taskId: string) => {
    const targetSessionId = get().activeSessionId;
    if (!targetSessionId || !taskId) return false;
    if (get().stoppingBackgroundTaskIds.includes(taskId)) return false;
    set((s) => ({
      stoppingBackgroundTaskIds: [...s.stoppingBackgroundTaskIds, taskId]
    }));
    try {
      const res = await get().client.call("backgroundTask.stop", {
        sessionId: targetSessionId,
        taskId
      });
      if (get().activeSessionId === targetSessionId && res.task) {
        set((s) => {
          const nextTasks = s.backgroundTasks.map((t) =>
            t.taskId === taskId ? { ...t, ...res.task } : t
          );
          const runningCount = countRunningBackgroundTasks(nextTasks);
          return {
            backgroundTasks: nextTasks,
            ...(s.activeEphemeralSession?.id === targetSessionId
              ? {
                  activeEphemeralSession: {
                    ...s.activeEphemeralSession,
                    runningBackgroundTaskCount: runningCount
                  }
                }
              : {}),
            ...buildSessionPoolUpdatePatch(s, resolveSessionOrigin(s, targetSessionId), (list) =>
              list.map((item) =>
                item.id === targetSessionId
                  ? { ...item, runningBackgroundTaskCount: runningCount }
                  : item
              )
            ),
            activeCloudSessions:
              runningCount === 0 && !isSessionActiveOrAwaiting(s.activeSessionStatus)
                ? s.activeCloudSessions.filter((entry) => entry.session.id !== targetSessionId)
                : s.activeCloudSessions.map((entry) =>
                    entry.session.id === targetSessionId
                      ? {
                          ...entry,
                          session: {
                            ...entry.session,
                            runningBackgroundTaskCount: runningCount
                          }
                        }
                      : entry
                  )
          };
        });
      }
      if (res.stopped) {
        get().showToast("已停止后台任务");
      }
      return res.stopped;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      get().showToast(`停止后台任务失败：${msg}`);
      return false;
    } finally {
      set((s) => ({
        stoppingBackgroundTaskIds: s.stoppingBackgroundTaskIds.filter((id) => id !== taskId)
      }));
    }
  },

  stopAllBackgroundTasks: async () => {
    const targetSessionId = get().activeSessionId;
    if (!targetSessionId) return 0;
    const runningIds = get()
      .backgroundTasks.filter((t) => t.status === "running")
      .map((t) => t.taskId);
    if (runningIds.length === 0) return 0;
    set((s) => ({
      stoppingBackgroundTaskIds: Array.from(new Set([...s.stoppingBackgroundTaskIds, ...runningIds]))
    }));
    try {
      const res = await get().client.call("backgroundTask.stopAll", {
        sessionId: targetSessionId
      });
      if (res.stoppedCount > 0) {
        get().showToast(`已停止 ${res.stoppedCount} 个后台任务`);
        void get().refreshBackgroundTasks(targetSessionId);
      }
      return res.stoppedCount;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      get().showToast(`停止后台任务失败：${msg}`);
      return 0;
    } finally {
      const removeSet = new Set(runningIds);
      set((s) => ({
        stoppingBackgroundTaskIds: s.stoppingBackgroundTaskIds.filter((id) => !removeSet.has(id))
      }));
    }
  },

  openTracePanel: async (runId?: string) => {
    if (isBotOrGroupSession(resolveActiveSession(get()))) {
      return;
    }
    const activeSessionId = get().activeSessionId;
    set((s) => ({
      activeArtifactId: null,
      activeArtifactFile: null,
      ...(s.expandedWorkbenchPane !== null && s.expandedWorkbenchPane !== "trace"
        ? { expandedWorkbenchPane: null }
        : {}),
      openPanels: [...stripRightSplitPanels(s.openPanels), "trace"],
      ...(runId ? { selectedTraceRunId: runId } : {})
    }));
    if (!activeSessionId) return;
    await get().loadTraceRuns(activeSessionId);
    const targetRunId = runId ?? get().selectedTraceRunId ?? get().traceRuns[0]?.runId;
    if (targetRunId) {
      await get().selectTraceRun(targetRunId);
    }
  },

  loadTraceRuns: async (sessionId?: string) => {
    const targetSessionId = sessionId ?? get().activeSessionId;
    if (!targetSessionId) return;
    try {
      const res = await get().client.call("trace.listRuns", { sessionId: targetSessionId });
      if (get().activeSessionId !== targetSessionId) return;
      set((s) => {
        const merged = [...res.runs];
        for (const existing of s.traceRuns) {
          if (existing.sessionId === targetSessionId && !merged.some((r) => r.runId === existing.runId)) {
            merged.push(existing);
          }
        }
        merged.sort((a, b) => b.startedAt.localeCompare(a.startedAt));
        const nextSelected =
          s.selectedTraceRunId && merged.some((r) => r.runId === s.selectedTraceRunId)
            ? s.selectedTraceRunId
            : (merged[0]?.runId ?? null);
        return {
          traceRuns: merged,
          selectedTraceRunId: nextSelected
        };
      });
    } catch {
      // 兼容不支持 trace RPC 的旧守护进程或简化测试环境
    }
  },

  selectTraceRun: async (runId: string) => {
    const activeSessionId = get().activeSessionId;
    set({ selectedTraceRunId: runId });
    if (!activeSessionId) return;
    set({ traceLoadingRunId: runId });
    try {
      const detail = await get().client.call("trace.getRun", {
        sessionId: activeSessionId,
        runId
      });
      if (get().activeSessionId !== activeSessionId) return;
      set((s) => ({
        traceRuns: [
          detail.run,
          ...s.traceRuns.filter((r) => r.runId !== detail.run.runId)
        ].sort((a, b) => b.startedAt.localeCompare(a.startedAt)),
        traceSpansByRunId: {
          ...s.traceSpansByRunId,
          [detail.run.runId]: detail.spans
        },
        traceLoadingRunId: s.traceLoadingRunId === runId ? null : s.traceLoadingRunId
      }));
    } catch {
      set((s) => ({
        traceLoadingRunId: s.traceLoadingRunId === runId ? null : s.traceLoadingRunId
      }));
    }
  },

  loadTraceSpanPayload: async (spanId: string) => {
    const cached = get().tracePayloadsBySpanId;
    if (Object.prototype.hasOwnProperty.call(cached, spanId)) {
      return cached[spanId] ?? null;
    }
    const activeSessionId = get().activeSessionId;
    if (!activeSessionId) return null;
    set({ traceLoadingSpanId: spanId });
    try {
      const res = await get().client.call("trace.getSpanPayload", {
        sessionId: activeSessionId,
        spanId
      });
      set((s) => ({
        tracePayloadsBySpanId: {
          ...s.tracePayloadsBySpanId,
          [spanId]: res.payload
        },
        traceLoadingSpanId: s.traceLoadingSpanId === spanId ? null : s.traceLoadingSpanId
      }));
      return res.payload;
    } catch {
      set((s) => ({
        traceLoadingSpanId: s.traceLoadingSpanId === spanId ? null : s.traceLoadingSpanId
      }));
      return null;
    }
  },

  loadTraceStorageStats: async () => {
    try {
      const targetMode = resolveActiveConfigMode(get());
      const client = resolveClientForMode(get(), targetMode);
      const stats = await client.call("trace.stats", {});
      set({ traceStorageStats: stats });
    } catch {
      // 忽略不支持 trace.stats 的旧守护进程
    }
  },

  clearTracePayloads: async () => {
    const targetMode = resolveActiveConfigMode(get());
    const client = resolveClientForMode(get(), targetMode);
    const res = await client.call("trace.clearPayloads", {});
    set({ tracePayloadsBySpanId: {} });
    await get().loadTraceStorageStats();
    const activeRun = get().selectedTraceRunId;
    if (activeRun) {
      await get().selectTraceRun(activeRun);
    }
    const clearedMb = (res.freedBytes / (1024 * 1024)).toFixed(2);
    get().showToast(
      res.clearedSpans > 0
        ? `已清理 ${res.clearedSpans} 条详细追踪记录，释放 ${clearedMb} MB 空间`
        : "当前没有可清理的详细追踪记录"
    );
  },

  setModalOpen: (modal, open) => {
    if (open && modal !== "sideChat") {
      if (storeRuntime.toastTimer) {
        clearTimeout(storeRuntime.toastTimer);
        storeRuntime.toastTimer = null;
      }
    }
    switch (modal) {
      case "sideChat":
        if (open && isBotOrGroupSession(resolveActiveSession(get()))) {
          return;
        }
        set({
          sideChatOpen: open,
          ...(open ? {} : { sideChatModelWarning: false })
        });
        break;
      case "search":
        set({ searchModalOpen: open, ...(open ? { toastMessage: null } : {}) });
        break;
      case "customize":
        set((s) => ({
          customizeModalOpen: open,
          customizeTargetBotId: null,
          ...(open && isUnifiedDesktopMode(s) ? { configTargetMode: "local-daemon" as const } : {}),
          ...(open ? { toastMessage: null } : {})
        }));
        break;
      case "routines": {
        const unified = isUnifiedDesktopMode(get());
        set({
          routinesModalOpen: open,
          ...(open && unified ? { configTargetMode: "local-daemon" as const } : {}),
          ...(open ? { toastMessage: null } : {})
        });
        const stateAfter = get();
        const targetMode = unified ? "local-daemon" : stateAfter.executionMode;
        const targetConnected = unified
          ? targetMode === "cloud"
            ? stateAfter.cloudConnected
            : stateAfter.localConnected
          : stateAfter.connected;
        const targetClient = unified
          ? resolveClientForMode(stateAfter, targetMode)
          : stateAfter.client;
        if (open && targetConnected) {
          void targetClient
            .call("routine.list")
            .then((routines) => {
              if (Array.isArray(routines)) {
                set((s) => buildScopedAssetsPatch(s, targetMode, { routines }));
              }
            })
            .catch(() => {});
        }
        break;
      }
      case "settings": {
        const unified = isUnifiedDesktopMode(get());
        set({
          settingsModalOpen: open,
          settingsFocusSection: null,
          settingsFocusProjectId: null,
          ...(open && unified ? { configTargetMode: "local-daemon" as const } : {}),
          ...(open ? { toastMessage: null } : {})
        });
        const stateAfter = get();
        const canRefresh = unified ? stateAfter.localConnected : stateAfter.connected;
        if (open && canRefresh) {
          void get().refreshSettings();
        }
        break;
      }
    }
  },

  openSettings: (section, options) => {
    if (storeRuntime.toastTimer) {
      clearTimeout(storeRuntime.toastTimer);
      storeRuntime.toastTimer = null;
    }
    const unified = isUnifiedDesktopMode(get());
    set({
      settingsModalOpen: true,
      settingsFocusSection: section ?? null,
      settingsFocusProjectId: options?.projectId ?? null,
      ...(unified ? { configTargetMode: "local-daemon" as const } : {}),
      toastMessage: null
    });
    const stateAfter = get();
    if (unified ? stateAfter.localConnected : stateAfter.connected) {
      void get().refreshSettings();
      if (section === "projects") {
        void get().refreshProjects();
      }
    }
  },

  clearSettingsFocusSection: () => set({ settingsFocusSection: null }),

  clearSettingsFocusProjectId: () => set({ settingsFocusProjectId: null }),

  setSessionSortMode: (mode) => set({ sessionSortMode: mode }),

  openWorktreeCleanupModal: (session, mode) =>
    set({ worktreeCleanupModal: { session, mode } }),

  closeWorktreeCleanupModal: () => set({ worktreeCleanupModal: null }),

  openFilePreview: (target) => {
    const state = get();
    if (
      state.executionMode === "cloud" &&
      isBotOrGroupSession(resolveActiveSession(state))
    ) {
      set({
        imLibraryPreviewFile: target,
        imLibraryPreviewArtifactId: null,
        imRightPanelTab: "library",
        rightInspectorOpen: true,
        sideChatOpen: false,
        ...(state.expandedWorkbenchPane !== null && state.expandedWorkbenchPane !== "im-library"
          ? { expandedWorkbenchPane: null }
          : {})
      });
      return;
    }
    set((s) => ({
      filePreviewTarget: target,
      ...(s.expandedWorkbenchPane !== null && s.expandedWorkbenchPane !== "file"
        ? { expandedWorkbenchPane: null }
        : {})
    }));
  },

  closeFilePreview: () =>
    set((s) => ({
      filePreviewTarget: null,
      ...(s.expandedWorkbenchPane === "file" ? { expandedWorkbenchPane: null } : {})
    }))
});
