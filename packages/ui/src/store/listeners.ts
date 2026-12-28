import {
  applyFontScaleToDocument,
  applyThemeToDocument,
  isWorkbenchWindowFocused,
  readStoredUiPrefs,
  subscribeSystemTheme,
  UI_PREF_KEYS,
  UI_PREFS_KEY
} from "../utils/preferences.js";
import type {
  HarnessUiState
} from "./types.js";
import {
  syncDesktopPreventSleep
} from "./runtime-context.js";
import type {
  StoreApi
} from "zustand";
import {
  getAuthScope,
  resolveAccountPrefKey
} from "./helpers/session-cache-and-drafts.js";
import {
  buildSessionPoolUpdatePatch,
  isUnifiedDesktopMode,
  resolveClientForOrigin,
  resolveSessionOrigin
} from "./helpers/unified-desktop.js";

const inFlightFocusReadSyncIds = new Set<string>();

/**
 * 窗口重新获得前台焦点或恢复可见时，对当前处于未读态的激活会话触发一次服务端已读同步。
 * 通过本地乐观置 `isUnread: false` 与在途去重避免 `focus`/`visibilitychange` 连续触发重复 RPC。
 *
 * @author ding.shichen
 */
export function syncActiveUnreadSessionOnFocus(store: StoreApi<HarnessUiState>): void {
  if (!isWorkbenchWindowFocused()) return;
  const state = store.getState();
  const sessionId = state.activeSessionId;
  if (!sessionId) return;
  if (state.activeEphemeralSession?.id === sessionId) return;
  const activeSession = state.sessions.find((item) => item.id === sessionId);
  if (!activeSession || !activeSession.isUnread) return;
  if (inFlightFocusReadSyncIds.has(sessionId)) return;

  const origin = resolveSessionOrigin(state, sessionId);
  const client = isUnifiedDesktopMode(state)
    ? resolveClientForOrigin(state, origin)
    : state.client;
  if (!client || typeof client.call !== "function") return;

  inFlightFocusReadSyncIds.add(sessionId);
  store.setState((s) =>
    buildSessionPoolUpdatePatch(s, origin, (list) =>
      list.map((item) => (item.id === sessionId ? { ...item, isUnread: false } : item))
    )
  );

  void client
    .call("session.update", { sessionId, isUnread: false })
    .catch(() => {})
    .finally(() => {
      inFlightFocusReadSyncIds.delete(sessionId);
    });
}

/**
 * 注册 Store 全局副作用监听器（OAuth 回调窗口消息、系统主题变化、偏好落盘与防休眠同步）。
 * @author ding.shichen
 */
export function registerHarnessStoreSideEffects(store: StoreApi<HarnessUiState>): void {
  // 监听浏览器弹窗回传的远程 MCP OAuth 2.0 与云端一键连接授权码
  if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
    window.addEventListener("message", (event: MessageEvent) => {
      const payload = event.data as
        | {
            type?: unknown;
            providerId?: unknown;
            code?: unknown;
            state?: unknown;
            error?: unknown;
          }
        | null
        | undefined;
      if (!payload) return;
      const isLegacyMcpOAuth = payload.type === "tracking-harness-mcp-oauth-callback";
      const isCloudConnection = payload.type === "tracking-harness-cloud-connection-callback";
      if (!isLegacyMcpOAuth && !isCloudConnection) return;

      const state = store.getState();
      if (state.authStatus !== "authenticated") return;
      try {
        const ccOrigin = new URL(state.controlCenterUrl).origin;
        if (!event.origin || event.origin !== ccOrigin) return;
      } catch {
        return;
      }

      const errText = typeof payload.error === "string" ? payload.error.trim() : "";
      const code = typeof payload.code === "string" ? payload.code.trim() : "";
      const oauthState = typeof payload.state === "string" ? payload.state.trim() : "";

      if (isCloudConnection) {
        const providerId = payload.providerId === "github" ? "github" : null;
        if (!providerId) return;
        if (errText) {
          state.showToast(`连接 GitHub 失败：${errText}`);
          void state.loadCloudConnections();
          return;
        }
        if (!code || !oauthState) return;
        void state
          .completeCloudConnectionOAuth(providerId, { code, state: oauthState })
          .then(() => {
            store.getState().showToast("已连接 GitHub");
          })
          .catch((err) => {
            store
              .getState()
              .showToast(err instanceof Error ? err.message : "连接 GitHub 失败");
          });
        return;
      }

      if (errText) {
        state.showToast(`MCP OAuth 2.0 授权失败：${errText}`);
        return;
      }
      if (!code || !oauthState) return;
      void state
        .completeMcpOAuthCallback({ code, state: oauthState })
        .then(() => {
          store.getState().showToast("MCP OAuth 2.0 授权已完成。");
        })
        .catch((err) => {
          store
            .getState()
            .showToast(err instanceof Error ? err.message : "MCP OAuth 2.0 授权完成失败。");
        });
    });
  }

  // 监听窗口重新获得焦点或页面恢复可见：对当前未读激活会话触发一次已读同步
  if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
    window.addEventListener("focus", () => {
      syncActiveUnreadSessionOnFocus(store);
    });
  }
  if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
    document.addEventListener("visibilitychange", () => {
      if (!document.hidden) {
        syncActiveUnreadSessionOnFocus(store);
      }
    });
  }

  // 监听系统浅色/深色偏好变化，仅在 themePreference === "system" 时跟随切换
  subscribeSystemTheme((nextTheme) => {
    const current = store.getState();
    if (current.themePreference !== "system") return;
    if (current.theme !== nextTheme) {
      store.setState({ theme: nextTheme });
    }
  });

  // 偏好变化时同步落盘、应用主题与正文字号，并在任务运行态变化时同步 Desktop 防休眠
  store.subscribe((state, prev) => {
    if (
      state.activeSessionStatus !== prev.activeSessionStatus ||
      state.backgroundTasks !== prev.backgroundTasks ||
      state.sessions !== prev.sessions ||
      state.executionMode !== prev.executionMode ||
      state.preventSleepEnabled !== prev.preventSleepEnabled ||
      state.platformBridge !== prev.platformBridge
    ) {
      syncDesktopPreventSleep(state, store.setState);
    }
    if (
      UI_PREF_KEYS.every((key) => state[key] === prev[key]) &&
      state.executionMode === prev.executionMode &&
      state.activeOrg?.id === prev.activeOrg?.id &&
      state.currentUser?.id === prev.currentUser?.id &&
      state.connected === prev.connected &&
      state.switchingExecutionMode === prev.switchingExecutionMode
    ) {
      return;
    }
    if (state.theme !== prev.theme) applyThemeToDocument(state.theme);
    if (state.fontSizePreset !== prev.fontSizePreset) {
      applyFontScaleToDocument(state.fontSizePreset);
    }
    try {
      const existingStored = readStoredUiPrefs();
      const isEphemeralActive = Boolean(
        state.activeEphemeralSession &&
          state.activeSessionId === state.activeEphemeralSession.id
      );
      const persistedActiveSessionId = isEphemeralActive
        ? (existingStored.activeSessionId ?? null)
        : state.activeSessionId;

      const shouldPersistScopedSession =
        state.connected && !state.switchingExecutionMode && !isEphemeralActive;
      let nextLocalActiveSessionId = existingStored.localActiveSessionId ?? null;
      const prevCloudAccountMap =
        existingStored.cloudLastActiveSessionByAccount &&
        typeof existingStored.cloudLastActiveSessionByAccount === "object"
          ? { ...existingStored.cloudLastActiveSessionByAccount }
          : {};
      const accountScopeKey = resolveAccountPrefKey(getAuthScope(state));

      if (shouldPersistScopedSession) {
        if (state.executionMode === "local-daemon") {
          if (state.activeSessionId || state.sessions.length === 0) {
            nextLocalActiveSessionId = state.activeSessionId;
          }
        } else if (state.executionMode === "cloud" && accountScopeKey) {
          if (state.activeSessionId || state.sessions.length === 0) {
            prevCloudAccountMap[accountScopeKey] = state.activeSessionId;
          }
        }
      }

      const prefs: Record<string, unknown> = Object.fromEntries(
        UI_PREF_KEYS.map((key) => [
          key,
          key === "activeSessionId"
            ? shouldPersistScopedSession && (state.activeSessionId || state.sessions.length === 0)
              ? persistedActiveSessionId
              : (existingStored.activeSessionId ?? null)
            : state[key]
        ])
      );
      prefs.localActiveSessionId = nextLocalActiveSessionId;
      prefs.cloudLastActiveSessionByAccount = prevCloudAccountMap;
      globalThis.localStorage?.setItem(UI_PREFS_KEY, JSON.stringify(prefs));
    } catch {
      // 存储不可用（隐私模式/配额满）时静默降级，仅丢失持久化
    }
  });
}
