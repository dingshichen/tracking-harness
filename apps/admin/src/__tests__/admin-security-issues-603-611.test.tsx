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
import type { AuthTokensResponse, OrganizationSummary } from "@tracking-harness/protocol";
import {
  resolveDefaultAdminControlCenterUrl,
  savePersistedAdminSession,
  type AdminControlCenterClient
} from "../api/admin-client.js";
import { App } from "../App.js";
import {
  parseSsoAuthorizeParams,
  SsoAuthorizeView,
  type SsoAuthorizeParams
} from "../components/SsoAuthorizeView.js";
import { AdminToastProvider } from "../components/AdminToast.js";
import {
  makeMockAdminClient,
  makeOrg,
  makeTokens,
  now,
  registerAdminCleanup
} from "./helpers/admin-test-helpers.js";

/**
 * 中控前端安全与多组织隔离回归测试：
 * - #611: SSO 授权页 redirect_uri 白名单校验与防开放重定向
 * - #603: 切换组织后重载当前组织级视图、清理草稿并回退无权限菜单
 * @author ding.shichen
 */

registerAdminCleanup();

describe("apps/admin SSO open redirect guard (#611)", () => {
  const challenge = "c".repeat(43);

  it("rejects malicious external domains, non-/auth/callback paths, and credential-bearing URLs in parseSsoAuthorizeParams", () => {
    const evilDomain = parseSsoAuthorizeParams(
      {
        pathname: "/sso/authorize",
        search: `?client=web&redirect_uri=${encodeURIComponent("https://evil.example/auth/callback")}&code_challenge=${challenge}&state=s1`,
        origin: "https://admin.acme.example"
      }
    );
    expect(evilDomain.isSsoRoute).toBe(true);
    expect(evilDomain.params).toBeNull();
    expect(evilDomain.parseError).toContain("不被允许");

    const badPath = parseSsoAuthorizeParams(
      {
        pathname: "/sso/authorize",
        search: `?client=web&redirect_uri=${encodeURIComponent("http://127.0.0.1:17723/phish")}&code_challenge=${challenge}&state=s2`,
        origin: "http://127.0.0.1:17722"
      }
    );
    expect(badPath.params).toBeNull();
    expect(badPath.parseError).toContain("/auth/callback");

    const withCreds = parseSsoAuthorizeParams(
      {
        pathname: "/sso/authorize",
        search: `?client=web&redirect_uri=${encodeURIComponent("http://user:pass@127.0.0.1:17723/auth/callback")}&code_challenge=${challenge}&state=s3`,
        origin: "http://127.0.0.1:17722"
      }
    );
    expect(withCreds.params).toBeNull();
    expect(withCreds.parseError).toContain("凭据");

    const desktopNonLoopback = parseSsoAuthorizeParams(
      {
        pathname: "/sso/authorize",
        search: `?client=desktop&redirect_uri=${encodeURIComponent("https://evil.example/auth/callback")}&code_challenge=${challenge}&state=s4`,
        origin: "http://127.0.0.1:17722"
      }
    );
    expect(desktopNonLoopback.params).toBeNull();
    expect(desktopNonLoopback.parseError).toContain("回环");

    // 合法本地回环与显式白名单来源均放行
    const validLoopback = parseSsoAuthorizeParams(
      {
        pathname: "/sso/authorize",
        search: `?client=web&redirect_uri=${encodeURIComponent("http://127.0.0.1:17723/auth/callback")}&code_challenge=${challenge}&state=s5`,
        origin: "http://127.0.0.1:17722"
      }
    );
    expect(validLoopback.parseError).toBeNull();
    expect(validLoopback.params?.redirectUri).toBe("http://127.0.0.1:17723/auth/callback");

    const validWhitelisted = parseSsoAuthorizeParams(
      {
        pathname: "/sso/authorize",
        search: `?client=web&redirect_uri=${encodeURIComponent("https://web.acme.example/auth/callback")}&code_challenge=${challenge}&state=s6`,
        origin: "https://admin.acme.example"
      },
      { allowedRedirectOrigins: ["https://web.acme.example"] }
    );
    expect(validWhitelisted.parseError).toBeNull();
    expect(validWhitelisted.params?.redirectUri).toBe("https://web.acme.example/auth/callback");
  });

  it("blocks malicious redirect_uri in App /sso/authorize and disables authorize/deny in SsoAuthorizeView", async () => {
    // 1. 通过 App 入口访问恶意 redirect_uri：展示无效请求页且不触发跳转
    window.history.replaceState(
      {},
      "",
      `/sso/authorize?client=web&redirect_uri=${encodeURIComponent("https://evil.example/phish")}&code_challenge=${challenge}&code_challenge_method=S256&state=s-evil`
    );
    savePersistedAdminSession({
      controlCenterUrl: resolveDefaultAdminControlCenterUrl(),
      refreshToken: "rt-sso-evil"
    });
    const redirectSpy = vi.fn();
    const mockClient = makeMockAdminClient({
      refreshWithToken: vi.fn(async () => makeTokens("member")),
      getAuthStatus: vi.fn(async () => ({
        initialized: true,
        oidcEnabled: false,
        registrationAllowed: false
      }))
    });

    render(<App initialClient={mockClient} onSsoRedirect={redirectSpy} />);
    await waitFor(() => {
      expect(screen.getByTestId("sso-invalid-request")).toBeTruthy();
    });
    expect(screen.queryByTestId("sso-authorize-confirm")).toBeNull();
    expect(redirectSpy).not.toHaveBeenCalled();

    cleanup();

    // 2. 直接挂载 SsoAuthorizeView 并传入恶意 redirect_uri（含外部域名、非 /auth/callback、带凭据）：禁用按钮且点击拒绝绝不跳转
    const maliciousCases: SsoAuthorizeParams[] = [
      {
        clientType: "web",
        redirectUri: "https://evil.example/auth/callback",
        codeChallenge: challenge,
        codeChallengeMethod: "S256",
        state: "st-1"
      },
      {
        clientType: "web",
        redirectUri: "http://127.0.0.1:17723/not-callback",
        codeChallenge: challenge,
        codeChallengeMethod: "S256",
        state: "st-2"
      },
      {
        clientType: "web",
        redirectUri: "http://alice:secret@127.0.0.1:17723/auth/callback",
        codeChallenge: challenge,
        codeChallengeMethod: "S256",
        state: "st-3"
      }
    ];

    const tokens = makeTokens("member");
    for (const badParams of maliciousCases) {
      const onRedirect = vi.fn();
      render(
        <AdminToastProvider>
          <SsoAuthorizeView
            client={mockClient}
            params={badParams}
            user={tokens.user}
            activeOrg={tokens.activeOrg}
            orgRole="member"
            organizations={tokens.organizations}
            onSwitchAccount={async () => {}}
            onRedirect={onRedirect}
          />
        </AdminToastProvider>
      );

      expect(screen.getByRole("alert")).toBeTruthy();
      const confirmBtn = screen.getByTestId("sso-confirm-authorize-btn") as HTMLButtonElement;
      const denyBtn = screen.getByTestId("sso-deny-authorize-btn") as HTMLButtonElement;
      expect(confirmBtn.disabled).toBe(true);
      expect(denyBtn.disabled).toBe(true);
      fireEvent.click(denyBtn);
      fireEvent.click(confirmBtn);
      expect(onRedirect).not.toHaveBeenCalled();
      cleanup();
    }
  });
});

describe("apps/admin organization switching view reload & menu fallback (#603)", () => {
  it("remounts organization views, drops unsaved drafts, and reloads target org data on org switch", async () => {
    savePersistedAdminSession({
      controlCenterUrl: resolveDefaultAdminControlCenterUrl(),
      refreshToken: "rt-multi-org-admin"
    });

    const orgA: OrganizationSummary = {
      ...makeOrg(),
      id: "org-a",
      slug: "org-a",
      name: "组织 Alpha",
      systemInstructionsPrefix: "ALPHA_PREFIX_ORIGINAL"
    };
    const orgB: OrganizationSummary = {
      ...makeOrg(),
      id: "org-b",
      slug: "org-b",
      name: "组织 Beta",
      systemInstructionsPrefix: "BETA_PREFIX_SERVER"
    };

    const memberships = [
      { orgId: orgA.id, orgSlug: orgA.slug, orgName: orgA.name, role: "org_admin" as const },
      { orgId: orgB.id, orgSlug: orgB.slug, orgName: orgB.name, role: "org_admin" as const }
    ];

    const baseAdminTokens = makeTokens("org_admin");
    const tokensA: AuthTokensResponse = {
      ...baseAdminTokens,
      user: { ...baseAdminTokens.user, platformRole: "user" },
      activeOrg: orgA,
      organizations: memberships
    };
    const tokensB: AuthTokensResponse = {
      ...baseAdminTokens,
      user: { ...baseAdminTokens.user, platformRole: "user" },
      activeOrg: orgB,
      organizations: memberships
    };

    let currentOrgId = orgA.id;
    const getOrganizationSpy = vi.fn(async () => (currentOrgId === orgA.id ? orgA : orgB));
    const listOrgMcpCatalogSpy = vi.fn(async () => []);
    const listModelsSpy = vi.fn(async () => []);
    const refreshWithTokenSpy = vi.fn(async (_rt: string, targetOrgId?: string) => {
      if (targetOrgId === orgB.id) {
        currentOrgId = orgB.id;
        return tokensB;
      }
      currentOrgId = orgA.id;
      return tokensA;
    });

    const mockClient = makeMockAdminClient({
      refreshWithToken: refreshWithTokenSpy as AdminControlCenterClient["refreshWithToken"],
      getMe: vi.fn(async () => ({
        user: tokensA.user,
        activeOrg: currentOrgId === orgA.id ? orgA : orgB,
        orgRole: "org_admin" as const,
        organizations: memberships,
        currentSessionId: "sess-multi"
      })),
      getOrganization: getOrganizationSpy,
      listOrgMcpCatalog: listOrgMcpCatalogSpy,
      listModels: listModelsSpy
    });

    window.history.replaceState({}, "", "/?tab=policy");
    render(<App initialClient={mockClient} />);

    // 确认初始加载了组织 Alpha 的安全策略
    await waitFor(() => {
      const nameInput = screen.getByLabelText("组织名称") as HTMLInputElement;
      expect(nameInput.value).toBe("组织 Alpha");
    });

    // 在组织 Alpha 的表单中输入未保存草稿
    const orgNameInput = screen.getByLabelText("组织名称") as HTMLInputElement;
    fireEvent.change(orgNameInput, { target: { value: "UNSAVED_ALPHA_DRAFT" } });
    expect(orgNameInput.value).toBe("UNSAVED_ALPHA_DRAFT");
    expect(screen.getByText("存在未保存变更")).toBeTruthy();
    expect(screen.getByTestId("policy-discard-btn")).toBeTruthy();
    expect(screen.queryByTestId("policy-unsaved-notice")).toBeNull();

    // 点击左上角组织切换器切换到组织 Beta
    fireEvent.click(screen.getByTestId("admin-sidebar-brand"));
    const orgMenu = await screen.findByTestId("sidebar-org-switcher-menu");
    fireEvent.click(within(orgMenu).getByTestId("sidebar-org-option-org-b"));

    // 视图应重新挂载并拉取组织 Beta 数据，旧组织草稿与未保存提示被彻底清除
    await waitFor(() => {
      const nextNameInput = screen.getByLabelText("组织名称") as HTMLInputElement;
      expect(nextNameInput.value).toBe("组织 Beta");
    });
    expect(screen.queryByText("存在未保存变更")).toBeNull();
    expect(screen.queryByTestId("policy-discard-btn")).toBeNull();
    expect(screen.queryByTestId("policy-unsaved-notice")).toBeNull();
    expect(getOrganizationSpy).toHaveBeenCalledTimes(2);
  });

  it("falls back to allowed default tab when switching to an organization with lower role (org_admin -> member)", async () => {
    savePersistedAdminSession({
      controlCenterUrl: resolveDefaultAdminControlCenterUrl(),
      refreshToken: "rt-role-downgrade"
    });

    const orgA: OrganizationSummary = { ...makeOrg(), id: "org-admin-a", slug: "org-a", name: "管理组织 A" };
    const orgB: OrganizationSummary = { ...makeOrg(), id: "org-member-b", slug: "org-b", name: "成员组织 B" };
    const memberships = [
      { orgId: orgA.id, orgSlug: orgA.slug, orgName: orgA.name, role: "org_admin" as const },
      { orgId: orgB.id, orgSlug: orgB.slug, orgName: orgB.name, role: "member" as const }
    ];

    const baseAdminTokens = makeTokens("org_admin");
    const baseMemberTokens = makeTokens("member");
    const tokensA: AuthTokensResponse = {
      ...baseAdminTokens,
      user: { ...baseAdminTokens.user, platformRole: "user" },
      activeOrg: orgA,
      organizations: memberships
    };
    const tokensB: AuthTokensResponse = {
      ...baseMemberTokens,
      user: { ...baseMemberTokens.user, platformRole: "user" },
      activeOrg: orgB,
      organizations: memberships
    };

    const getMyUsageSpy = vi.fn(async () => ({
      dashboard: {
        range: "30d" as const,
        from: now,
        to: now,
        totals: {
          requests: 3,
          inputTokens: 1000,
          outputTokens: 500,
          totalTokens: 1500,
          costUsd: 0.05,
          orgCostUsd: 0.05,
          personalByokCostUsd: 0,
          orgTokens: 1500,
          personalByokTokens: 0
        },
        byUser: [],
        byModel: [],
        byWorkspace: [],
        byDay: []
      },
      logs: []
    }));

    const refreshWithTokenSpy = vi.fn(async (_rt: string, targetOrgId?: string) =>
      targetOrgId === orgB.id ? tokensB : tokensA
    );

    const mockClient = makeMockAdminClient({
      refreshWithToken: refreshWithTokenSpy as AdminControlCenterClient["refreshWithToken"],
      getMe: vi.fn(async () => ({
        user: tokensA.user,
        activeOrg: orgA,
        orgRole: "org_admin" as const,
        organizations: memberships,
        currentSessionId: "sess-role-downgrade"
      })),
      getOrganization: vi.fn(async () => orgA),
      listOrgMcpCatalog: vi.fn(async () => []),
      listModels: vi.fn(async () => []),
      getMyUsage: getMyUsageSpy,
      getMyQuotas: vi.fn(async () => [])
    });

    // 初始在组织 A 的「安全策略」页面（仅 org_admin 可访问）
    window.history.replaceState({}, "", "/?tab=policy");
    render(<App initialClient={mockClient} />);

    await waitFor(() => {
      expect(screen.getByLabelText("组织名称")).toBeTruthy();
    });

    // 切换至普通成员身份的组织 B
    fireEvent.click(screen.getByTestId("admin-sidebar-brand"));
    const orgMenu = await screen.findByTestId("sidebar-org-switcher-menu");
    fireEvent.click(within(orgMenu).getByTestId("sidebar-org-option-org-member-b"));

    // 自动回退到「我的用量」，不再停留在安全策略页，且 URL tab 同步修正为 my-usage
    await waitFor(() => {
      expect(screen.getByTestId("portal-my-usage-view")).toBeTruthy();
    });
    expect(screen.queryByLabelText("组织名称")).toBeNull();
    expect(getMyUsageSpy).toHaveBeenCalled();
    expect(new URLSearchParams(window.location.search).get("tab")).toBe("my-usage");
  });
});
