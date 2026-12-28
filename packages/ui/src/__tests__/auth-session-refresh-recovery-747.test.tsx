// @vitest-environment happy-dom
import React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { AuthTokensResponse, SessionSummary } from "@tracking-harness/protocol";
import { ControlCenterClient } from "../client/control-center-client.js";
import { HarnessRpcClient } from "../client/harness-client.js";
import type { IPlatformBridge } from "../bridge/platform-bridge.js";
import { WorkbenchLayout } from "../components/WorkbenchLayout.js";
import { useHarnessStore } from "../store/useHarnessStore.js";
import { registerUiWorkbenchHooks } from "./helpers/ui-test-helpers.js";

registerUiWorkbenchHooks();

function makeFakeJwt(expSecFromNow: number): string {
  const header = btoa(JSON.stringify({ alg: "HS256", typ: "JWT" }))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
  const payload = btoa(
    JSON.stringify({
      sub: "usr_747",
      exp: Math.floor(Date.now() / 1000) + expSecFromNow
    })
  )
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
  return `${header}.${payload}.sig`;
}

function makeTokens(accessToken: string, refreshToken: string, expiresInSec = 900): AuthTokensResponse {
  const now = "2026-12-28T02:00:00.000Z";
  return {
    accessToken,
    refreshToken,
    expiresInSec,
    user: {
      id: "usr_747",
      email: "user@acme.dev",
      displayName: "测试成员",
      platformRole: "user",
      status: "active",
      createdAt: now
    },
    activeOrg: {
      id: "org_747",
      slug: "acme",
      name: "Acme Org",
      status: "active",
      defaultPermissionMode: "auto",
      allowedPermissionModes: ["auto", "manual", "accept_edits", "plan"],
      deniedTools: [],
      maxSandboxes: 10,
      maxRunningSandboxes: 5,
      maxRunningSessionSpaces: 5,
      maxRetainedSessionSpaces: 10,
      sessionSpaceRetentionDays: 30,
      sessionSpaceIdleTimeoutMinutes: 30,
      sandboxImage: "tracking-harness/sandbox:latest",
      systemInstructionsPrefix: "",
      createdAt: now,
      updatedAt: now
    },
    orgRole: "member",
    organizations: [
      { orgId: "org_747", orgSlug: "acme", orgName: "Acme Org", role: "member" }
    ]
  };
}

describe("Issue #747: workbench token auto-refresh, concurrency dedup, foreground sync, and recoverable revocation", () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it("proactively refreshes expiring access tokens and deduplicates concurrent refresh requests", async () => {
    let refreshCalls = 0;
    const freshAccess = makeFakeJwt(900);
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/api/auth/refresh")) {
        refreshCalls += 1;
        await new Promise((r) => setTimeout(r, 25));
        return new Response(
          JSON.stringify(makeTokens(freshAccess, "rt_new_1", 900)),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      if (url.endsWith("/api/auth/me")) {
        const authHeader = new Headers(init?.headers).get("Authorization");
        expect(authHeader).toBe(`Bearer ${freshAccess}`);
        return new Response(
          JSON.stringify({
            user: makeTokens(freshAccess, "rt_new_1").user,
            activeOrg: makeTokens(freshAccess, "rt_new_1").activeOrg,
            orgRole: "member",
            organizations: makeTokens(freshAccess, "rt_new_1").organizations
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      return new Response("Not Found", { status: 404 });
    }) as unknown as typeof fetch;

    const cc = new ControlCenterClient("http://127.0.0.1:17721");
    // 即将过期（剩余 10 秒 < 120 秒缓冲）
    cc.setTokens(makeFakeJwt(10), "rt_initial", 10);
    expect(cc.isAccessTokenExpiringSoon(120_000)).toBe(true);

    // 同时并发触发 ensureFreshAccessToken + tryRefresh + 2 次业务请求，仅允许发送 1 次 /api/auth/refresh
    const [ok1, ok2, me1, me2] = await Promise.all([
      cc.ensureFreshAccessToken(120_000),
      cc.tryRefresh(),
      cc.getMe(),
      cc.getMe()
    ]);

    expect(ok1).toBe(true);
    expect(ok2).toBe(true);
    expect(me1.user.id).toBe("usr_747");
    expect(me2.user.id).toBe("usr_747");
    expect(refreshCalls).toBe(1);
    expect(cc.getAccessToken()).toBe(freshAccess);
    expect(cc.getRefreshToken()).toBe("rt_new_1");
    expect(cc.isAccessTokenExpiringSoon(120_000)).toBe(false);
  });

  it("retries /rpc and SSE fallback cleanly after 401 refresh and notifies onSessionExpired once when revoked", async () => {
    let accessToken = "expired_tok";
    let refreshCount = 0;
    const onExpired = vi.fn();

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/api/auth/refresh")) {
        refreshCount += 1;
        if (refreshCount === 1) {
          accessToken = "renewed_tok";
          return new Response(
            JSON.stringify(makeTokens(accessToken, "rt_rotated", 900)),
            { status: 200, headers: { "Content-Type": "application/json" } }
          );
        }
        return new Response(
          JSON.stringify({ code: "SESSION_REVOKED", error: "Session revoked." }),
          { status: 401, headers: { "Content-Type": "application/json" } }
        );
      }
      if (url.endsWith("/rpc")) {
        const auth = new Headers(init?.headers).get("Authorization");
        if (auth !== "Bearer renewed_tok") {
          return new Response("Unauthorized", { status: 401 });
        }
        return new Response(
          JSON.stringify({ jsonrpc: "2.0", id: 1, result: [] }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      return new Response("Not Found", { status: 404 });
    }) as unknown as typeof fetch;

    const cc = new ControlCenterClient("http://127.0.0.1:17721");
    cc.setTokens("expired_tok", "rt_initial");
    cc.setHooks({ onSessionExpired: onExpired });

    const rpc = new HarnessRpcClient("http://127.0.0.1:17721", {
      getAccessToken: () => cc.getAccessToken(),
      onUnauthorized: () => cc.tryRefresh(),
      isAuthRejected: () => cc.wasLastRefreshAuthRejected()
    });

    const sessions = await rpc.call("session.list");
    expect(sessions).toEqual([]);
    expect(refreshCount).toBe(1);
    expect(onExpired).not.toHaveBeenCalled();

    // 模拟 Refresh Token 已被吊销：即使多个 401 同时到达，也只触发一次 onSessionExpired
    const [r1, r2] = await Promise.all([cc.tryRefresh(), cc.tryRefresh()]);
    expect(r1).toBe(false);
    expect(r2).toBe(false);
    expect(onExpired).toHaveBeenCalledTimes(1);
    expect(onExpired).toHaveBeenCalledWith(
      expect.objectContaining({ status: 401, code: "SESSION_REVOKED" })
    );
  });

  it("preserves current session, draft, open panels, and background tasks on silent foreground refresh and on revocation recovery", async () => {
    let persistedRefreshToken: string | null = "rt_before_fg";
    const freshAccess = makeFakeJwt(900);
    const savedSessionMock = vi.fn(async (sess: { controlCenterUrl: string; refreshToken: string } | null) => {
      persistedRefreshToken = sess?.refreshToken ?? null;
    });
    const bridge: IPlatformBridge = {
      isDesktop: false,
      platform: "web",
      defaultServerUrl: "http://127.0.0.1:17721",
      defaultControlCenterUrl: "http://127.0.0.1:17721",
      requireControlCenterAuth: true,
      loadAuthSession: vi.fn(async () =>
        persistedRefreshToken
          ? { controlCenterUrl: "http://127.0.0.1:17721", refreshToken: persistedRefreshToken }
          : null
      ),
      saveAuthSession: savedSessionMock
    };

    const sess: SessionSummary = {
      id: "sess_keep_747",
      title: "长任务保留测试",
      workspaceRoot: "",
      permissionMode: "auto",
      status: "idle",
      runningBackgroundTaskCount: 1,
      createdAt: "2026-12-28T02:00:00.000Z",
      updatedAt: "2026-12-28T02:00:00.000Z",
      lastSeq: 5
    };

    let refreshMode: "ok" | "revoked" = "ok";
    let refreshCount = 0;
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/api/auth/refresh")) {
        refreshCount += 1;
        if (refreshMode === "ok") {
          return new Response(
            JSON.stringify(makeTokens(freshAccess, `rt_after_${refreshCount}`, 900)),
            { status: 200, headers: { "Content-Type": "application/json" } }
          );
        }
        return new Response(
          JSON.stringify({ code: "SESSION_REVOKED", error: "Session revoked." }),
          { status: 401, headers: { "Content-Type": "application/json" } }
        );
      }
      if (url.endsWith("/api/me/active-sessions")) {
        return new Response(JSON.stringify([]), {
          status: 200,
          headers: { "Content-Type": "application/json" }
        });
      }
      if (url.endsWith("/rpc")) {
        return new Response(
          JSON.stringify({ jsonrpc: "2.0", id: 1, result: [sess] }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      return new Response(JSON.stringify({}), {
        status: 200,
        headers: { "Content-Type": "application/json" }
      });
    }) as unknown as typeof fetch;

    const cc = new ControlCenterClient("http://127.0.0.1:17721");
    cc.setTokens(makeFakeJwt(-5), "rt_before_fg", 1);
    const reconnectSpy = vi.fn(() => true);
    const mockRpcClient = {
      getBaseUrl: () => "http://127.0.0.1:17721",
      call: vi.fn(async (method: string) => {
        if (method === "session.list") return [sess];
        if (method === "backgroundTask.list") {
          return [
            {
              taskId: "bg_747",
              sessionId: sess.id,
              kind: "shell",
              label: "长构建任务",
              status: "running",
              startedAt: "2026-12-28T02:00:00.000Z",
              totalOutputChars: 0,
              logAvailable: true
            }
          ];
        }
        return [];
      }),
      subscribe: vi.fn(() => () => {}),
      reconnectActiveSubscription: reconnectSpy
    };

    const initialTokens = makeTokens(makeFakeJwt(-5), "rt_before_fg", 1);
    useHarnessStore.setState({
      platformBridge: bridge,
      controlCenterClient: cc,
      controlCenterUrl: "http://127.0.0.1:17721",
      client: mockRpcClient as never,
      authStatus: "authenticated",
      currentUser: initialTokens.user,
      activeOrg: initialTokens.activeOrg,
      orgRole: "member",
      organizations: initialTokens.organizations,
      executionMode: "cloud",
      connected: true,
      sessions: [sess],
      activeSessionId: sess.id,
      composerText: "尚未发送的重要草稿内容",
      openPanels: ["background"],
      rightInspectorOpen: true,
      backgroundTasks: [
        {
          taskId: "bg_747",
          sessionId: sess.id,
          kind: "shell",
          label: "长构建任务",
          status: "running",
          startedAt: "2026-12-28T02:00:00.000Z",
          totalOutputChars: 0,
          logAvailable: true,
          streamChunks: [],
          streamOutput: "",
          loadingOutput: false
        }
      ],
      sessionRecoveryState: null
    });

    // 绑定与 bootstrapControlCenter 一致的 hooks
    cc.setHooks({
      onTokensUpdated: async (tokens) => {
        await bridge.saveAuthSession?.({
          controlCenterUrl: "http://127.0.0.1:17721",
          refreshToken: tokens.refreshToken
        });
        useHarnessStore.setState({
          currentUser: tokens.user,
          activeOrg: tokens.activeOrg,
          orgRole: tokens.orgRole,
          sessionRecoveryState: null,
          authError: null
        });
      },
      onSessionExpired: async (reason) => {
        await bridge.saveAuthSession?.(null);
        useHarnessStore.setState({
          sessionRecoveryState: {
            reason: "revoked",
            code: reason?.code,
            message: "登录会话已被吊销或在其他设备下线，请重新登录以恢复连接。",
            dismissed: false,
            retrying: false,
            occurredAt: Date.now()
          }
        });
      }
    });

    render(<WorkbenchLayout platformBridge={bridge} />);

    // 1. 模拟页面从后台切回前台（Access Token 已过期）：静默续期成功并完整保留草稿、面板与后台任务订阅
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });

    await waitFor(() => {
      expect(refreshCount).toBeGreaterThanOrEqual(1);
      expect(cc.getAccessToken()).toBe(freshAccess);
    });
    expect(reconnectSpy).toHaveBeenCalled();
    expect(useHarnessStore.getState().activeSessionId).toBe(sess.id);
    expect(useHarnessStore.getState().composerText).toBe("尚未发送的重要草稿内容");
    expect(useHarnessStore.getState().openPanels).toContain("background");
    expect(useHarnessStore.getState().rightInspectorOpen).toBe(true);
    expect(useHarnessStore.getState().backgroundTasks).toHaveLength(1);
    expect(screen.queryByTestId("session-auth-recovery-modal")).toBeNull();

    // 2. 模拟 Refresh Token 被吊销：展示可恢复登录提示，不销毁当前会话/草稿/面板，提供「重试」与「返回工作台」
    refreshMode = "revoked";
    await act(async () => {
      await cc.tryRefresh();
    });

    const modal = await screen.findByTestId("session-auth-recovery-modal");
    expect(modal.textContent).toContain("登录会话已被吊销");
    expect(useHarnessStore.getState().activeSessionId).toBe(sess.id);
    expect(useHarnessStore.getState().composerText).toBe("尚未发送的重要草稿内容");
    expect(useHarnessStore.getState().openPanels).toContain("background");

    // 点击「返回工作台」将模态框收敛为顶部轻量恢复横幅，继续保留全部现场
    fireEvent.click(screen.getByTestId("session-recovery-return-btn"));
    await waitFor(() => {
      expect(screen.queryByTestId("session-auth-recovery-modal")).toBeNull();
      expect(screen.getByTestId("session-auth-recovery-banner")).toBeTruthy();
    });

    // 模拟用户在另一页签完成重新登录后，点击横幅「重试」原地恢复工作台连接
    refreshMode = "ok";
    persistedRefreshToken = "rt_from_other_tab";
    fireEvent.click(screen.getByTestId("session-recovery-banner-retry-btn"));
    await waitFor(() => {
      expect(screen.queryByTestId("session-auth-recovery-banner")).toBeNull();
      expect(useHarnessStore.getState().sessionRecoveryState).toBeNull();
    });
    expect(useHarnessStore.getState().composerText).toBe("尚未发送的重要草稿内容");
    expect(useHarnessStore.getState().activeSessionId).toBe(sess.id);
  });
});
