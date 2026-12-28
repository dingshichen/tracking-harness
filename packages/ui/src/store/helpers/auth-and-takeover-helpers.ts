import {
  filterCloudAllowedMcpServers,
  getEnabledModels,
  type ActiveCloudSessionItem,
  type AuthSessionSummary,
  type AuthTokensResponse,
  type BotSummary,
  type CloudConnectionSummary,
  type EffectiveCatalogResponse,
  type EnvironmentPreset,
  type HarnessSettings,
  type LocalUsageHeatmap,
  type LocalUsageSummary,
  type McpOAuthConnectionSummary,
  type MyQuotaStatusItem,
  type OrgDirectoryMember,
  type OrgMembershipItem,
  type OrgShareDetail,
  type OrgShareSummary,
  type SessionStatus,
  type UsageDashboardStats,
  type UsageHeatmapResponse,
  type UsageLogRecord,
  type WorkspaceSummary
} from "@tracking-harness/protocol";
import {
  canSwitchCloudExecutionMode,
  resolveBridgeRuntimeMode,
  type IPlatformBridge
} from "../../bridge/platform-bridge.js";
import {
  HarnessRpcClient
} from "../../client/harness-client.js";
import type {
  SessionSyncConflict,
  SessionSyncMeta,
  SessionSyncStatus
} from "../../utils/cloud-session-sync.js";
import {
  clearAllSessionBuckets,
  clearCloudSessionBuckets
} from "../../utils/session-memory-cache.js";
import type {
  PendingInterruptState,
  SessionAuthRecoveryState,
  SsoFlowState,
  HarnessUiState
} from "../types.js";
import {
  isControlCenterVncUrl,
  hasVncTicketParam,
  stripVncTicketParam,
  buildControlCenterVncBaseUrl
} from "../selectors.js";
import {
  storeRuntime
} from "../runtime-context.js";
import {
  isRevokedCloudSessionError
} from "./session-cache-and-drafts.js";

export function pickNextActiveModelId(
  settings: HarnessSettings,
  preferredId?: string
): string {
  const enabled = getEnabledModels(settings);
  if (preferredId && enabled.some((m) => m.id === preferredId)) {
    return preferredId;
  }
  if (settings.activeModelId && enabled.some((m) => m.id === settings.activeModelId)) {
    return settings.activeModelId;
  }
  return enabled[0]?.id ?? "";
}

/**
 * 同步判断当前 Desktop Local Daemon 会话是否需要向中控续期短时 llmToken。
 * 仅当处于 local-daemon 认证模式且目标模型属于组织托管模型并临近过期时返回 true。
 */
export function needsLocalDaemonRuntimeContextRefresh(
  state: HarnessUiState,
  targetModelId?: string
): boolean {
  if (state.executionMode !== "local-daemon" || state.authStatus !== "authenticated") {
    return false;
  }
  const activeSession = state.sessions.find((s) => s.id === state.activeSessionId);
  const resolvedModelId = targetModelId || activeSession?.modelId || state.settings?.activeModelId;
  const targetModel = resolvedModelId
    ? (state.settings?.models ?? []).find((m) => m.id === resolvedModelId)
    : undefined;
  if (!targetModel || !targetModel.managed || targetModel.provider === "mock") {
    return false;
  }
  const expiresMs = state.managedTokenExpiresAt ? Date.parse(state.managedTokenExpiresAt) : NaN;
  return !Number.isFinite(expiresMs) || expiresMs - Date.now() < 120_000;
}

/**
 * 统一提交澄清、审批与人工接管中断结果：提交期间保留卡片并防重，
 * 成功后再按会话与中断 ID 精准清理；失败时保留卡片并记录错误以便重试。
 */
export async function submitInterruptAction<K extends PendingInterruptState["kind"]>(
  get: () => HarnessUiState,
  set: (partial: Partial<HarnessUiState>) => void,
  expectedKind: K,
  callRpc: (client: HarnessRpcClient, sessionId: string, interruptId: string) => Promise<unknown>
): Promise<void> {
  const { client, activeSessionId, pendingInterrupt, interruptSubmitting } = get();
  if (!activeSessionId || pendingInterrupt?.kind !== expectedKind || interruptSubmitting) {
    return;
  }
  const targetSessionId = activeSessionId;
  const interruptId = pendingInterrupt.interruptId;
  set({ interruptSubmitting: true, interruptError: null });
  try {
    if (needsLocalDaemonRuntimeContextRefresh(get())) {
      await get().syncLocalDaemonRuntimeContext();
    }
    await callRpc(client, targetSessionId, interruptId);
    const current = get();
    if (
      current.activeSessionId === targetSessionId &&
      current.pendingInterrupt?.interruptId === interruptId
    ) {
      const shouldAutoCloseBrowser =
        expectedKind === "takeover" && current.browserAutoOpenedForTakeover;
      set({
        pendingInterrupt: null,
        interruptSubmitting: false,
        interruptError: null,
        ...(expectedKind === "takeover"
          ? {
              takeoverVncBaseUrl: null,
              takeoverVncConnecting: false,
              takeoverVncDisconnected: false,
              takeoverVncError: null,
              ...(isControlCenterVncUrl(current.desktopVncUrl)
                ? { desktopVncUrl: null, desktopVncConnecting: false, desktopVncError: null }
                : {})
            }
          : {}),
        ...(expectedKind === "takeover" && current.activeSessionStatus === "awaiting_takeover"
          ? { activeSessionStatus: "running" as SessionStatus }
          : {}),
        ...(shouldAutoCloseBrowser
          ? {
              openPanels: current.openPanels.filter((p) => p !== "browser"),
              browserAutoOpenedForTakeover: false
            }
          : {})
      });
    } else if (current.activeSessionId === targetSessionId) {
      set({ interruptSubmitting: false });
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const current = get();
    if (
      current.activeSessionId === targetSessionId &&
      current.pendingInterrupt?.interruptId === interruptId
    ) {
      set({
        interruptSubmitting: false,
        interruptError: message
      });
    } else if (current.activeSessionId === targetSessionId) {
      set({ interruptSubmitting: false });
    }
    throw err;
  }
}

/**
 * 同步刷新当前活跃会话或未建会话欢迎态的右侧白盒上下文快照。
 * @author ding.shichen
 */
export async function refreshBaselineContext(
  get: () => HarnessUiState,
  set: (partial: Partial<HarnessUiState>) => void
): Promise<void> {
  const {
    client,
    activeSessionId,
    settings,
    pendingSessionWorkspaceRoot,
    pendingSessionGroupId,
    environment
  } = get();
  if (!client || typeof client.call !== "function") {
    return;
  }
  try {
    if (activeSessionId) {
      const detail = await client.call("session.get", { sessionId: activeSessionId });
      if (detail?.context && get().activeSessionId === activeSessionId) {
        set({ contextSnapshot: detail.context });
      }
      return;
    }
    const snapshot = await client.call("workspace.contextPreview", {
      modelId: settings?.activeModelId || undefined,
      workspaceRoot: pendingSessionWorkspaceRoot ?? environment?.activeRoot ?? undefined,
      groupId: pendingSessionGroupId ?? undefined
    });
    if (
      snapshot &&
      Array.isArray(snapshot.categories) &&
      get().activeSessionId === null
    ) {
      set({ contextSnapshot: snapshot });
    }
  } catch {
    // 忽略离线或测试 mock 环境下的上下文快照刷新异常
  }
}

export async function resolveTakeoverVncUrlIfNeeded(
  get: () => HarnessUiState,
  set: (partial: Partial<HarnessUiState> | ((s: HarnessUiState) => Partial<HarnessUiState>)) => void,
  interrupt: PendingInterruptState | null
): Promise<string | null> {
  if (!interrupt || interrupt.kind !== "takeover") return null;
  const { authStatus, currentUser, activeWorkspaceId, activeSessionId, controlCenterClient, controlCenterUrl, client, executionMode } = get();
  const targetSessionId = activeSessionId?.trim() || null;
  const vncTargetId = targetSessionId || activeWorkspaceId || null;
  const isCloudAuthed = Boolean(
    (authStatus === "authenticated" || currentUser) &&
      vncTargetId &&
      controlCenterClient.getAccessToken()
  );

  const rawVncUrl = interrupt.vncUrl?.trim() || "";
  const isManagedPath = isControlCenterVncUrl(rawVncUrl);
  const shouldUseManagedProxy =
    isManagedPath ||
    (executionMode === "cloud" &&
      Boolean(vncTargetId) &&
      (Boolean(rawVncUrl) || Boolean(get().takeoverVncBaseUrl)));

  if (!shouldUseManagedProxy) {
    return rawVncUrl || null;
  }

  const baseVncUrl = isManagedPath
    ? stripVncTicketParam(rawVncUrl)
    : vncTargetId
      ? (get().takeoverVncBaseUrl ||
          buildControlCenterVncBaseUrl(controlCenterUrl, client.getBaseUrl(), vncTargetId))
      : stripVncTicketParam(get().takeoverVncBaseUrl);

  if (baseVncUrl) {
    set({ takeoverVncBaseUrl: baseVncUrl });
  }

  if (rawVncUrl && hasVncTicketParam(rawVncUrl)) {
    return rawVncUrl;
  }

  if (!isCloudAuthed || !vncTargetId || !baseVncUrl) {
    // 禁止将无票据中控 /vnc/<id> 或裸内网地址留给前端直接连
    set((s) => {
      if (
        s.pendingInterrupt?.kind === "takeover" &&
        s.pendingInterrupt.interruptId === interrupt.interruptId
      ) {
        return {
          pendingInterrupt: { ...s.pendingInterrupt, vncUrl: undefined },
          takeoverVncConnecting: false
        };
      }
      return { takeoverVncConnecting: false };
    });
    return null;
  }

  set({ takeoverVncConnecting: true, takeoverVncDisconnected: false, takeoverVncError: null });
  try {
    const { ticket } = await controlCenterClient.createWsTicket(
      "vnc",
      targetSessionId ? undefined : activeWorkspaceId,
      targetSessionId ?? undefined
    );
    const sep = baseVncUrl.includes("?") ? "&" : "?";
    const authedUrl = `${baseVncUrl}${sep}ticket=${encodeURIComponent(ticket)}`;
    set((s) => {
      if (
        s.pendingInterrupt?.kind === "takeover" &&
        s.pendingInterrupt.interruptId === interrupt.interruptId
      ) {
        return {
          pendingInterrupt: { ...s.pendingInterrupt, vncUrl: authedUrl },
          takeoverVncBaseUrl: baseVncUrl,
          takeoverVncConnecting: false,
          takeoverVncDisconnected: false,
          takeoverVncError: null
        };
      }
      return { takeoverVncConnecting: false };
    });
    return authedUrl;
  } catch (err) {
    const errMsg =
      err instanceof Error ? err.message : "获取远程接管连接票据失败，已切换为引导视图。";
    set((s) => {
      if (
        s.pendingInterrupt?.kind === "takeover" &&
        s.pendingInterrupt.interruptId === interrupt.interruptId
      ) {
        return {
          pendingInterrupt: { ...s.pendingInterrupt, vncUrl: undefined },
          takeoverVncBaseUrl: baseVncUrl,
          takeoverVncConnecting: false,
          takeoverVncDisconnected: true,
          takeoverVncError: errMsg,
          desktopVncError: errMsg
        };
      }
      return {
        takeoverVncConnecting: false,
        takeoverVncDisconnected: true,
        takeoverVncError: errMsg,
        desktopVncError: errMsg
      };
    });
    return null;
  }
}

export const UNAUTHENTICATED_AUTH_RESET = {
  authStatus: "unauthenticated" as const,
  authError: null as string | null,
  sessionRecoveryState: null as SessionAuthRecoveryState | null,
  ssoFlowState: "idle" as SsoFlowState,
  ssoAuthorizeUrl: null as string | null,
  currentUser: null,
  activeOrg: null,
  orgRole: null,
  organizations: [] as OrgMembershipItem[],
  currentSessionId: null as string | null,
  workspaces: [] as WorkspaceSummary[],
  activeWorkspaceId: null as string | null,
  cloudLastActiveSessionId: null as string | null,
  activeCloudSessions: [] as ActiveCloudSessionItem[],
  managedTokenExpiresAt: null as string | null,
  effectiveCatalog: null as EffectiveCatalogResponse | null,
  myUsageRange: "30d" as const,
  myUsageDashboard: null as UsageDashboardStats | null,
  myUsageHeatmap: null as UsageHeatmapResponse | null,
  myUsageLogs: [] as UsageLogRecord[],
  selectedHeatmapDate: null as string | null,
  selectedDateLogs: [] as UsageLogRecord[],
  selectedDateLogsLoading: false,
  selectedDateLogsError: null as string | null,
  myQuotas: [] as MyQuotaStatusItem[],
  myAuthSessions: [] as AuthSessionSummary[],
  localUsageSummary: null as LocalUsageSummary | null,
  localUsageHeatmap: null as LocalUsageHeatmap | null,
  accountUsageLoading: false,
  accountUsageDetailsLoading: false,
  accountUsageError: null as string | null,
  shareModalOpen: false,
  shareTargetArtifactId: null as string | null,
  orgShares: [] as OrgShareSummary[],
  orgSharesLoading: false,
  sharedPreviewOpen: false,
  sharedPreviewLoading: false,
  sharedPreviewError: null as string | null,
  sharedPreviewDetail: null as OrgShareDetail | null,
  mcpOAuthConnections: [] as McpOAuthConnectionSummary[],
  mcpOAuthLoading: false,
  cloudConnections: [] as CloudConnectionSummary[],
  cloudConnectionsLoading: false,
  cloudSyncStatus: "synced" as SessionSyncStatus,
  cloudSyncError: null as string | null,
  lastCloudSyncedAt: null as string | null,
  sessionSyncById: {} as Record<string, Partial<SessionSyncMeta>>,
  sessionSyncConflict: null as SessionSyncConflict | null,
  dismissedSyncBannerSessionId: null as string | null,
  isShowingCachedBucket: false,
  backgroundRefreshError: null as { sessionId?: string | null; message: string } | null,
  bots: [] as BotSummary[],
  orgMembers: [] as OrgDirectoryMember[]
};

/**
 * 同步当前账号云端最近活跃会话 ID 到中控持久化（跨设备登录可自动恢复）。
 * 仅在云端模式且非临时会话时生效；网络异常静默降级不阻断对话主流程。
 * @author ding.shichen
 */
export function persistCloudLastActiveSession(
  get: () => HarnessUiState,
  set: (partial: Partial<HarnessUiState> | ((s: HarnessUiState) => Partial<HarnessUiState>)) => void,
  sessionId: string | null,
  options?: { force?: boolean }
): void {
  const { executionMode, cloudLastActiveSessionId, controlCenterClient } = get();
  if (
    executionMode !== "cloud" ||
    !controlCenterClient.getAccessToken() ||
    typeof controlCenterClient.updateCloudPreferences !== "function"
  ) {
    return;
  }
  if (!options?.force && (cloudLastActiveSessionId ?? null) === sessionId) {
    return;
  }
  const reqPrefSeq = ++storeRuntime.workspacePrefSeq;
  set({ cloudLastActiveSessionId: sessionId });
  void controlCenterClient
    .updateCloudPreferences({
      lastActiveSessionId: sessionId
    })
    .then((updated) => {
      if (reqPrefSeq !== storeRuntime.workspacePrefSeq) return;
      if (get().executionMode !== "cloud") return;
      set({
        cloudLastActiveSessionId: updated?.lastActiveSessionId ?? sessionId
      });
    })
    .catch(() => {});
}

/**
 * 在中控认证拿到凭证后依次拉取组织/工作区数据、同步本地守护进程运行时上下文并完成工作区 RPC 初始化，
 * 确保 client 切换与会话列表就绪后再进入 authenticated 交互态；同时支持解析 `?session=` 云端会话深链。
 * @author ding.shichen
 */
export async function hydrateControlCenterSession(
  get: () => HarnessUiState,
  set: (partial: Partial<HarnessUiState>) => void,
  params: {
    tokens: AuthTokensResponse;
    controlCenterUrl: string;
    executionMode: "cloud" | "local-daemon";
    platformBridge: IPlatformBridge | null;
    seq: number;
  }
): Promise<void> {
  const { tokens, controlCenterUrl, executionMode, platformBridge, seq } = params;
  await platformBridge?.saveAuthSession?.({
    controlCenterUrl,
    refreshToken: tokens.refreshToken
  });
  if (seq !== storeRuntime.bootstrapSeq) return;

  let deepLinkSessionId: string | undefined;
  let deepLinkWorkspaceId: string | undefined;
  let shareId: string | undefined;
  let mcpCode: string | undefined;
  let mcpState: string | undefined;
  if (typeof window !== "undefined") {
    try {
      const currentUrl = new URL(window.location.href);
      deepLinkSessionId = currentUrl.searchParams.get("session")?.trim() || undefined;
      deepLinkWorkspaceId = currentUrl.searchParams.get("workspace")?.trim() || undefined;
      shareId = currentUrl.searchParams.get("share")?.trim() || undefined;
      mcpCode = currentUrl.searchParams.get("mcp_oauth_code")?.trim() || undefined;
      mcpState = currentUrl.searchParams.get("mcp_oauth_state")?.trim() || undefined;
      let urlChanged = false;
      for (const paramKey of [
        "session",
        "workspace",
        "share",
        "mcp_oauth_code",
        "mcp_oauth_state"
      ]) {
        if (currentUrl.searchParams.has(paramKey)) {
          currentUrl.searchParams.delete(paramKey);
          urlChanged = true;
        }
      }
      if (urlChanged) {
        window.history.replaceState({}, "", currentUrl.toString());
      }
    } catch {
      // 忽略非法 URL 解析异常
    }
  }

  const effectiveExecutionMode: "cloud" | "local-daemon" =
    deepLinkSessionId && (executionMode === "cloud" || canSwitchCloudExecutionMode(platformBridge))
      ? "cloud"
      : executionMode;

  const prevUserId = get().currentUser?.id ?? null;
  const prevOrgId = get().activeOrg?.id ?? null;
  if (prevUserId && prevUserId !== tokens.user.id) {
    clearAllSessionBuckets();
  } else if (prevOrgId && prevOrgId !== tokens.activeOrg.id) {
    clearCloudSessionBuckets();
  }

  set({
    authError: null,
    deepLinkError: null,
    executionMode: effectiveExecutionMode,
    currentUser: tokens.user,
    activeOrg: tokens.activeOrg,
    orgRole: tokens.orgRole,
    organizations: tokens.organizations ?? []
  });

  await get().refreshControlCenterData();
  if (seq !== storeRuntime.bootstrapSeq) return;

  let resolvedDeepLinkSessionId: string | undefined;
  if (deepLinkSessionId && effectiveExecutionMode === "cloud") {
    const ccClient = get().controlCenterClient;
    if (typeof ccClient.resolveCloudSession === "function") {
      try {
        const resolved = await ccClient.resolveCloudSession(
          deepLinkSessionId,
          deepLinkWorkspaceId
        );
        if (seq !== storeRuntime.bootstrapSeq) return;
        set({
          deepLinkError: null
        });
        resolvedDeepLinkSessionId = resolved.sessionId;
      } catch (err) {
        if (seq !== storeRuntime.bootstrapSeq) return;
        if (isRevokedCloudSessionError(err)) {
          set({ deepLinkError: null });
        } else {
          const msg =
            err instanceof Error && /[\u4e00-\u9fff]/.test(err.message)
              ? err.message
              : "无法打开指定云端会话：会话不存在或当前账号无权访问。";
          set({ deepLinkError: msg });
        }
      }
    } else {
      resolvedDeepLinkSessionId = deepLinkSessionId;
    }
  }

  // 桌面端支持云端会话时，启动后并行拉取本机守护进程与云端中控两套数据并统一合并展示
  if (canSwitchCloudExecutionMode(platformBridge)) {
    set({
      authStatus: "authenticated",
      authError: null,
      ssoFlowState: "idle",
      ssoAuthorizeUrl: null,
      configTargetMode: "local-daemon"
    });
    await get().bootstrapUnifiedDesktop(
      resolvedDeepLinkSessionId
        ? { preferredCloudSessionId: resolvedDeepLinkSessionId, isDeepLink: true }
        : undefined
    );
    if (seq !== storeRuntime.bootstrapSeq) return;
    if (shareId) {
      void get().openSharedPreview(shareId);
    }
    if (mcpCode && mcpState) {
      void get()
        .completeMcpOAuthCallback({ code: mcpCode, state: mcpState })
        .catch(() => {});
    }
    return;
  }

  const targetUrl =
    effectiveExecutionMode === "local-daemon"
      ? (platformBridge?.localDaemonUrl || platformBridge?.defaultServerUrl || "http://127.0.0.1:14310")
      : controlCenterUrl;
  let precheckedDaemonError: string | undefined;
  let skipEnsureLocalDaemon = false;
  if (effectiveExecutionMode === "local-daemon") {
    if (platformBridge?.ensureLocalDaemon) {
      skipEnsureLocalDaemon = true;
      const daemonCheck = await platformBridge
        .ensureLocalDaemon()
        .catch((err) => ({
          ok: false,
          error: err instanceof Error ? err.message : String(err)
        }));
      if (seq !== storeRuntime.bootstrapSeq) return;
      if (daemonCheck.ok) {
        await get().syncLocalDaemonRuntimeContext();
        if (seq !== storeRuntime.bootstrapSeq) return;
      } else {
        precheckedDaemonError =
          daemonCheck.error?.trim() || "无法启动本地守护进程，请重试或检查设置";
      }
    } else {
      await get().syncLocalDaemonRuntimeContext();
      if (seq !== storeRuntime.bootstrapSeq) return;
    }
  }

  if (effectiveExecutionMode === "cloud") {
    set({
      authStatus: "authenticated",
      authError: null,
      ssoFlowState: "idle",
      ssoAuthorizeUrl: null,
      sessionsLoading: true
    });
  }

  await get().init(
    targetUrl,
    resolvedDeepLinkSessionId || skipEnsureLocalDaemon || precheckedDaemonError
      ? {
          ...(resolvedDeepLinkSessionId
            ? { preferredSessionId: resolvedDeepLinkSessionId, isDeepLink: true }
            : {}),
          ...(skipEnsureLocalDaemon ? { skipEnsureLocalDaemon: true } : {}),
          ...(precheckedDaemonError ? { precheckedDaemonError } : {})
        }
      : undefined
  );
  if (seq !== storeRuntime.bootstrapSeq) return;

  if (effectiveExecutionMode !== "cloud") {
    set({
      authStatus: "authenticated",
      authError: null,
      ssoFlowState: "idle",
      ssoAuthorizeUrl: null
    });
  }

  if (shareId) {
    void get().openSharedPreview(shareId);
  }
  if (mcpCode && mcpState) {
    void get()
      .completeMcpOAuthCallback({ code: mcpCode, state: mcpState })
      .then(() => {
        get().showToast("MCP OAuth 2.0 授权已完成。");
      })
      .catch((err) => {
        get().showToast(
          err instanceof Error ? err.message : "MCP OAuth 2.0 授权完成失败。"
        );
      });
  }
}

/**
 * 执行交互式中控登录或首次管理员初始化，并在初始化失败时清理残留令牌与状态。
 * @author ding.shichen
 */
export async function executeControlCenterSignIn(
  get: () => HarnessUiState,
  set: (partial: Partial<HarnessUiState>) => void,
  authenticate: () => Promise<AuthTokensResponse>
): Promise<void> {
  const { controlCenterClient, platformBridge, controlCenterUrl } = get();
  const executionMode = resolveBridgeRuntimeMode(platformBridge);
  const prevState = get();
  const canRecoverInPlace =
    prevState.authStatus === "authenticated" &&
    prevState.sessionRecoveryState !== null &&
    Boolean(prevState.currentUser?.id);
  const currentBootstrapSeq = ++storeRuntime.bootstrapSeq;
  const tokens = await authenticate();
  if (currentBootstrapSeq !== storeRuntime.bootstrapSeq) return;

  // 若用户在原工作台会话失效提示中以同一账号、同一组织重新登录，原地恢复令牌与订阅，完整保留当前会话、草稿与面板现场
  if (
    canRecoverInPlace &&
    prevState.currentUser?.id === tokens.user.id &&
    prevState.activeOrg?.id === tokens.activeOrg.id
  ) {
    await platformBridge?.saveAuthSession?.({
      controlCenterUrl,
      refreshToken: tokens.refreshToken
    });
    if (currentBootstrapSeq !== storeRuntime.bootstrapSeq) return;
    set({
      authStatus: "authenticated",
      authError: null,
      sessionRecoveryState: null,
      ssoFlowState: "idle",
      ssoAuthorizeUrl: null,
      currentUser: tokens.user,
      activeOrg: tokens.activeOrg,
      orgRole: tokens.orgRole,
      organizations: tokens.organizations ?? prevState.organizations
    });
    const latest = get();
    latest.client.reconnectActiveSubscription(latest.activeSessionId ?? undefined);
    latest.cloudClient?.reconnectActiveSubscription(latest.activeSessionId ?? undefined);
    void latest.refreshControlCenterData().catch(() => {});
    void latest.refreshActiveCloudSessions().catch(() => {});
    void latest.refreshSessions().catch(() => {});
    if (latest.activeSessionId) {
      void latest.refreshBackgroundTasks(latest.activeSessionId).catch(() => {});
    }
    if (latest.executionMode === "local-daemon") {
      void latest.syncLocalDaemonRuntimeContext().catch(() => {});
    }
    latest.showToast("登录会话已恢复");
    return;
  }

  try {
    await hydrateControlCenterSession(get, set, {
      tokens,
      controlCenterUrl,
      executionMode,
      platformBridge,
      seq: currentBootstrapSeq
    });
  } catch (err) {
    if (canRecoverInPlace) {
      set({
        ssoFlowState: "idle",
        ssoAuthorizeUrl: null,
        authError: err instanceof Error ? err.message : String(err)
      });
      throw err;
    }
    controlCenterClient.clearTokens();
    await platformBridge?.saveAuthSession?.(null);
    if (currentBootstrapSeq === storeRuntime.bootstrapSeq) {
      set(UNAUTHENTICATED_AUTH_RESET);
    }
    throw err;
  }
}

export function buildPresetFromCurrentState(
  state: Pick<
    HarnessUiState,
    | "environment"
    | "settings"
    | "sessions"
    | "activeSessionId"
    | "pendingSessionPermissionMode"
    | "executionMode"
  >,
  meta: { id: string; name: string; createdAt: string }
): EnvironmentPreset {
  const {
    environment,
    settings,
    sessions,
    activeSessionId,
    pendingSessionPermissionMode,
    executionMode
  } = state;
  if (!environment) {
    throw new Error("当前运行环境信息尚未就绪。");
  }
  const activeSession = sessions.find((item) => item.id === activeSessionId);
  const permissionMode =
    activeSession?.permissionMode ??
    pendingSessionPermissionMode ??
    settings?.permissionMode ??
    "auto";
  const workspaceRoots =
    environment.workspaceRoots.length > 0
      ? environment.workspaceRoots
      : environment.activeRoot
        ? [environment.activeRoot]
        : [];
  const visibleServers =
    executionMode === "cloud"
      ? filterCloudAllowedMcpServers(settings?.mcpServers ?? [])
      : (settings?.mcpServers ?? []);
  return {
    id: meta.id,
    name: meta.name,
    workspaceRoots,
    connectorIds: visibleServers.filter((s) => s.enabled).map((s) => s.id),
    permissionMode,
    createdAt: meta.createdAt
  };
}

export async function syncPresetMcpConnectors(
  get: () => HarnessUiState,
  set: (partial: Partial<HarnessUiState>) => void,
  preset: EnvironmentPreset
): Promise<void> {
  const { client, executionMode } = get();
  const currentSettings = get().settings;
  if (!currentSettings) return;
  const desiredIds = new Set(preset.connectorIds);
  const candidateServers =
    executionMode === "cloud"
      ? filterCloudAllowedMcpServers(currentSettings.mcpServers ?? [])
      : (currentSettings.mcpServers ?? []);
  const changedServers = candidateServers.filter(
    (srv) => srv.enabled !== desiredIds.has(srv.id)
  );
  if (changedServers.length === 0) return;
  for (const srv of changedServers) {
    await client.call("mcp.toggle", {
      id: srv.id,
      enabled: desiredIds.has(srv.id)
    });
  }
  const refreshedSettings = await client.call("settings.get");
  set({ settings: refreshedSettings });
  await refreshBaselineContext(get, set);
}
