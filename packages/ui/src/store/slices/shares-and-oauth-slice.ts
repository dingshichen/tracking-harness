import type {
  StartCloudConnectionOAuthResponse
} from "@tracking-harness/protocol";
import type {
  HarnessStoreSlice
} from "../types.js";

type SharesAndOAuthSliceKeys =
  | "shareModalOpen"
  | "shareModalKind"
  | "shareTargetArtifactId"
  | "orgShares"
  | "orgSharesLoading"
  | "sharedPreviewOpen"
  | "sharedPreviewLoading"
  | "sharedPreviewError"
  | "sharedPreviewDetail"
  | "mcpOAuthConnections"
  | "mcpOAuthLoading"
  | "cloudConnections"
  | "cloudConnectionsLoading"
  | "openShareModal"
  | "closeShareModal"
  | "createOrgShare"
  | "loadOrgShares"
  | "revokeOrgShare"
  | "openSharedPreview"
  | "closeSharedPreview"
  | "loadMcpOAuthConnections"
  | "startMcpOAuthFlow"
  | "completeMcpOAuthCallback"
  | "refreshMcpOAuthConnection"
  | "revokeMcpOAuthConnection"
  | "loadCloudConnections"
  | "startCloudConnectionOAuth"
  | "completeCloudConnectionOAuth"
  | "connectCloudConnectionPat"
  | "disconnectCloudConnection";

export const createSharesAndOAuthSlice: HarnessStoreSlice<SharesAndOAuthSliceKeys> = (set, get) => ({
  shareModalOpen: false,

  shareModalKind: "session",

  shareTargetArtifactId: null,

  orgShares: [],

  orgSharesLoading: false,

  sharedPreviewOpen: false,

  sharedPreviewLoading: false,

  sharedPreviewError: null,

  sharedPreviewDetail: null,

  mcpOAuthConnections: [],

  mcpOAuthLoading: false,

  cloudConnections: [],

  cloudConnectionsLoading: false,

  openShareModal: (kind, artifactId = null) => {
    const { activeEphemeralSession, pendingSessionIsEphemeral, showToast } = get();
    if (activeEphemeralSession || pendingSessionIsEphemeral) {
      showToast("临时会话禁止组织内分享，请改用普通会话。");
      return;
    }
    set({
      shareModalOpen: true,
      shareModalKind: kind,
      shareTargetArtifactId: artifactId ?? null
    });
  },

  closeShareModal: () => {
    set({ shareModalOpen: false, shareTargetArtifactId: null });
  },

  createOrgShare: async (input) => {
    const { controlCenterClient } = get();
    if (typeof controlCenterClient.createOrgShare !== "function") {
      throw new Error("当前运行环境不支持组织内分享功能。");
    }
    const summary = await controlCenterClient.createOrgShare(input);
    set((s) => ({
      orgShares: [summary, ...s.orgShares.filter((item) => item.id !== summary.id)]
    }));
    return summary;
  },

  loadOrgShares: async (scope = "org") => {
    const { controlCenterClient } = get();
    if (
      !controlCenterClient.getAccessToken() ||
      typeof controlCenterClient.listOrgShares !== "function"
    ) {
      return;
    }
    set({ orgSharesLoading: true });
    try {
      const orgShares = await controlCenterClient.listOrgShares(scope);
      set({ orgShares, orgSharesLoading: false });
    } catch {
      set({ orgSharesLoading: false });
    }
  },

  revokeOrgShare: async (shareId) => {
    const { controlCenterClient } = get();
    if (typeof controlCenterClient.revokeOrgShare !== "function") {
      throw new Error("当前运行环境不支持撤销分享。");
    }
    const updated = await controlCenterClient.revokeOrgShare(shareId);
    set((s) => ({
      orgShares: s.orgShares.map((item) => (item.id === shareId ? updated : item)),
      sharedPreviewDetail:
        s.sharedPreviewDetail?.id === shareId
          ? { ...s.sharedPreviewDetail, ...updated }
          : s.sharedPreviewDetail
    }));
  },

  openSharedPreview: async (shareId) => {
    const { controlCenterClient } = get();
    set({
      sharedPreviewOpen: true,
      sharedPreviewLoading: true,
      sharedPreviewError: null,
      sharedPreviewDetail: null
    });
    if (typeof controlCenterClient.getOrgShare !== "function") {
      set({
        sharedPreviewLoading: false,
        sharedPreviewError: "当前运行环境不支持只读分享预览。"
      });
      return;
    }
    try {
      const detail = await controlCenterClient.getOrgShare(shareId);
      set({
        sharedPreviewLoading: false,
        sharedPreviewError: null,
        sharedPreviewDetail: detail
      });
    } catch (err) {
      set({
        sharedPreviewLoading: false,
        sharedPreviewError:
          err instanceof Error ? err.message : "无法读取只读分享内容，请确认权限和链接有效期。",
        sharedPreviewDetail: null
      });
    }
  },

  closeSharedPreview: () => {
    set({
      sharedPreviewOpen: false,
      sharedPreviewLoading: false,
      sharedPreviewError: null,
      sharedPreviewDetail: null
    });
  },

  loadMcpOAuthConnections: async () => {
    const { controlCenterClient } = get();
    if (
      !controlCenterClient.getAccessToken() ||
      typeof controlCenterClient.listMcpOAuthConnections !== "function"
    ) {
      return;
    }
    set({ mcpOAuthLoading: true });
    try {
      const connections = await controlCenterClient.listMcpOAuthConnections();
      set({ mcpOAuthConnections: connections, mcpOAuthLoading: false });
    } catch {
      set({ mcpOAuthLoading: false });
    }
  },

  startMcpOAuthFlow: async (input) => {
    const { controlCenterClient } = get();
    if (typeof controlCenterClient.startMcpOAuth !== "function") {
      throw new Error("当前中控客户端不支持 MCP OAuth 2.0 授权。");
    }
    const res = await controlCenterClient.startMcpOAuth(input);
    set((s) => ({
      mcpOAuthConnections: [
        res.connection,
        ...s.mcpOAuthConnections.filter((c) => c.mcpServerId !== res.connection.mcpServerId)
      ]
    }));
    return res;
  },

  completeMcpOAuthCallback: async (input) => {
    const { controlCenterClient } = get();
    if (typeof controlCenterClient.completeMcpOAuthCallback !== "function") {
      throw new Error("当前中控客户端不支持 MCP OAuth 2.0 回调交换。");
    }
    const conn = await controlCenterClient.completeMcpOAuthCallback(input);
    set((s) => ({
      mcpOAuthConnections: [
        conn,
        ...s.mcpOAuthConnections.filter((c) => c.mcpServerId !== conn.mcpServerId)
      ]
    }));
    return conn;
  },

  refreshMcpOAuthConnection: async (mcpServerId) => {
    const { controlCenterClient } = get();
    if (typeof controlCenterClient.refreshMcpOAuthConnection !== "function") {
      throw new Error("当前中控客户端不支持刷新 MCP OAuth 2.0 令牌。");
    }
    const conn = await controlCenterClient.refreshMcpOAuthConnection(mcpServerId);
    set((s) => ({
      mcpOAuthConnections: [
        conn,
        ...s.mcpOAuthConnections.filter((c) => c.mcpServerId !== conn.mcpServerId)
      ]
    }));
    return conn;
  },

  revokeMcpOAuthConnection: async (mcpServerId) => {
    const { controlCenterClient } = get();
    if (typeof controlCenterClient.revokeMcpOAuthConnection !== "function") {
      throw new Error("当前中控客户端不支持撤销 MCP OAuth 2.0 授权。");
    }
    await controlCenterClient.revokeMcpOAuthConnection(mcpServerId);
    set((s) => ({
      mcpOAuthConnections: s.mcpOAuthConnections.map((c) =>
        c.mcpServerId === mcpServerId
          ? {
              ...c,
              status: "revoked",
              hasAccessToken: false,
              hasRefreshToken: false,
              tokenMasked: null
            }
          : c
      )
    }));
  },

  loadCloudConnections: async () => {
    const { controlCenterClient } = get();
    if (
      typeof controlCenterClient?.getAccessToken !== "function" ||
      !controlCenterClient.getAccessToken() ||
      typeof controlCenterClient.listCloudConnections !== "function"
    ) {
      return;
    }
    set({ cloudConnectionsLoading: true });
    try {
      const list = await controlCenterClient.listCloudConnections();
      set({ cloudConnections: list, cloudConnectionsLoading: false });
    } catch {
      set({ cloudConnectionsLoading: false });
    }
  },

  startCloudConnectionOAuth: async (providerId) => {
    const { controlCenterClient, platformBridge } = get();
    if (typeof controlCenterClient.startCloudConnectionOAuth !== "function") {
      throw new Error("当前环境不支持一键连接。");
    }

    const useDesktopLoopback = Boolean(
      platformBridge?.isDesktop &&
        platformBridge.startSsoLoopback &&
        platformBridge.awaitSsoLoopback &&
        platformBridge.openExternalUrl
    );

    if (useDesktopLoopback && platformBridge) {
      const loopback = await platformBridge.startSsoLoopback!();
      let res: StartCloudConnectionOAuthResponse;
      try {
        res = await controlCenterClient.startCloudConnectionOAuth(providerId, {
          clientType: "desktop",
          loopbackUri: loopback.redirectUri
        });
      } catch (err) {
        await platformBridge.cancelSsoLoopback?.().catch(() => {});
        throw err;
      }
      set((s) => ({
        cloudConnections: [
          res.connection,
          ...s.cloudConnections.filter((c) => c.id !== res.connection.id)
        ]
      }));
      await platformBridge.openExternalUrl!(res.authorizeUrl);
      void (async () => {
        try {
          const cb = await platformBridge.awaitSsoLoopback!(res.state, 300_000);
          if (cb.error) {
            get().showToast(`连接 ${res.connection.name} 失败：${cb.errorDescription || cb.error}`);
            await get().loadCloudConnections();
            return;
          }
          if (cb.code && cb.state === res.state) {
            await get().completeCloudConnectionOAuth(providerId, {
              state: cb.state,
              code: cb.code
            });
            get().showToast(`已连接 ${res.connection.name}`);
          }
        } catch {
          // 忽略超时或用户取消回环监听
        } finally {
          await platformBridge.cancelSsoLoopback?.().catch(() => {});
        }
      })();
      return res;
    }

    const openerOrigin =
      typeof window !== "undefined" && /^https?:\/\//i.test(window.location.origin)
        ? window.location.origin
        : undefined;
    const res = await controlCenterClient.startCloudConnectionOAuth(providerId, {
      clientType: "web",
      ...(openerOrigin ? { openerOrigin } : {})
    });
    set((s) => ({
      cloudConnections: [
        res.connection,
        ...s.cloudConnections.filter((c) => c.id !== res.connection.id)
      ]
    }));
    if (typeof window !== "undefined" && typeof window.open === "function") {
      const width = 640;
      const height = 760;
      const left = Math.max(0, Math.round(window.screenX + (window.outerWidth - width) / 2));
      const top = Math.max(0, Math.round(window.screenY + (window.outerHeight - height) / 2));
      const popup = window.open(
        res.authorizeUrl,
        "tracking-harness-cloud-connection",
        `popup=yes,width=${width},height=${height},left=${left},top=${top}`
      );
      if (!popup) {
        throw new Error("授权窗口被浏览器拦截，请允许弹窗后重试，或使用个人访问令牌。");
      }
    }
    return res;
  },

  completeCloudConnectionOAuth: async (providerId, input) => {
    const { controlCenterClient, connected, executionMode, client } = get();
    if (typeof controlCenterClient.completeCloudConnectionOAuth !== "function") {
      throw new Error("当前环境不支持完成连接授权。");
    }
    const conn = await controlCenterClient.completeCloudConnectionOAuth(providerId, input);
    set((s) => ({
      cloudConnections: [conn, ...s.cloudConnections.filter((c) => c.id !== conn.id)]
    }));
    if (executionMode === "local-daemon") {
      await get().syncLocalDaemonRuntimeContext();
    }
    if (connected && (executionMode === "cloud" || executionMode === "local-daemon")) {
      await client
        .call("settings.get")
        .then((nextSettings) => set({ settings: nextSettings }))
        .catch(() => {});
    }
    return conn;
  },

  connectCloudConnectionPat: async (providerId, token) => {
    const { controlCenterClient, connected, executionMode, client } = get();
    if (typeof controlCenterClient.connectCloudConnectionPat !== "function") {
      throw new Error("当前环境不支持个人访问令牌连接。");
    }
    const conn = await controlCenterClient.connectCloudConnectionPat(providerId, token);
    set((s) => ({
      cloudConnections: [conn, ...s.cloudConnections.filter((c) => c.id !== conn.id)]
    }));
    if (executionMode === "local-daemon") {
      await get().syncLocalDaemonRuntimeContext();
    }
    if (connected && (executionMode === "cloud" || executionMode === "local-daemon")) {
      await client
        .call("settings.get")
        .then((nextSettings) => set({ settings: nextSettings }))
        .catch(() => {});
    }
    return conn;
  },

  disconnectCloudConnection: async (providerId) => {
    const { controlCenterClient, connected, executionMode, client } = get();
    if (typeof controlCenterClient.disconnectCloudConnection !== "function") {
      throw new Error("当前环境不支持断开连接。");
    }
    const conn = await controlCenterClient.disconnectCloudConnection(providerId);
    set((s) => ({
      cloudConnections: [conn, ...s.cloudConnections.filter((c) => c.id !== conn.id)]
    }));
    if (executionMode === "local-daemon") {
      await get().syncLocalDaemonRuntimeContext();
    }
    if (connected && (executionMode === "cloud" || executionMode === "local-daemon")) {
      await client
        .call("settings.get")
        .then((nextSettings) => set({ settings: nextSettings }))
        .catch(() => {});
    }
    return conn;
  }
});
