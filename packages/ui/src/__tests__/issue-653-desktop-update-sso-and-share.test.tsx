// @vitest-environment happy-dom
import React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { OrgShareSummary } from "@tracking-harness/protocol";
import { createBrowserPlatformBridge, type IPlatformBridge } from "../bridge/platform-bridge.js";
import { DesktopUpdateBanner, hasRunningLocalTasks } from "../components/DesktopUpdateBanner.js";
import { LoginView } from "../components/LoginView.js";
import { buildShareLink, canRevokeOrgShare, OrgShareModal } from "../components/OrgShareModals.js";
import { useHarnessStore } from "../store/useHarnessStore.js";

function createDesktopBridge(overrides: Partial<IPlatformBridge> = {}): IPlatformBridge {
  return createBrowserPlatformBridge({
    platform: "windows",
    isDesktop: true,
    runtimeMode: "local-daemon",
    defaultServerUrl: "http://127.0.0.1:14310",
    localDaemonUrl: "http://127.0.0.1:14310",
    defaultControlCenterUrl: "http://172.31.128.29:17721",
    defaultControlCenterPortalUrl: "http://172.31.128.29:17722",
    appVersion: "0.1.0",
    ensureLocalDaemon: vi.fn(async () => ({ ok: true, url: "http://127.0.0.1:14310" })),
    checkForAppUpdate: vi.fn(async () => ({ available: false, currentVersion: "0.1.0" })),
    downloadAppUpdate: vi.fn(async () => ({ version: "0.1.5", totalBytes: 2048 })),
    installAppUpdate: vi.fn(async () => {}),
    ...overrides
  });
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("Issue #653 desktop update recovery, error banner, SSO fallback & org share fixes", () => {
  it("recovers local daemon and reconnects when installAppUpdate fails in standalone and unified desktop modes", async () => {
    const prev = useHarnessStore.getState();
    const realActions = {
      retryLocalDaemonConnection: prev.retryLocalDaemonConnection,
      syncLocalDaemonRuntimeContext: prev.syncLocalDaemonRuntimeContext,
      init: prev.init
    };

    try {
      // 1. 单机桌面模式：安装失败后回退 ready 保留错误，并调用 ensureLocalDaemon + sync + init 重连
      const ensureLocalDaemon = vi.fn(async () => ({ ok: true, url: "http://127.0.0.1:14310" }));
      const syncLocalDaemonRuntimeContext = vi.fn(async () => {});
      const initMock = vi.fn(async () => {});
      const standaloneBridge = createDesktopBridge({
        supportsCloudSessions: false,
        ensureLocalDaemon,
        installAppUpdate: vi.fn(async () => {
          throw new Error("安装更新失败：用户取消了 UAC 授权");
        })
      });

      useHarnessStore.setState({
        platformBridge: standaloneBridge,
        authStatus: "authenticated",
        executionMode: "local-daemon",
        appUpdateStatus: "ready",
        availableAppUpdate: { version: "0.1.5", currentVersion: "0.1.0" },
        appUpdateError: null,
        syncLocalDaemonRuntimeContext,
        init: initMock
      });

      await act(async () => {
        await useHarnessStore.getState().installAppUpdate();
      });

      expect(useHarnessStore.getState().appUpdateStatus).toBe("ready");
      expect(useHarnessStore.getState().appUpdateError).toContain("用户取消了 UAC 授权");
      expect(ensureLocalDaemon).toHaveBeenCalledTimes(1);
      expect(syncLocalDaemonRuntimeContext).toHaveBeenCalledTimes(1);
      expect(initMock).toHaveBeenCalledWith("http://127.0.0.1:14310", {
        preserveCachedState: true,
        skipEnsureLocalDaemon: true
      });

      // 2. 统一桌面模式：安装失败后调用 retryLocalDaemonConnection 重连本机守护进程
      const retryLocalDaemonConnection = vi.fn(async () => {});
      const unifiedBridge = createDesktopBridge({
        supportsCloudSessions: true,
        installAppUpdate: vi.fn(async () => {
          throw new Error("安装更新失败：安装包文件被占用");
        })
      });

      useHarnessStore.setState({
        platformBridge: unifiedBridge,
        authStatus: "authenticated",
        executionMode: "cloud",
        appUpdateStatus: "ready",
        availableAppUpdate: { version: "0.1.5", currentVersion: "0.1.0" },
        appUpdateError: null,
        retryLocalDaemonConnection
      });

      await act(async () => {
        await useHarnessStore.getState().installAppUpdate();
      });

      expect(useHarnessStore.getState().appUpdateStatus).toBe("ready");
      expect(useHarnessStore.getState().appUpdateError).toContain("安装包文件被占用");
      expect(retryLocalDaemonConnection).toHaveBeenCalledTimes(1);
    } finally {
      useHarnessStore.setState(realActions);
    }
  });

  it("keeps DesktopUpdateBanner visible on download error with retry/dismiss and guards running localSessions & backgroundTasks", async () => {
    let downloadAttempt = 0;
    const downloadMock = vi.fn(async () => {
      downloadAttempt += 1;
      if (downloadAttempt === 1) {
        throw new Error("网络连接中断，下载失败");
      }
      return { version: "0.2.0", totalBytes: 4096 };
    });
    const installMock = vi.fn(async () => {});
    const bridge = createDesktopBridge({
      supportsCloudSessions: true,
      downloadAppUpdate: downloadMock,
      installAppUpdate: installMock
    });

    useHarnessStore.setState({
      platformBridge: bridge,
      executionMode: "cloud",
      activeSessionStatus: "idle",
      sessions: [],
      localSessions: [],
      sessionOriginById: {},
      backgroundTasks: [],
      appUpdateStatus: "available",
      availableAppUpdate: { version: "0.2.0", currentVersion: "0.1.0" },
      appUpdateProgress: null,
      appUpdateError: null,
      dismissedAppUpdateVersion: null
    });

    render(<DesktopUpdateBanner placement="workbench" />);

    // 首次下载失败 -> 进入 error 状态，横幅不可蒸发，展示错误文案与重试/关闭按钮
    fireEvent.click(screen.getByTestId("desktop-update-banner-download"));
    await waitFor(() => {
      expect(useHarnessStore.getState().appUpdateStatus).toBe("error");
      expect(screen.getByTestId("desktop-update-banner")).toBeTruthy();
      expect(screen.getByTestId("desktop-update-banner-error").textContent).toContain(
        "网络连接中断，下载失败"
      );
      expect(screen.getByTestId("desktop-update-banner-retry")).toBeTruthy();
      expect(screen.getByTestId("desktop-update-banner-dismiss")).toBeTruthy();
    });

    // 点击重试后成功进入 ready
    fireEvent.click(screen.getByTestId("desktop-update-banner-retry"));
    await waitFor(() => {
      expect(downloadMock).toHaveBeenCalledTimes(2);
      expect(useHarnessStore.getState().appUpdateStatus).toBe("ready");
      expect(screen.getByTestId("desktop-update-banner-restart")).toBeTruthy();
    });

    // 1. 统一桌面下当前在 cloud 视图，但 localSessions 有运行中任务 -> 必须拦截并弹二次确认
    expect(
      hasRunningLocalTasks({
        executionMode: "cloud",
        activeSessionStatus: "idle",
        sessions: [],
        localSessions: [{ status: "running" }],
        backgroundTasks: []
      })
    ).toBe(true);

    // 2. 当前 local-daemon 会话 idle，但存在运行中的 backgroundTasks -> 必须拦截
    expect(
      hasRunningLocalTasks({
        executionMode: "local-daemon",
        activeSessionStatus: "idle",
        sessions: [{ id: "s1", status: "idle" }],
        localSessions: [{ status: "idle" }],
        backgroundTasks: [{ status: "running" }]
      })
    ).toBe(true);

    // 3. 仅有云端会话在运行、无本机任务运行 -> 不误拦截
    expect(
      hasRunningLocalTasks({
        executionMode: "local-daemon",
        activeSessionStatus: "idle",
        sessions: [{ id: "cloud-1", status: "running" }],
        localSessions: [{ status: "idle" }],
        sessionOriginById: { "cloud-1": "cloud" },
        backgroundTasks: [{ status: "completed" }]
      })
    ).toBe(false);

    // 通过 UI 点击「立即重启更新」验证云端视图下 localSessions 运行中会被拦截弹确认窗
    act(() => {
      useHarnessStore.setState({
        executionMode: "cloud",
        activeSessionStatus: "idle",
        localSessions: [
          {
            id: "local-running-1",
            title: "本地编译任务",
            status: "running",
            permissionMode: "auto",
            workspaceRoot: "/repo",
            lastSeq: 1,
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString()
          }
        ]
      });
    });

    fireEvent.click(screen.getByTestId("desktop-update-banner-restart"));
    expect(installMock).not.toHaveBeenCalled();
    expect(screen.getByTestId("desktop-update-confirm-restart")).toBeTruthy();
  });

  it("preserves SSO loopback listener and manual authorize URL in LoginView when openExternalUrl fails", async () => {
    const prev = useHarnessStore.getState();
    const realActions = {
      checkControlCenterStatus: prev.checkControlCenterStatus,
      completeSsoExchange: prev.completeSsoExchange
    };

    let resolveLoopback: ((payload: { code: string; state: string }) => void) | null = null;
    let capturedExpectedState = "";
    const startSsoLoopback = vi.fn(async () => ({
      port: 54329,
      redirectUri: "http://127.0.0.1:54329/auth/callback"
    }));
    const cancelSsoLoopback = vi.fn(async () => {});
    const openExternalUrl = vi.fn(async () => {
      throw new Error("在 Linux 上打开浏览器失败：xdg-open not found");
    });
    const awaitSsoLoopback = vi.fn(
      (expectedState: string) =>
        new Promise<{ code: string; state: string }>((resolve) => {
          capturedExpectedState = expectedState;
          resolveLoopback = resolve;
        })
    );
    const completeSsoExchange = vi.fn(async () => {
      useHarnessStore.setState({ authStatus: "authenticated", ssoFlowState: "idle" });
    });

    const bridge = createDesktopBridge({
      startSsoLoopback,
      awaitSsoLoopback,
      cancelSsoLoopback,
      openExternalUrl
    });

    try {
      useHarnessStore.setState({
        authStatus: "unauthenticated",
        authError: null,
        ssoFlowState: "idle",
        ssoAuthorizeUrl: null,
        controlCenterUrl: "http://172.31.128.29:17721",
        controlCenterPortalUrl: "http://172.31.128.29:17722",
        platformBridge: bridge,
        checkControlCenterStatus: vi.fn(async () => ({
          initialized: true,
          oidcEnabled: false,
          registrationAllowed: false,
          portalUrl: "http://172.31.128.29:17722"
        })),
        completeSsoExchange
      });

      render(<LoginView platformBridge={bridge} />);

      await waitFor(() => {
        expect((screen.getByTestId("sso-browser-login-btn") as HTMLButtonElement).disabled).toBe(
          false
        );
      });

      fireEvent.click(screen.getByTestId("sso-browser-login-btn"));

      // openExternalUrl 抛错后：不得取消回环监听，保持 waiting_browser + ssoAuthorizeUrl，并在 LoginView 立即展示手动复制框与错误提示
      await waitFor(() => {
        expect(openExternalUrl).toHaveBeenCalledTimes(1);
        expect(awaitSsoLoopback).toHaveBeenCalledTimes(1);
        expect(cancelSsoLoopback).not.toHaveBeenCalled();
        expect(useHarnessStore.getState().ssoFlowState).toBe("waiting_browser");
        expect(useHarnessStore.getState().ssoAuthorizeUrl).toContain(
          "http://172.31.128.29:17722/sso/authorize"
        );
        expect(screen.getByTestId("sso-waiting-browser-panel")).toBeTruthy();
        expect(screen.getByTestId("sso-browser-open-error").textContent).toContain("复制下方链接");
        expect(screen.getByTestId("sso-manual-url-box").textContent).toContain("/sso/authorize");
      });

      // 用户手动复制链接在浏览器中完成授权后，回环监听收到回调并完成换取登录
      await act(async () => {
        resolveLoopback?.({ code: "sso_manual_fallback_code", state: capturedExpectedState });
      });

      await waitFor(() => {
        expect(completeSsoExchange).toHaveBeenCalledWith(
          expect.objectContaining({
            code: "sso_manual_fallback_code",
            redirectUri: "http://127.0.0.1:54329/auth/callback",
            clientType: "desktop"
          })
        );
      });
    } finally {
      useHarnessStore.setState(realActions);
    }
  });

  it("generates reachable http(s) share links on desktop, enforces revoke confirmation, and gates revoke buttons by role", async () => {
    // 1. 纯函数验证桌面端 / tauri:// / tauri.localhost / 反代域名 / Web 端 URL 推导
    expect(
      buildShareLink("shr-1", {
        isDesktop: true,
        currentHref: "tauri://localhost/",
        controlCenterUrl: "http://172.31.128.29:17721",
        controlCenterPortalUrl: "http://172.31.128.29:17722"
      })
    ).toBe("http://172.31.128.29:17723/?share=shr-1");

    expect(
      buildShareLink("shr-2", {
        isDesktop: true,
        currentHref: "http://tauri.localhost/index.html",
        controlCenterUrl: "http://172.31.128.29:17721",
        controlCenterPortalUrl: null
      })
    ).toBe("http://172.31.128.29:17723/?share=shr-2");

    expect(
      buildShareLink("shr-3", {
        isDesktop: true,
        currentHref: "tauri://localhost/",
        controlCenterUrl: "https://api.acme.example",
        controlCenterPortalUrl: "https://portal.acme.example"
      })
    ).toBe("https://portal.acme.example/?share=shr-3");

    expect(
      buildShareLink("shr-4", {
        isDesktop: false,
        currentHref: "https://web.acme.example/workspace?foo=1#top",
        controlCenterUrl: "https://api.acme.example",
        controlCenterPortalUrl: "https://portal.acme.example"
      })
    ).toBe("https://web.acme.example/workspace?share=shr-4");

    // 2. 权限裁剪纯函数断言
    const ownShare = { status: "active" as const, creatorUserId: "u-alice" };
    const otherShare = { status: "active" as const, creatorUserId: "u-bob" };
    expect(canRevokeOrgShare(ownShare, { id: "u-alice", platformRole: "user" }, "member")).toBe(
      true
    );
    expect(canRevokeOrgShare(otherShare, { id: "u-alice", platformRole: "user" }, "member")).toBe(
      false
    );
    expect(canRevokeOrgShare(otherShare, { id: "u-alice", platformRole: "user" }, "auditor")).toBe(
      false
    );
    expect(canRevokeOrgShare(otherShare, { id: "u-alice", platformRole: "user" }, "org_admin")).toBe(
      true
    );
    expect(
      canRevokeOrgShare(otherShare, { id: "u-alice", platformRole: "platform_admin" }, "member")
    ).toBe(true);

    // 3. 组件集成测试：桌面端链接、权限裁剪与二次确认撤销
    const now = new Date().toISOString();
    const aliceShare: OrgShareSummary = {
      id: "shr-alice",
      orgId: "org-1",
      creatorUserId: "u-alice",
      creatorEmail: "alice@acme.test",
      creatorDisplayName: "Alice",
      kind: "session",
      title: "Alice 的排查记录",
      status: "active",
      expiresAt: null,
      revokedAt: null,
      viewCount: 1,
      lastViewedAt: now,
      isExpired: false,
      createdAt: now,
      updatedAt: now
    };
    const bobShare: OrgShareSummary = {
      id: "shr-bob",
      orgId: "org-1",
      creatorUserId: "u-bob",
      creatorEmail: "bob@acme.test",
      creatorDisplayName: "Bob",
      kind: "session",
      title: "Bob 的复盘记录",
      status: "active",
      expiresAt: null,
      revokedAt: null,
      viewCount: 3,
      lastViewedAt: now,
      isExpired: false,
      createdAt: now,
      updatedAt: now
    };

    const mockCc = {
      getAccessToken: () => "tok-653",
      createOrgShare: vi.fn(async () => aliceShare),
      listOrgShares: vi.fn(async () => [aliceShare, bobShare]),
      getOrgShare: vi.fn(),
      revokeOrgShare: vi.fn(async (id: string) => ({
        ...(id === aliceShare.id ? aliceShare : bobShare),
        status: "revoked" as const,
        revokedAt: now
      }))
    };

    const desktopBridge = createDesktopBridge({
      defaultControlCenterUrl: "http://172.31.128.29:17721",
      defaultControlCenterPortalUrl: "http://172.31.128.29:17722"
    });

    useHarnessStore.setState({
      platformBridge: desktopBridge,
      controlCenterClient: mockCc as never,
      controlCenterUrl: "http://172.31.128.29:17721",
      controlCenterPortalUrl: "http://172.31.128.29:17722",
      authStatus: "authenticated",
      currentUser: {
        id: "u-alice",
        email: "alice@acme.test",
        displayName: "Alice",
        platformRole: "user",
        status: "active",
        createdAt: now
      },
      orgRole: "auditor",
      sessions: [
        {
          id: "sess-1",
          title: "排查记录",
          status: "idle",
          permissionMode: "auto",
          workspaceRoot: "/repo",
          lastSeq: 1,
          createdAt: now,
          updatedAt: now
        }
      ],
      activeSessionId: "sess-1",
      messages: [
        {
          id: "m1",
          role: "user",
          text: "请帮我分析日志",
          toolCalls: [],
          artifacts: [],
          diffs: [],
          createdAt: now
        }
      ],
      artifacts: [],
      orgShares: [aliceShare, bobShare],
      shareModalOpen: true,
      shareModalKind: "session"
    });

    render(<OrgShareModal />);

    await waitFor(() => {
      expect(mockCc.listOrgShares).toHaveBeenCalledTimes(1);
    });

    // 创建分享后，桌面端展示的链接必须是可访问的 http(s) 地址，绝非 tauri://
    fireEvent.click(screen.getByTestId("create-org-share-btn"));
    await waitFor(() => {
      const banner = screen.getByTestId("created-org-share-banner");
      expect(banner.textContent).toContain("http://172.31.128.29:17723/?share=shr-alice");
      expect(banner.textContent).not.toContain("tauri://");
    });

    // 全组织视图下：审计员 Alice 可看到自己链接的撤销按钮，但看不到 Bob 链接的撤销按钮
    expect(screen.getByTestId("revoke-org-share-shr-alice")).toBeTruthy();
    expect(screen.queryByTestId("revoke-org-share-shr-bob")).toBeNull();

    // 点击撤销按钮必须先弹二次确认框，不能直接撤销
    fireEvent.click(screen.getByTestId("revoke-org-share-shr-alice"));
    expect(mockCc.revokeOrgShare).not.toHaveBeenCalled();
    expect(screen.getByTestId("org-share-revoke-confirm-dialog")).toBeTruthy();

    // 点击取消不调用撤销接口
    fireEvent.click(screen.getByTestId("org-share-revoke-cancel-btn"));
    expect(screen.queryByTestId("org-share-revoke-confirm-dialog")).toBeNull();
    expect(mockCc.revokeOrgShare).not.toHaveBeenCalled();

    // 再次点击撤销并确认，才真正调用 revokeOrgShare
    fireEvent.click(screen.getByTestId("revoke-org-share-shr-alice"));
    fireEvent.click(screen.getByTestId("org-share-revoke-confirm-btn"));
    await waitFor(() => {
      expect(mockCc.revokeOrgShare).toHaveBeenCalledWith("shr-alice");
    });

    // 切换为组织管理员后，他人链接（Bob）也展示撤销按钮
    act(() => {
      useHarnessStore.setState({ orgRole: "org_admin" });
    });
    expect(screen.getByTestId("revoke-org-share-shr-bob")).toBeTruthy();
  });
});
