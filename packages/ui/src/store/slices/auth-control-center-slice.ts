import type {
  AuthBootstrapRequest,
  AuthLoginRequest,
  SsoExchangeRequest
} from "@tracking-harness/protocol";
import {
  canSwitchCloudExecutionMode,
  resolveBridgeRuntimeMode,
  type IPlatformBridge
} from "../../bridge/platform-bridge.js";
import {
  ControlCenterClient,
  type ControlCenterSessionExpiredReason
} from "../../client/control-center-client.js";
import {
  HarnessRpcClient
} from "../../client/harness-client.js";
import {
  buildSsoAuthorizeUrl,
  computeCodeChallengeS256,
  consumePendingBrowserSso,
  extractSafeReturnSearch,
  generateCodeVerifier,
  generateRandomBase64Url,
  isSsoCallbackLocation,
  resolveControlCenterPortalUrl,
  savePendingBrowserSso
} from "../../utils/sso-pkce.js";
import {
  clearBotAvatarCache
} from "../../utils/bot-avatar-cache.js";
import {
  clearAllSessionBuckets,
  clearCloudSessionBuckets
} from "../../utils/session-memory-cache.js";
import { getBrowserTimeZone } from "../../utils/usage-heatmap.js";
import type {
  HarnessStoreSlice,
  SessionAuthRecoveryState
} from "../types.js";
import {
  resolveOrCreateWindowClientId,
  resolveWindowDeviceLabel
} from "../selectors.js";
import {
  storeRuntime
} from "../runtime-context.js";
import {
  EMPTY_ACTIVE_SESSION_STATE
} from "../helpers/session-cache-and-drafts.js";
import {
  UNAUTHENTICATED_AUTH_RESET,
  hydrateControlCenterSession,
  executeControlCenterSignIn
} from "../helpers/auth-and-takeover-helpers.js";

function buildSessionRecoveryState(
  reason?: ControlCenterSessionExpiredReason
): SessionAuthRecoveryState {
  const code = reason?.code;
  if (code === "USER_DISABLED") {
    return {
      reason: "disabled",
      code,
      message: "当前账号已被管理员禁用，请切换账号或联系组织管理员。",
      dismissed: false,
      retrying: false,
      occurredAt: Date.now()
    };
  }
  if (code === "SESSION_EXPIRED") {
    return {
      reason: "expired",
      code,
      message: "登录凭证已过期，请重新登录以继续同步云端任务。",
      dismissed: false,
      retrying: false,
      occurredAt: Date.now()
    };
  }
  return {
    reason: "revoked",
    code,
    message: "登录会话已被吊销或在其他设备下线，请重新登录以恢复连接。",
    dismissed: false,
    retrying: false,
    occurredAt: Date.now()
  };
}

type AuthControlCenterSliceKeys =
  | "client"
  | "localClient"
  | "cloudClient"
  | "controlCenterClient"
  | "platformBridge"
  | "clientId"
  | "deviceLabel"
  | "authStatus"
  | "authError"
  | "sessionRecoveryState"
  | "controlCenterUrl"
  | "controlCenterPortalUrl"
  | "ssoFlowState"
  | "ssoAuthorizeUrl"
  | "currentUser"
  | "activeOrg"
  | "orgRole"
  | "organizations"
  | "managedTokenExpiresAt"
  | "bootstrapControlCenter"
  | "setControlCenterUrl"
  | "checkControlCenterStatus"
  | "completeSsoExchange"
  | "startBrowserSsoLogin"
  | "cancelBrowserSsoLogin"
  | "openControlCenterPortal"
  | "loginToControlCenter"
  | "bootstrapControlCenterAdmin"
  | "logoutFromControlCenter"
  | "refreshControlCenterData"
  | "ensureFreshAuthSession"
  | "retrySessionAuthRecovery"
  | "dismissSessionAuthRecovery"
  | "reopenSessionAuthRecovery";

export const createAuthControlCenterSlice: HarnessStoreSlice<AuthControlCenterSliceKeys> = (set, get) => ({
  client: new HarnessRpcClient("http://127.0.0.1:14310"),

  localClient: null,

  cloudClient: null,

  controlCenterClient: new ControlCenterClient("http://127.0.0.1:17721"),

  platformBridge: null,

  clientId: resolveOrCreateWindowClientId(),

  deviceLabel: "Web 工作台",

  authStatus: "checking",

  authError: null,

  sessionRecoveryState: null,

  controlCenterUrl: "http://127.0.0.1:17721",

  controlCenterPortalUrl: "http://127.0.0.1:17722",

  ssoFlowState: "idle",

  ssoAuthorizeUrl: null,

  currentUser: null,

  activeOrg: null,

  orgRole: null,

  organizations: [],

  managedTokenExpiresAt: null,

  bootstrapControlCenter: async (bridge: IPlatformBridge) => {
    const defaultCcUrl = (
      bridge.defaultControlCenterUrl ||
      bridge.defaultServerUrl ||
      "http://127.0.0.1:17721"
    )
      .trim()
      .replace(/\/+$/, "");
    const defaultPortalUrl = resolveControlCenterPortalUrl({
      bridgePortalUrl: bridge.defaultControlCenterPortalUrl,
      controlCenterUrl: defaultCcUrl
    });
    const resolvedExecutionMode = resolveBridgeRuntimeMode(bridge);

    if (storeRuntime.inFlightBootstrap && storeRuntime.inFlightBootstrap.bridge === bridge) {
      return storeRuntime.inFlightBootstrap.promise;
    }
    if (
      get().authStatus === "authenticated" &&
      Boolean(get().controlCenterClient.getAccessToken()) &&
      get().controlCenterUrl === defaultCcUrl &&
      (canSwitchCloudExecutionMode(bridge) || get().executionMode === resolvedExecutionMode)
    ) {
      return;
    }

    const currentBootstrapSeq = ++storeRuntime.bootstrapSeq;
    const ccClient = get().controlCenterClient;
    ccClient.setBaseUrl(defaultCcUrl);
    ccClient.setHooks({
      loadLatestRefreshToken: async () => {
        const currentBridge = get().platformBridge ?? bridge;
        const saved = await currentBridge.loadAuthSession?.().catch(() => null);
        const savedCcUrl = saved?.controlCenterUrl?.trim().replace(/\/+$/, "");
        if (!saved?.refreshToken) return null;
        if (savedCcUrl && savedCcUrl !== get().controlCenterUrl) return null;
        return saved.refreshToken;
      },
      onTokensUpdated: async (tokens) => {
        const currentBridge = get().platformBridge ?? bridge;
        const ccUrl = get().controlCenterUrl;
        await currentBridge.saveAuthSession?.({
          controlCenterUrl: ccUrl,
          refreshToken: tokens.refreshToken
        });
        const prevUserId = get().currentUser?.id ?? null;
        const prevOrgId = get().activeOrg?.id ?? null;
        if (prevUserId && prevUserId !== tokens.user.id) {
          clearAllSessionBuckets();
        } else if (prevOrgId && prevOrgId !== tokens.activeOrg.id) {
          clearCloudSessionBuckets();
        }
        set({
          currentUser: tokens.user,
          activeOrg: tokens.activeOrg,
          orgRole: tokens.orgRole,
          sessionRecoveryState: null,
          authError: null,
          ...(tokens.organizations ? { organizations: tokens.organizations } : {})
        });
        if (get().executionMode === "local-daemon" && !storeRuntime.inFlightLocalRuntimeSync) {
          await get().syncLocalDaemonRuntimeContext();
        }
      },
      onSessionExpired: async (reason) => {
        const currentState = get();
        await (currentState.platformBridge ?? bridge).saveAuthSession?.(null);
        // 若用户已位于工作台，不销毁当前会话、草稿、面板与后台任务现场，改为展示可恢复登录提示
        if (currentState.authStatus === "authenticated") {
          const nextRecovery = buildSessionRecoveryState(reason);
          set({
            sessionRecoveryState: nextRecovery,
            authError: nextRecovery.message,
            ssoFlowState: "idle",
            ssoAuthorizeUrl: null
          });
          return;
        }
        clearAllSessionBuckets();
        storeRuntime.inFlightBootstrap = null;
        storeRuntime.inFlightInit = null;
        storeRuntime.bootstrapSeq += 1;
        storeRuntime.activeSsoFlowSeq += 1;
        storeRuntime.activeBrowserPopupCleanup?.();
        storeRuntime.activeBrowserPopupCleanup = null;
        storeRuntime.initSeq += 1;
        storeRuntime.selectSessionSeq += 1;
        storeRuntime.sessionActionSeq += 1;
        storeRuntime.cloudBotRefreshSeq += 1;
        storeRuntime.deletingBotIds.clear();
        storeRuntime.deletedBotIds.clear();
        storeRuntime.serverEpoch += 1;
        storeRuntime.activeInitTracking = null;
        storeRuntime.sideChatReqSeq += 1;
        storeRuntime.clearActiveSubscription();
        set({
          ...UNAUTHENTICATED_AUTH_RESET,
          authError: buildSessionRecoveryState(reason).message,
          connected: false,
          terminalTabsBySession: {},
          activeTerminalIdBySession: {},
          desktopVncUrl: null,
          desktopVncConnecting: false,
          desktopVncError: null,
          browserAutoOpenedForTakeover: false,
          ...EMPTY_ACTIVE_SESSION_STATE,
          sessions: [],
          sessionsLoading: false,
          isShowingCachedBucket: false,
          sessionGroups: []
        });
      }
    });

    const run = (async () => {
      set({
        platformBridge: bridge,
        deviceLabel: resolveWindowDeviceLabel(bridge),
        controlCenterUrl: defaultCcUrl,
        controlCenterPortalUrl: defaultPortalUrl,
        executionMode: resolvedExecutionMode,
        authStatus: "checking",
        authError: null
      });

      try {
        // 优先处理浏览器 SSO 回调（弹窗 postMessage 或同页跳转回调）
        if (typeof window !== "undefined" && isSsoCallbackLocation(window.location)) {
          const sp = new URLSearchParams(window.location.search);
          const cbState = sp.get("state") ?? "";
          const cbCode = sp.get("code") ?? undefined;
          const cbError = sp.get("error") ?? undefined;
          const cbErrorDesc = sp.get("error_description") ?? undefined;

          if (window.opener && window.opener !== window) {
            try {
              window.opener.postMessage(
                {
                  type: "th-sso-callback",
                  code: cbCode,
                  state: cbState,
                  error: cbError,
                  errorDescription: cbErrorDesc
                },
                window.location.origin
              );
            } catch {
              // 忽略受限窗口通信异常
            }
            set({
              authStatus: "unauthenticated",
              ssoFlowState: "popup_callback_done",
              authError: null
            });
            try {
              window.close();
            } catch {
              // 忽略浏览器拒绝脚本关窗
            }
            return;
          }

          const pending = cbState ? consumePendingBrowserSso(cbState) : null;
          window.history.replaceState({}, "", pending?.returnSearch ? `/${pending.returnSearch}` : "/");

          if (cbError) {
            set({
              ...UNAUTHENTICATED_AUTH_RESET,
              authError: cbErrorDesc || cbError
            });
            return;
          }
          if (!pending || !cbCode) {
            set({
              ...UNAUTHENTICATED_AUTH_RESET,
              authError: "SSO 登录会话已过期或不匹配，请重新登录。"
            });
            return;
          }

          ccClient.setBaseUrl(pending.controlCenterUrl);
          set({
            controlCenterUrl: pending.controlCenterUrl,
            ssoFlowState: "exchanging",
            authError: null
          });
          try {
            await get().completeSsoExchange({
              code: cbCode,
              codeVerifier: pending.codeVerifier,
              redirectUri: pending.redirectUri,
              clientType: pending.clientType,
              deviceLabel: pending.deviceLabel
            });
          } catch (err) {
            set({
              ...UNAUTHENTICATED_AUTH_RESET,
              authError: err instanceof Error ? err.message : String(err)
            });
          }
          return;
        }

        const saved = await bridge.loadAuthSession?.().catch(() => null);
        if (currentBootstrapSeq !== storeRuntime.bootstrapSeq) return;
        if (!saved?.refreshToken) {
          set({ authStatus: "unauthenticated", ssoFlowState: "idle" });
          return;
        }

        const savedCcUrl = saved.controlCenterUrl.trim().replace(/\/+$/, "");
        if (savedCcUrl && savedCcUrl !== defaultCcUrl) {
          await bridge.saveAuthSession?.(null);
          ccClient.clearTokens();
          if (currentBootstrapSeq === storeRuntime.bootstrapSeq) {
            set({ ...UNAUTHENTICATED_AUTH_RESET });
          }
          return;
        }

        ccClient.setBaseUrl(defaultCcUrl);
        set({ controlCenterUrl: defaultCcUrl });

        try {
          const tokens = await ccClient.refreshWithToken(saved.refreshToken);
          if (currentBootstrapSeq !== storeRuntime.bootstrapSeq) return;
          await hydrateControlCenterSession(get, set, {
            tokens,
            controlCenterUrl: defaultCcUrl,
            executionMode: resolvedExecutionMode,
            platformBridge: bridge,
            seq: currentBootstrapSeq
          });
        } catch (err) {
          const status = (err as { status?: number } | null)?.status;
          const isAuthRejected = status === 401 || status === 403;
          if (isAuthRejected) {
            await bridge.saveAuthSession?.(null);
            ccClient.clearTokens();
          }
          if (currentBootstrapSeq === storeRuntime.bootstrapSeq) {
            set({
              ...UNAUTHENTICATED_AUTH_RESET,
              ...(isAuthRejected
                ? {
                    authError: buildSessionRecoveryState({
                      status,
                      code: (err as { code?: string } | null)?.code,
                      message: err instanceof Error ? err.message : undefined
                    }).message
                  }
                : { authError: "暂时无法连接中控服务以恢复登录态，请点击重试。" })
            });
          }
        }
      } finally {
        if (storeRuntime.inFlightBootstrap?.seq === currentBootstrapSeq) {
          storeRuntime.inFlightBootstrap = null;
        }
      }
    })();

    storeRuntime.inFlightBootstrap = { bridge, seq: currentBootstrapSeq, promise: run };
    return run;
  },

  ensureFreshAuthSession: async (options) => {
    const state = get();
    if (state.authStatus !== "authenticated") return false;
    const ccClient = state.controlCenterClient;
    const hadTokenBefore = ccClient.getAccessToken();
    const ok = await ccClient.ensureFreshAccessToken(options?.bufferMs ?? 120_000);
    if (!ok) return false;
    const latest = get();
    const tokenChanged = latest.controlCenterClient.getAccessToken() !== hadTokenBefore;
    if (tokenChanged || options?.syncAfterRefresh) {
      latest.client.reconnectActiveSubscription(latest.activeSessionId ?? undefined);
      latest.cloudClient?.reconnectActiveSubscription(latest.activeSessionId ?? undefined);
    }
    if (options?.syncAfterRefresh && latest.activeSessionId) {
      const hasRunningBg = latest.backgroundTasks.some((t) => t.status === "running");
      if (hasRunningBg || tokenChanged) {
        void latest.refreshBackgroundTasks(latest.activeSessionId).catch(() => {});
      }
    }
    return true;
  },

  retrySessionAuthRecovery: async () => {
    const state = get();
    const currentRecovery = state.sessionRecoveryState;
    if (currentRecovery?.retrying) return false;
    set({
      sessionRecoveryState: currentRecovery
        ? { ...currentRecovery, retrying: true }
        : null,
      authError: null
    });
    const ccClient = state.controlCenterClient;
    const bridge = state.platformBridge;
    const saved = await bridge?.loadAuthSession?.().catch(() => null);
    const savedCcUrl = saved?.controlCenterUrl?.trim().replace(/\/+$/, "");
    if (saved?.refreshToken && (!savedCcUrl || savedCcUrl === state.controlCenterUrl)) {
      ccClient.syncRefreshToken(saved.refreshToken);
    }
    const ok = await ccClient.tryRefresh();
    if (ok) {
      const latest = get();
      set({ sessionRecoveryState: null, authError: null });
      latest.client.reconnectActiveSubscription(latest.activeSessionId ?? undefined);
      latest.cloudClient?.reconnectActiveSubscription(latest.activeSessionId ?? undefined);
      void latest.refreshControlCenterData().catch(() => {});
      void latest.refreshActiveCloudSessions().catch(() => {});
      void latest.refreshSessions().catch(() => {});
      if (latest.activeSessionId) {
        void latest.refreshBackgroundTasks(latest.activeSessionId).catch(() => {});
      }
      latest.showToast("登录会话已恢复");
      return true;
    }
    const latestReason = ccClient.getLastSessionExpiredReason();
    const nextRecovery = buildSessionRecoveryState(latestReason ?? undefined);
    set((s) => ({
      sessionRecoveryState: {
        ...nextRecovery,
        dismissed: s.sessionRecoveryState?.dismissed ?? false,
        retrying: false
      },
      authError: nextRecovery.message
    }));
    return false;
  },

  dismissSessionAuthRecovery: () => {
    set((s) => ({
      sessionRecoveryState: s.sessionRecoveryState
        ? { ...s.sessionRecoveryState, dismissed: true, retrying: false }
        : null
    }));
  },

  reopenSessionAuthRecovery: () => {
    set((s) => ({
      sessionRecoveryState: s.sessionRecoveryState
        ? { ...s.sessionRecoveryState, dismissed: false }
        : null
    }));
  },

  setControlCenterUrl: (url: string) => {
    const clean = url.trim().replace(/\/+$/, "");
    if (clean !== get().controlCenterClient.getBaseUrl()) clearBotAvatarCache();
    get().controlCenterClient.setBaseUrl(clean);
    set({ controlCenterUrl: clean });
  },

  checkControlCenterStatus: async (url?: string) => {
    const client = get().controlCenterClient;
    if (url) {
      client.setBaseUrl(url);
    }
    const status = await client.getAuthStatus();
    const resolvedPortal = resolveControlCenterPortalUrl({
      bridgePortalUrl: get().platformBridge?.defaultControlCenterPortalUrl,
      statusPortalUrl: status.portalUrl,
      controlCenterUrl: url ? url.trim().replace(/\/+$/, "") : get().controlCenterUrl
    });
    set({ controlCenterPortalUrl: resolvedPortal });
    return status;
  },

  completeSsoExchange: async (input: SsoExchangeRequest) => {
    await executeControlCenterSignIn(get, set, () => get().controlCenterClient.exchangeSsoCode(input));
  },

  startBrowserSsoLogin: async () => {
    const bridge = get().platformBridge;
    const ccUrl = get().controlCenterUrl;
    const flowSeq = ++storeRuntime.activeSsoFlowSeq;
    storeRuntime.activeBrowserPopupCleanup?.();
    storeRuntime.activeBrowserPopupCleanup = null;

    set({ authError: null, ssoFlowState: "idle", ssoAuthorizeUrl: null });

    const status = await get().checkControlCenterStatus(ccUrl);
    if (flowSeq !== storeRuntime.activeSsoFlowSeq) return;

    const portalUrl = resolveControlCenterPortalUrl({
      bridgePortalUrl: bridge?.defaultControlCenterPortalUrl,
      statusPortalUrl: status.portalUrl,
      controlCenterUrl: ccUrl
    });
    set({ controlCenterPortalUrl: portalUrl });

    const codeVerifier = generateCodeVerifier();
    const codeChallenge = await computeCodeChallengeS256(codeVerifier);
    const state = generateRandomBase64Url(24);
    const deviceLabel = bridge?.isDesktop ? `桌面端 (${bridge.platform})` : "Web 工作台";

    // 分支 A：Desktop 原生壳（Tauri）使用本机回环服务 + 系统浏览器
    if (bridge?.startSsoLoopback && bridge?.awaitSsoLoopback && bridge?.openExternalUrl) {
      const { redirectUri } = await bridge.startSsoLoopback();
      if (flowSeq !== storeRuntime.activeSsoFlowSeq) {
        await bridge.cancelSsoLoopback?.().catch(() => {});
        return;
      }
      const authorizeUrl = buildSsoAuthorizeUrl({
        portalUrl,
        clientType: "desktop",
        redirectUri,
        codeChallenge,
        state,
        deviceLabel
      });

      set({
        ssoFlowState: "waiting_browser",
        ssoAuthorizeUrl: authorizeUrl,
        authError: null
      });

      try {
        try {
          await bridge.openExternalUrl(authorizeUrl);
        } catch {
          // 外部浏览器拉起失败时必须保留本地回环监听与 ssoAuthorizeUrl，供用户在 LoginView 手动复制链接完成授权
          if (flowSeq !== storeRuntime.activeSsoFlowSeq) return;
          set({
            ssoFlowState: "waiting_browser",
            ssoAuthorizeUrl: authorizeUrl,
            authError: "无法自动打开系统浏览器，请复制下方链接在浏览器中手动打开完成登录。"
          });
        }

        const cb = await bridge.awaitSsoLoopback(state, 300_000);
        if (flowSeq !== storeRuntime.activeSsoFlowSeq) return;

        if (cb.error) {
          set({
            ssoFlowState: "idle",
            ssoAuthorizeUrl: null,
            authError: cb.errorDescription || cb.error
          });
          return;
        }
        if (!cb.code || cb.state !== state) {
          set({
            ssoFlowState: "idle",
            ssoAuthorizeUrl: null,
            authError: "SSO 回调返回了无效的授权码或状态参数不匹配。"
          });
          return;
        }

        set({ ssoFlowState: "exchanging", authError: null });
        await get().completeSsoExchange({
          code: cb.code,
          codeVerifier,
          redirectUri,
          clientType: "desktop",
          deviceLabel
        });
      } catch (err) {
        if (flowSeq !== storeRuntime.activeSsoFlowSeq) return;
        await bridge.cancelSsoLoopback?.().catch(() => {});
        set({
          ssoFlowState: "idle",
          ssoAuthorizeUrl: null,
          authError: err instanceof Error ? err.message : String(err)
        });
      }
      return;
    }

    // 分支 B：Web 端与 Desktop 浏览器开发回退态使用弹窗 postMessage（弹窗受阻时自动降级同页跳转）
    if (typeof window === "undefined") {
      throw new Error("执行 SSO 登录需要浏览器窗口环境。");
    }
    const clientType = bridge?.isDesktop ? "desktop" : "web";
    const redirectUri = `${window.location.origin}/auth/callback`;
    const returnSearch = extractSafeReturnSearch(window.location.search);
    savePendingBrowserSso({
      state,
      codeVerifier,
      redirectUri,
      clientType,
      controlCenterUrl: ccUrl,
      deviceLabel,
      ...(returnSearch ? { returnSearch } : {}),
      createdAt: Date.now()
    });

    const authorizeUrl = buildSsoAuthorizeUrl({
      portalUrl,
      clientType,
      redirectUri,
      codeChallenge,
      state,
      deviceLabel
    });

    const width = 520;
    const height = 740;
    const left = Math.max(0, Math.round(window.screenX + (window.outerWidth - width) / 2));
    const top = Math.max(0, Math.round(window.screenY + (window.outerHeight - height) / 2));
    const popup = window.open(
      authorizeUrl,
      "tracking-harness-sso",
      `popup=yes,width=${width},height=${height},left=${left},top=${top}`
    );

    if (!popup) {
      set({
        ssoFlowState: "waiting_browser",
        ssoAuthorizeUrl: authorizeUrl,
        authError: null
      });
      window.location.assign(authorizeUrl);
      return;
    }

    set({
      ssoFlowState: "waiting_browser",
      ssoAuthorizeUrl: authorizeUrl,
      authError: null
    });

    let pollTimer: ReturnType<typeof setInterval> | null = null;
    const cleanup = () => {
      window.removeEventListener("message", onMessage);
      if (pollTimer) {
        clearInterval(pollTimer);
        pollTimer = null;
      }
      if (storeRuntime.activeBrowserPopupCleanup === cleanup) {
        storeRuntime.activeBrowserPopupCleanup = null;
      }
    };

    const onMessage = (ev: MessageEvent) => {
      if (ev.origin !== window.location.origin) return;
      const data = ev.data as {
        type?: unknown;
        code?: unknown;
        state?: unknown;
        error?: unknown;
        errorDescription?: unknown;
      } | null;
      if (!data || data.type !== "th-sso-callback" || data.state !== state) return;

      cleanup();
      try {
        popup.close();
      } catch {
        // 忽略受限关窗异常
      }
      if (flowSeq !== storeRuntime.activeSsoFlowSeq) return;

      const pending = consumePendingBrowserSso(state);
      if (typeof data.error === "string" && data.error) {
        set({
          ssoFlowState: "idle",
          ssoAuthorizeUrl: null,
          authError:
            typeof data.errorDescription === "string" && data.errorDescription
              ? data.errorDescription
              : data.error
        });
        return;
      }
      if (typeof data.code !== "string" || !data.code || !pending) {
        set({
          ssoFlowState: "idle",
          ssoAuthorizeUrl: null,
          authError: "SSO 回调缺少授权码（code）。"
        });
        return;
      }

      set({ ssoFlowState: "exchanging" });
      void get()
        .completeSsoExchange({
          code: data.code,
          codeVerifier: pending.codeVerifier,
          redirectUri: pending.redirectUri,
          clientType: pending.clientType,
          deviceLabel: pending.deviceLabel
        })
        .catch((err) => {
          if (flowSeq !== storeRuntime.activeSsoFlowSeq) return;
          set({
            ssoFlowState: "idle",
            ssoAuthorizeUrl: null,
            authError: err instanceof Error ? err.message : String(err)
          });
        });
    };

    window.addEventListener("message", onMessage);
    pollTimer = setInterval(() => {
      if (popup.closed) {
        cleanup();
        if (flowSeq === storeRuntime.activeSsoFlowSeq && get().ssoFlowState === "waiting_browser") {
          consumePendingBrowserSso(state);
          set({
            ssoFlowState: "idle",
            ssoAuthorizeUrl: null
          });
        }
      }
    }, 450);

    storeRuntime.activeBrowserPopupCleanup = cleanup;
  },

  cancelBrowserSsoLogin: async () => {
    storeRuntime.activeSsoFlowSeq += 1;
    storeRuntime.activeBrowserPopupCleanup?.();
    storeRuntime.activeBrowserPopupCleanup = null;
    await get().platformBridge?.cancelSsoLoopback?.().catch(() => {});
    set({
      ssoFlowState: "idle",
      ssoAuthorizeUrl: null,
      authError: null
    });
  },

  openControlCenterPortal: async (tab?: string) => {
    const bridge = get().platformBridge;
    let portalUrl = get().controlCenterPortalUrl;
    if (!portalUrl) {
      portalUrl = resolveControlCenterPortalUrl({
        bridgePortalUrl: bridge?.defaultControlCenterPortalUrl,
        controlCenterUrl: get().controlCenterUrl
      });
    }
    const target = new URL(portalUrl);
    if (tab) {
      target.searchParams.set("tab", tab);
    }
    const finalUrl = target.toString();
    if (bridge?.openExternalUrl) {
      await bridge.openExternalUrl(finalUrl);
    } else if (typeof window !== "undefined") {
      window.open(finalUrl, "_blank", "noopener,noreferrer");
    }
  },

  loginToControlCenter: async (input: AuthLoginRequest) => {
    await executeControlCenterSignIn(get, set, () => get().controlCenterClient.login(input));
  },

  bootstrapControlCenterAdmin: async (input: AuthBootstrapRequest) => {
    await executeControlCenterSignIn(get, set, () =>
      get().controlCenterClient.bootstrapAdmin(input)
    );
  },

  logoutFromControlCenter: async () => {
    clearAllSessionBuckets();
    clearBotAvatarCache();
    storeRuntime.clearActiveSubscription();
    const ephemeralToDispose = get().activeEphemeralSession;
    if (ephemeralToDispose) {
      void get()
        .client.call("session.delete", { sessionId: ephemeralToDispose.id })
        .catch(() => {});
    }
    storeRuntime.inFlightBootstrap = null;
    storeRuntime.inFlightInit = null;
    storeRuntime.bootstrapSeq += 1;
    storeRuntime.activeSsoFlowSeq += 1;
    storeRuntime.activeBrowserPopupCleanup?.();
    storeRuntime.activeBrowserPopupCleanup = null;
    storeRuntime.initSeq += 1;
    storeRuntime.selectSessionSeq += 1;
    storeRuntime.sessionActionSeq += 1;
    storeRuntime.cloudBotRefreshSeq += 1;
    storeRuntime.deletingBotIds.clear();
    storeRuntime.deletedBotIds.clear();
    storeRuntime.dispatchedChatNotificationKeys.clear();
    storeRuntime.serverEpoch += 1;
    storeRuntime.activeInitTracking = null;
    storeRuntime.sideChatReqSeq += 1;
    const { controlCenterClient, platformBridge } = get();
    await platformBridge?.cancelSsoLoopback?.().catch(() => {});
    await controlCenterClient.logout();
    await platformBridge?.saveAuthSession?.(null);
    set({
      ...UNAUTHENTICATED_AUTH_RESET,
      localClient: null,
      cloudClient: null,
      connected: false,
      localConnected: false,
      localConnectionError: null,
      localSessionsLoading: false,
      cloudConnected: false,
      cloudConnectionError: null,
      cloudSessionsLoading: false,
      configTargetMode: "local-daemon",
      switchingExecutionMode: false,
      deepLinkError: null,
      sessions: [],
      localSessions: [],
      cloudSessions: [],
      sessionOriginById: {},
      sessionsLoading: false,
      isShowingCachedBucket: false,
      sessionGroups: [],
      localSessionGroups: [],
      cloudSessionGroups: [],
      sessionGroupOriginById: {},
      localSettings: null,
      cloudSettings: null,
      localSkills: [],
      cloudSkills: [],
      localMemories: [],
      cloudMemories: [],
      localPresets: [],
      cloudPresets: [],
      localRoutines: [],
      cloudRoutines: [],
      localEnvironment: null,
      localWorkspaceTree: [],
      terminalTabsBySession: {},
      activeTerminalIdBySession: {},
      desktopVncUrl: null,
      desktopVncConnecting: false,
      desktopVncError: null,
      browserAutoOpenedForTakeover: false,
      ...EMPTY_ACTIVE_SESSION_STATE
    });
  },

  refreshControlCenterData: async () => {
    const { controlCenterClient, myUsageRange } = get();
    if (!controlCenterClient.getAccessToken()) return;
    const range = myUsageRange ?? "30d";
    const tz = getBrowserTimeZone();
    const usagePromise =
      typeof controlCenterClient.getMyUsage === "function"
        ? controlCenterClient.getMyUsage(range, tz).catch(() => null)
        : Promise.resolve(null);
    const quotasPromise =
      typeof controlCenterClient.getMyQuotas === "function"
        ? controlCenterClient.getMyQuotas().catch(() => null)
        : Promise.resolve(null);
    const mePromise =
      typeof controlCenterClient.getMe === "function"
        ? controlCenterClient.getMe().catch(() => null)
        : Promise.resolve(null);
    const mcpOAuthPromise =
      get().executionMode !== "cloud" &&
      typeof controlCenterClient.listMcpOAuthConnections === "function"
        ? controlCenterClient.listMcpOAuthConnections().catch(() => null)
        : Promise.resolve(null);
    const cloudConnectionsPromise =
      typeof controlCenterClient.listCloudConnections === "function"
        ? controlCenterClient.listCloudConnections().catch(() => null)
        : Promise.resolve(null);
    const activeSessionsPromise =
      typeof controlCenterClient.listActiveSessions === "function"
        ? controlCenterClient.listActiveSessions().catch(() => null)
        : Promise.resolve(null);
    const cloudPrefsPromise =
      typeof controlCenterClient.getCloudPreferences === "function"
        ? controlCenterClient.getCloudPreferences().catch(() => null)
        : Promise.resolve(null);

    const [
      catalog,
      activeSessionsRes,
      cloudPrefsRes,
      usageRes,
      quotasRes,
      meRes,
      mcpOAuthRes,
      cloudConnectionsRes
    ] = await Promise.all([
      controlCenterClient.getEffectiveCatalog(),
      activeSessionsPromise,
      cloudPrefsPromise,
      usagePromise,
      quotasPromise,
      mePromise,
      mcpOAuthPromise,
      cloudConnectionsPromise
    ]);

    set({
      workspaces: [],
      activeWorkspaceId: null,
      ...(cloudPrefsRes ? { cloudLastActiveSessionId: cloudPrefsRes.lastActiveSessionId ?? null } : {}),
      ...(Array.isArray(activeSessionsRes) ? { activeCloudSessions: activeSessionsRes } : {}),
      effectiveCatalog: catalog,
      ...(usageRes
        ? { myUsageDashboard: usageRes.dashboard, myUsageLogs: usageRes.logs }
        : {}),
      ...(Array.isArray(quotasRes) ? { myQuotas: quotasRes } : {}),
      ...(Array.isArray(mcpOAuthRes) ? { mcpOAuthConnections: mcpOAuthRes } : {}),
      ...(Array.isArray(cloudConnectionsRes) ? { cloudConnections: cloudConnectionsRes } : {}),
      ...(meRes?.user
        ? {
            currentUser: meRes.user,
            activeOrg: meRes.activeOrg,
            orgRole: meRes.orgRole,
            organizations: meRes.organizations,
            currentSessionId: meRes.currentSessionId ?? null
          }
        : {})
    });
  }
});
