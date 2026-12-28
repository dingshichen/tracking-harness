import type {
  SessionSummary
} from "@tracking-harness/protocol";
import type {
  IPlatformBridge
} from "../bridge/platform-bridge.js";
import {
  applyFontScaleToDocument,
  applyThemeToDocument,
  parseInitialUiPrefs,
  readStoredUiPrefs
} from "../utils/preferences.js";
import type {
  HarnessUiState,
  UiChatMessage
} from "./types.js";

export const FILE_MUTATING_TOOLS = new Set([
  "write_file",
  "edit_file",
  "delete",
  "delete_file",
  "move_file",
  "copy_file",
  "execute"
]);

export const storedPrefs = readStoredUiPrefs();
export const initialUiPrefs = parseInitialUiPrefs(storedPrefs);
// 模块加载即同步应用主题与正文字号，避免首屏闪烁
applyThemeToDocument(initialUiPrefs.theme);
applyFontScaleToDocument(initialUiPrefs.fontSizePreset);

export const storeRuntime = {
  activeUnsub: null as (() => void) | null,
  toastTimer: null as ReturnType<typeof setTimeout> | null,
  toastSeq: 0,
  toastRemainingMs: 0,
  toastStartedAtMs: 0,
  toastPaused: false,
  insertionSeq: 0,
  inlineCommentSeq: 0,
  inFlightInit: null as { serverUrl: string; seq: number; promise: Promise<void> } | null,
  initSeq: 0,
  inFlightBootstrap: null as { bridge: IPlatformBridge; seq: number; promise: Promise<void> } | null,
  inFlightLocalRuntimeSync: null as Promise<void> | null,
  bootstrapSeq: 0,
  activeSsoFlowSeq: 0,
  activeBrowserPopupCleanup: null as (() => void) | null,
  selectSessionSeq: 0,
  sessionActionSeq: 0,
  accountUsageReqSeq: 0,
  accountUsageDetailsReqSeq: 0,
  heatmapDateLogsSeq: 0,
  serverEpoch: 0,
  switchExecutionModeSeq: 0,
  workspacePrefSeq: 0,
  workspaceMountSeq: 0,
  cloudBotRefreshSeq: 0,
  deletingBotIds: new Set<string>(),
  deletedBotIds: new Set<string>(),
  dispatchedChatNotificationKeys: new Set<string>(),
  activeInitTracking: null as {
    seq: number;
    epoch: number;
    created: Map<string, SessionSummary>;
    deleted: Set<string>;
  } | null,
  draftMaterializeSeq: 0,
  inFlightMaterialize: null as {
    epoch: number;
    draftSeq: number;
    promise: Promise<string | null>;
  } | null,
  optimisticMsgSeq: 0,
  inFlightOptimisticTurn: null as {
    epoch: number;
    targetSessionId: string | null;
    userMsg: UiChatMessage;
    astMsg: UiChatMessage;
  } | null,
  sideChatReqSeq: 0,
  searchLocateSeq: 0,
  highlightMessageTimer: null as ReturnType<typeof setTimeout> | null,
  workspaceTreeTimer: null as ReturnType<typeof setTimeout> | null,
  syncingTerminalSessions: new Set<string>(),
  notifiedInterruptForRun: new Map<string, string>(),
  lastSleepBridge: null as IPlatformBridge | null,
  lastSleepActive: false,

  clearActiveSubscription(): void {
    this.activeUnsub?.();
    this.activeUnsub = null;
  },

  markChatNotificationDispatched(dedupeKey: string): boolean {
    if (!dedupeKey || this.dispatchedChatNotificationKeys.has(dedupeKey)) return false;
    this.dispatchedChatNotificationKeys.add(dedupeKey);
    if (this.dispatchedChatNotificationKeys.size > 500) {
      const oldest = this.dispatchedChatNotificationKeys.values().next().value;
      if (typeof oldest === "string") {
        this.dispatchedChatNotificationKeys.delete(oldest);
      }
    }
    return true;
  }
};

export function scheduleWorkspaceTreeRefresh(get: () => HarnessUiState, delayMs = 120): void {
  if (storeRuntime.workspaceTreeTimer) {
    clearTimeout(storeRuntime.workspaceTreeTimer);
  }
  storeRuntime.workspaceTreeTimer = setTimeout(() => {
    storeRuntime.workspaceTreeTimer = null;
    void get().refreshWorkspaceTree();
  }, delayMs);
}

export function syncDesktopPreventSleep(
  state: HarnessUiState,
  set: (partial: Partial<HarnessUiState>) => void
): void {
  const bridge = state.platformBridge;
  const canPreventSleep = Boolean(
    bridge?.isDesktop && typeof bridge.setPreventSleep === "function"
  );
  const hasRunningTask =
    state.activeSessionStatus === "running" ||
    state.backgroundTasks.some((task) => task.status === "running") ||
    (state.executionMode === "local-daemon" &&
      state.sessions.some(
        (item) => item.status === "running" || (item.runningBackgroundTaskCount ?? 0) > 0
      ));
  const shouldBeActive = canPreventSleep && state.preventSleepEnabled && hasRunningTask;

  if (storeRuntime.lastSleepBridge && storeRuntime.lastSleepBridge !== bridge && storeRuntime.lastSleepActive) {
    const prevBridge = storeRuntime.lastSleepBridge;
    storeRuntime.lastSleepActive = false;
    void prevBridge.setPreventSleep?.(false).catch(() => {});
  }
  storeRuntime.lastSleepBridge = bridge;

  if (shouldBeActive !== storeRuntime.lastSleepActive) {
    storeRuntime.lastSleepActive = shouldBeActive;
    if (bridge?.setPreventSleep) {
      void bridge
        .setPreventSleep(
          shouldBeActive,
          shouldBeActive ? "Tracking Harness agent task running" : undefined
        )
        .catch(() => {});
    }
  }
  if (state.preventSleepActive !== shouldBeActive) {
    set({ preventSleepActive: shouldBeActive });
  }
}
