// @vitest-environment happy-dom
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within
} from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { type AdminOverviewStats, type AuthTokensResponse } from "@tracking-harness/protocol";
import {
  AdminControlCenterClient,
  resolveDefaultAdminControlCenterUrl,
  savePersistedAdminSession
} from "../api/admin-client.js";
import { App } from "../App.js";
import {
  selectCustomSelectOption,
  now,
  makeOrg,
  makeTokens,
  makeMockAdminClient,
  createDeferred,
  registerAdminCleanup
} from "./helpers/admin-test-helpers.js";

registerAdminCleanup();

describe("apps/admin auth, SSO & member portal", () => {
  it("hides Control Center URL field and role subtitle on login view and reads frontend config", async () => {
    expect(resolveDefaultAdminControlCenterUrl()).toMatch(/^https?:\/\/[^/]+:17721$/);

    vi.stubEnv("VITE_CONTROL_CENTER_URL", "http://127.0.0.1:14491");
    expect(resolveDefaultAdminControlCenterUrl()).toBe("http://127.0.0.1:14491");

    (window as unknown as { __CONTROL_CENTER_URL__?: string }).__CONTROL_CENTER_URL__ =
      "http://127.0.0.1:14492/";
    expect(resolveDefaultAdminControlCenterUrl()).toBe("http://127.0.0.1:14492");

    const mockClient = makeMockAdminClient();
    const setBaseUrlSpy = vi.spyOn(mockClient, "setBaseUrl");

    render(<App initialClient={mockClient} />);
    await waitFor(() => {
      expect(screen.getByTestId("admin-login-view")).toBeTruthy();
      expect(screen.getByText("中控中心")).toBeTruthy();
    });

    expect(screen.queryByLabelText("Control Center URL")).toBeNull();
    expect(screen.queryByText("中控服务地址 (Control Center URL)")).toBeNull();
    expect(screen.queryByText("仅限组织管理员或只读审计员登录治理。")).toBeNull();
    expect(screen.queryByText(/登录以管理个人用量/)).toBeNull();
    expect(setBaseUrlSpy).toHaveBeenCalledWith("http://127.0.0.1:14492");
  });

  it.each([
    ["Mozilla/5.0 (Windows NT 10.0; Win64; x64)", "windows.exe"],
    ["Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0)", null],
    ["Mozilla/5.0 (X11; Linux x86_64)", null]
  ])("shows a supported desktop download on the login page for %s", async (userAgent, file) => {
    const ua = vi.spyOn(navigator, "userAgent", "get").mockReturnValue(userAgent);
    try {
      render(<App initialClient={makeMockAdminClient()} />);
      await screen.findByTestId("admin-login-view");
      const link = screen.queryByTestId("desktop-download-link");
      if (file) {
        expect(link?.getAttribute("href")).toBe(`/downloads/desktop/latest/tracking-harness-${file}`);
      } else {
        expect(link).toBeNull();
      }
    } finally {
      ua.mockRestore();
    }
  });

  it("clears stale session when persisted controlCenterUrl differs from frontend config", async () => {
    vi.stubEnv("VITE_CONTROL_CENTER_URL", "http://127.0.0.1:14495");
    savePersistedAdminSession({
      controlCenterUrl: "http://127.0.0.1:19999",
      refreshToken: "rt-stale"
    });
    const refreshSpy = vi.fn(async () => makeTokens("org_admin"));
    const mockClient = makeMockAdminClient({
      refreshWithToken: refreshSpy
    });

    render(<App initialClient={mockClient} />);
    await waitFor(() => {
      expect(screen.getByTestId("admin-login-view")).toBeTruthy();
    });
    expect(refreshSpy).not.toHaveBeenCalled();
  });

  it("shows retry button when auth status probe fails", async () => {
    const getAuthStatusSpy = vi
      .fn()
      .mockRejectedValueOnce(new Error("Control Center unreachable"))
      .mockResolvedValueOnce({
        initialized: true,
        oidcEnabled: false,
        registrationAllowed: false
      });
    const mockClient = makeMockAdminClient({
      getAuthStatus: getAuthStatusSpy
    });

    render(<App initialClient={mockClient} />);
    await waitFor(() => {
      expect(screen.getByRole("alert").textContent).toContain("Control Center unreachable");
    });

    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    await waitFor(() => {
      expect(getAuthStatusSpy).toHaveBeenCalledTimes(2);
      expect(screen.queryByRole("alert")).toBeNull();
    });
  });

  it("allows member role to access personal portal (usage, profile, models) without calling admin APIs", async () => {
    const getOverviewSpy = vi.fn(async () => ({}) as AdminOverviewStats);
    const updateProfileSpy = vi.fn(async ({ displayName }: { displayName: string }) => ({
      ...makeTokens("member").user,
      displayName
    }));
    const revokeMySessionSpy = vi.fn(async () => ({ revoked: true }));
    const listMySessionsSpy = vi.fn(async () => ({
      items: [
        {
          id: "sess-portal",
          userId: "u-member",
          activeOrgId: "org-1",
          deviceLabel: "Control Center Portal",
          ipAddress: "127.0.0.1",
          createdAt: now,
          lastSeenAt: now,
          expiresAt: now
        },
        {
          id: "sess-desktop",
          userId: "u-member",
          activeOrgId: "org-1",
          deviceLabel: "Desktop (windows)",
          ipAddress: "127.0.0.1",
          createdAt: now,
          lastSeenAt: now,
          expiresAt: now
        }
      ],
      total: 2
    })) as unknown as AdminControlCenterClient["listMySessions"];

    const mockClient = makeMockAdminClient({
      getAuthStatus: vi.fn(async () => ({
        initialized: true,
        oidcEnabled: false,
        registrationAllowed: false
      })),
      login: vi.fn(async () => makeTokens("member")),
      getMe: vi.fn(async () => ({
        user: makeTokens("member").user,
        activeOrg: makeOrg(),
        orgRole: "member" as const,
        organizations: makeTokens("member").organizations,
        currentSessionId: "sess-portal"
      })),
      getOverview: getOverviewSpy,
      getMyUsage: vi.fn(async () => ({
        dashboard: {
          range: "30d" as const,
          from: now,
          to: now,
          totals: {
            requests: 12,
            inputTokens: 8000,
            outputTokens: 2000,
            totalTokens: 10000,
            costUsd: 0.25,
            orgCostUsd: 0.25,
            personalByokCostUsd: 0,
            orgTokens: 10000,
            personalByokTokens: 0
          },
          byUser: [],
          byModel: [{ key: "m-1", label: "gpt-4o", requests: 12, totalTokens: 10000, costUsd: 0.25 }],
          byWorkspace: [],
          byDay: []
        },
        logs: []
      })),
      getMyQuotas: vi.fn(async () => [
        {
          quotaId: "q-user-1",
          targetType: "user" as const,
          targetId: "u-member",
          period: "monthly" as const,
          usedCostUsd: 5,
          maxCostUsd: 25,
          usedTokens: 10000,
          maxTotalTokens: 100000,
          utilizationRatio: 0.2
        }
      ]),
      listMySessions: listMySessionsSpy,
      revokeMySession: revokeMySessionSpy,
      updateMyProfile: updateProfileSpy,
      getMyCatalog: vi.fn(async () => ({
        models: [
          {
            id: "m-1",
            providerId: "prov-org-1",
            providerName: "Enterprise OpenAI",
            providerType: "openai" as const,
            scope: "org" as const,
            modelKey: "gpt-4o",
            label: "GPT-4o Enterprise",
            enabled: true,
            reasoningEffort: "high" as const,
            contextWindowTokens: 128000,
            maxOutputTokens: 16384,
            temperature: 0.2,
            fallbackModelIds: []
          }
        ],
        policy: {
          defaultPermissionMode: "auto" as const,
          allowedPermissionModes: ["manual", "auto", "plan"] as ("manual" | "auto" | "plan")[],
          systemInstructionsPrefix: "Follow policy."
        }
      }))
    });

    render(<App initialClient={mockClient} />);
    await waitFor(() => {
      expect(screen.getByText("中控中心")).toBeTruthy();
    });

    fireEvent.change(screen.getByLabelText("邮箱"), { target: { value: "member@acme.dev" } });
    fireEvent.change(screen.getByLabelText("密码"), { target: { value: "Str0ngPass!" } });
    fireEvent.click(screen.getByRole("button", { name: "登录中控中心" }));

    await waitFor(() => {
      expect(screen.getByTestId("portal-my-usage-view")).toBeTruthy();
    });
    expect(screen.queryByTestId("admin-forbidden-view")).toBeNull();
    // #719: 侧栏左下角以首字母头像 + 次行中文角色名展示当前身份，菜单内展示邮箱、组织名与退出登录
    expect(screen.getByTestId("sidebar-account-role").textContent).toBe("普通成员");
    const accountTrigger = screen.getByTestId("sidebar-account-trigger");
    expect(accountTrigger.textContent).toContain("Carl Member");
    fireEvent.click(accountTrigger);
    expect(document.body.textContent).toContain("member@acme.dev");
    expect(document.body.textContent).toContain("退出登录");
    fireEvent.keyDown(window, { key: "Escape" });
    expect(getOverviewSpy).not.toHaveBeenCalled();

    const nav = screen.getByLabelText("中控台导航");
    expect(within(nav).queryByText("组织管理")).toBeNull();
    expect(within(nav).queryByText("总览")).toBeNull();
    expect(within(nav).getByText("我的用量")).toBeTruthy();
    expect(within(nav).getByText("个人资料与安全")).toBeTruthy();
    expect(within(nav).getByText("我的模型与策略")).toBeTruthy();

    // 切换至个人资料与安全，修改显示名并下线桌面设备
    fireEvent.click(within(nav).getByText("个人资料与安全"));
    await waitFor(() => {
      expect(screen.getByTestId("portal-my-profile-view")).toBeTruthy();
    });
    fireEvent.change(screen.getByLabelText("个人显示名称"), { target: { value: "Carl Updated" } });
    fireEvent.click(screen.getByRole("button", { name: "保存资料" }));
    await waitFor(() => {
      expect(updateProfileSpy).toHaveBeenCalledWith({ displayName: "Carl Updated" });
    });

    const desktopSessionRow = await screen.findByTestId("my-session-row-sess-desktop");
    fireEvent.click(within(desktopSessionRow).getByTestId("my-session-revoke-trigger-sess-desktop"));
    const confirmWrap = within(desktopSessionRow).getByTestId(
      "my-session-revoke-confirm-sess-desktop"
    );
    fireEvent.click(within(confirmWrap).getByRole("button", { name: /确认下线/ }));
    await waitFor(() => {
      expect(revokeMySessionSpy).toHaveBeenCalledWith("sess-desktop");
    });

    // 切换至我的模型与策略
    fireEvent.click(within(nav).getByText("我的模型与策略"));
    await waitFor(() => {
      expect(screen.getByTestId("portal-my-resources-view")).toBeTruthy();
      expect(screen.getByText("GPT-4o Enterprise")).toBeTruthy();
    });
    expect(screen.queryByPlaceholderText(/工作区名称/)).toBeNull();
  });

  it("handles /sso/authorize confirm page when already logged in and auto-authorizes on interactive login", async () => {
    const challenge = "c".repeat(43);
    window.history.replaceState(
      {},
      "",
      `/sso/authorize?client=desktop&redirect_uri=${encodeURIComponent("http://127.0.0.1:54321/auth/callback")}&code_challenge=${challenge}&code_challenge_method=S256&state=state-sso-1234`
    );

    // 1. 已登录态进入 /sso/authorize：展示一键确认页，点击确认后回跳 redirect_uri?code=...&state=...
    savePersistedAdminSession({
      controlCenterUrl: resolveDefaultAdminControlCenterUrl(),
      refreshToken: "rt-member-sso"
    });
    const authorizeSsoSpy = vi.fn(async () => ({
      code: "sso_" + "9".repeat(32),
      state: "state-sso-1234",
      redirectUri: "http://127.0.0.1:54321/auth/callback",
      expiresInSec: 120
    }));
    const redirectSpy = vi.fn();

    const mockClient1 = makeMockAdminClient({
      refreshWithToken: vi.fn(async () => makeTokens("member")),
      authorizeSso: authorizeSsoSpy
    });

    render(<App initialClient={mockClient1} onSsoRedirect={redirectSpy} />);
    await waitFor(() => {
      expect(screen.getByTestId("sso-authorize-confirm")).toBeTruthy();
      expect(screen.getByText("以 Carl Member 继续并授权")).toBeTruthy();
    });
    expect(screen.queryByText("回调目标")).toBeNull();
    expect(screen.queryByText(/授权后将为您签发独立设备会话/)).toBeNull();

    fireEvent.click(screen.getByTestId("sso-confirm-authorize-btn"));
    await waitFor(() => {
      expect(authorizeSsoSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          clientType: "desktop",
          redirectUri: "http://127.0.0.1:54321/auth/callback",
          state: "state-sso-1234"
        })
      );
      expect(redirectSpy).toHaveBeenCalledWith(
        `http://127.0.0.1:54321/auth/callback?code=${"sso_" + "9".repeat(32)}&state=state-sso-1234`
      );
    });

    cleanup();
    savePersistedAdminSession(null);

    // 2. 未登录态进入 /sso/authorize：显示授权来源提示横幅，登录成功后自动签发授权码并回跳
    const autoRedirectSpy = vi.fn();
    const mockClient2 = makeMockAdminClient({
      login: vi.fn(async () => makeTokens("member")),
      authorizeSso: authorizeSsoSpy
    });

    render(<App initialClient={mockClient2} onSsoRedirect={autoRedirectSpy} />);
    await waitFor(() => {
      expect(screen.getByTestId("admin-login-sso-banner")).toBeTruthy();
    });
    const ssoBanner = screen.getByTestId("admin-login-sso-banner");
    expect(ssoBanner.textContent).toContain("桌面端");
    expect(ssoBanner.textContent).not.toContain("回调地址");
    expect(ssoBanner.textContent).not.toContain("自动授权");
    fireEvent.change(screen.getByLabelText("邮箱"), { target: { value: "member@acme.dev" } });
    fireEvent.change(screen.getByLabelText("密码"), { target: { value: "Str0ngPass!" } });
    fireEvent.click(screen.getByRole("button", { name: "登录并授权返回" }));

    await waitFor(() => {
      expect(autoRedirectSpy).toHaveBeenCalledWith(
        `http://127.0.0.1:54321/auth/callback?code=${"sso_" + "9".repeat(32)}&state=state-sso-1234`
      );
    });
  });

  it("handles errors via role='alert' and prevents duplicate clicks on MyProfileView session revoke and org switch (#123)", async () => {
    savePersistedAdminSession({
      controlCenterUrl: resolveDefaultAdminControlCenterUrl(),
      refreshToken: "rt-member-123"
    });

    const multiOrgTokens: AuthTokensResponse = {
      ...makeTokens("member"),
      organizations: [
        { orgId: "org-1", orgSlug: "acme", orgName: "Acme Corp", role: "member" },
        { orgId: "org-2", orgSlug: "beta", orgName: "Beta Lab", role: "member" }
      ]
    };

    const switchDef = createDeferred<AuthTokensResponse>();
    const refreshWithTokenSpy = vi
      .fn()
      .mockResolvedValueOnce(multiOrgTokens)
      .mockImplementationOnce(async () => switchDef.promise);

    const revokeDef = createDeferred<{ revoked: boolean }>();
    const revokeMySessionSpy = vi.fn(async () => revokeDef.promise);

    const mockClient = makeMockAdminClient({
      refreshWithToken: refreshWithTokenSpy as AdminControlCenterClient["refreshWithToken"],
      getMe: vi.fn(async () => ({
        user: multiOrgTokens.user,
        activeOrg: multiOrgTokens.activeOrg,
        orgRole: "member" as const,
        organizations: multiOrgTokens.organizations,
        currentSessionId: "sess-portal"
      })),
      getMyUsage: vi.fn(async () => ({
        dashboard: {
          range: "30d" as const,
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
          byUser: [],
          byModel: [],
          byWorkspace: [],
          byDay: []
        },
        logs: []
      })),
      getMyQuotas: vi.fn(async () => []),
      listMySessions: vi.fn(async () => ({
        items: [
          {
            id: "sess-portal",
            userId: "u-member",
            activeOrgId: "org-1",
            deviceLabel: "Control Center Portal",
            ipAddress: "127.0.0.1",
            createdAt: now,
            lastSeenAt: now,
            expiresAt: now
          },
          {
            id: "sess-desktop",
            userId: "u-member",
            activeOrgId: "org-1",
            deviceLabel: "Desktop (Windows)",
            ipAddress: "127.0.0.1",
            createdAt: now,
            lastSeenAt: now,
            expiresAt: now
          }
        ],
        total: 2
      })) as unknown as AdminControlCenterClient["listMySessions"],
      revokeMySession: revokeMySessionSpy
    });

    render(<App initialClient={mockClient} />);
    await waitFor(() => {
      expect(screen.getByTestId("portal-my-usage-view")).toBeTruthy();
    });

    const nav = screen.getByLabelText("中控台导航");
    fireEvent.click(within(nav).getByText("个人资料与安全"));
    await waitFor(() => {
      expect(screen.getByTestId("portal-my-profile-view")).toBeTruthy();
    });

    // 组织切换挂起锁定与报错显示 role="alert"
    const orgSelect = screen.getByLabelText("当前激活组织") as HTMLButtonElement;
    selectCustomSelectOption(orgSelect, "org-2");
    expect(refreshWithTokenSpy).toHaveBeenCalledTimes(2);
    await waitFor(() => {
      expect(orgSelect.disabled).toBe(true);
    });
    // 挂起期间再次点击触发器不会重复提交
    fireEvent.click(orgSelect);
    expect(refreshWithTokenSpy).toHaveBeenCalledTimes(2);
    switchDef.reject(new Error("Switch organization forbidden"));
    await waitFor(() => {
      expect(screen.getByRole("alert").textContent).toContain("Switch organization forbidden");
      expect(orgSelect.disabled).toBe(false);
    });
    fireEvent.click(within(screen.getByRole("alert")).getByRole("button", { name: "关闭通知" }));

    // 远程下线会话内联确认、挂起锁定与报错显示 role="alert"
    const desktopRow = screen.getByTestId("my-session-row-sess-desktop");
    fireEvent.click(within(desktopRow).getByTestId("my-session-revoke-trigger-sess-desktop"));
    const confirmWrap = within(desktopRow).getByTestId("my-session-revoke-confirm-sess-desktop");
    const confirmRevokeBtn = within(confirmWrap).getByRole("button", {
      name: /确认下线/
    }) as HTMLButtonElement;
    fireEvent.click(confirmRevokeBtn);
    fireEvent.click(confirmRevokeBtn);
    expect(revokeMySessionSpy).toHaveBeenCalledTimes(1);
    await waitFor(() => {
      expect(confirmRevokeBtn.disabled).toBe(true);
    });
    revokeDef.reject(new Error("Remote session revoke error"));
    await waitFor(() => {
      expect(screen.getByRole("alert").textContent).toContain("Remote session revoke error");
      expect(confirmRevokeBtn.disabled).toBe(false);
    });
  });

  it("supports light / dark / system theme switching directly on AdminLoginView and persists preference", async () => {
    const matchMediaSpy = vi.spyOn(window, "matchMedia").mockImplementation(
      (query: string) =>
        ({
          matches: query.includes("prefers-color-scheme: dark"),
          media: query,
          onchange: null,
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
          addListener: vi.fn(),
          removeListener: vi.fn(),
          dispatchEvent: vi.fn()
        }) as unknown as MediaQueryList
    );

    try {
      window.localStorage.removeItem("tracking-harness:admin-theme");
      render(<App initialClient={makeMockAdminClient()} />);
      await screen.findByTestId("admin-login-view");

      expect(screen.getByTestId("auth-theme-switcher")).toBeTruthy();

      fireEvent.click(screen.getByTestId("auth-theme-option-dark"));
      expect(document.documentElement.classList.contains("dark")).toBe(true);
      expect(window.localStorage.getItem("tracking-harness:admin-theme")).toBe("dark");
      expect(screen.getByTestId("auth-theme-option-dark").getAttribute("aria-pressed")).toBe("true");

      fireEvent.click(screen.getByTestId("auth-theme-option-light"));
      expect(document.documentElement.classList.contains("dark")).toBe(false);
      expect(window.localStorage.getItem("tracking-harness:admin-theme")).toBe("light");

      fireEvent.click(screen.getByTestId("auth-theme-option-system"));
      expect(document.documentElement.classList.contains("dark")).toBe(true);
      expect(window.localStorage.getItem("tracking-harness:admin-theme")).toBe("system");
      expect(screen.getByTestId("auth-theme-option-system").getAttribute("aria-pressed")).toBe(
        "true"
      );
    } finally {
      matchMediaSpy.mockRestore();
      window.localStorage.removeItem("tracking-harness:admin-theme");
      document.documentElement.classList.remove("dark");
    }
  });
});
