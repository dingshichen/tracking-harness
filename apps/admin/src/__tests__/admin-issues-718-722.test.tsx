// @vitest-environment happy-dom
import React from "react";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within
} from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type {
  AdminBotProfile,
  AdminBotTicketItem,
  AdminOverviewStats
} from "@tracking-harness/protocol";
import {
  resolveDefaultAdminControlCenterUrl,
  savePersistedAdminSession
} from "../api/admin-client.js";
import { App } from "../App.js";
import { AdminToastProvider } from "../components/AdminToast.js";
import { BotsView } from "../components/BotsView.js";
import { OverviewView } from "../components/OverviewView.js";
import { parseSsoAuthorizeParams, SsoAuthorizeView } from "../components/SsoAuthorizeView.js";
import { UsersView } from "../components/UsersView.js";
import {
  makeMockAdminClient,
  makeTokens,
  now,
  registerAdminCleanup
} from "./helpers/admin-test-helpers.js";

/**
 * Issues #718-#722 中控台专项回归测试：
 * - #718: SSO 授权页纯中文错误文案（不裸露 client/desktop/web/redirect_uri/state）、统一语义底托图标与全宽返回首页按钮
 * - #719: 侧栏底栏圆形首字母头像与中文角色名、单组隐藏冗余分组头、多组分隔线与页头 H1 统一
 * - #720: 平台总览 KPI 字体去 font-code、常态 4/4 与 0 Bot 异常卡中性色、空态与健康态区分
 * - #721: Bot 运行态势去白卡套灰盒、xl:grid-cols-4 断点与 hover 显现箭头
 * - #722: 成员表与全站表格长邮箱截断、窄列防粘连、行 hover、末行去底线、时间 tabular-nums 与操作列表头右对齐
 * @author ding.shichen
 */

registerAdminCleanup();

describe("Issue #718: SSO authorize Chinese errors, unified icon badge & fallback home button", () => {
  it("localizes all SSO parameter validation errors without exposing raw English protocol parameters", () => {
    const missingClient = parseSsoAuthorizeParams({
      pathname: "/sso/authorize",
      search: "?redirect_uri=http://127.0.0.1:17723/auth/callback&code_challenge=abc&state=1"
    });
    expect(missingClient.parseError).toBeTruthy();
    expect(missingClient.parseError).not.toMatch(/\b(client|desktop|web|redirect_uri|code_challenge|state)\b/);

    const missingRequired = parseSsoAuthorizeParams({
      pathname: "/sso/authorize",
      search: "?client=web"
    });
    expect(missingRequired.parseError).toBeTruthy();
    expect(missingRequired.parseError).not.toMatch(/\b(redirect_uri|code_challenge|state)\b/);
  });

  it("renders unified semantic icon badge and full-width 前往中控首页 button on error and completed views", async () => {
    window.history.replaceState({}, "", "/sso/authorize?client=invalid");
    const mockClient = makeMockAdminClient({
      getAuthStatus: vi.fn(async () => ({
        initialized: true,
        oidcEnabled: false,
        registrationAllowed: false
      }))
    });

    render(<App initialClient={mockClient} />);
    const errPage = await screen.findByTestId("sso-invalid-request");
    const badge = within(errPage).getByTestId("sso-status-icon-badge");
    expect(badge.className).toContain("h-10");
    expect(badge.className).toContain("w-10");
    expect(badge.className).toContain("rounded-xl");
    const homeBtn = within(errPage).getByTestId("sso-go-home-btn");
    expect(homeBtn.textContent).toBe("前往中控首页");
    expect(homeBtn.className).toContain("w-full");

    cleanup();

    const tokens = makeTokens("org_admin");
    const onGoHome = vi.fn();
    const ssoClient = makeMockAdminClient({
      authorizeSso: vi.fn(async () => ({
        redirectUri: "http://127.0.0.1:17723/auth/callback",
        code: "auth-code-718",
        state: "state-718",
        expiresInSec: 300
      }))
    });

    render(
      <SsoAuthorizeView
        client={ssoClient}
        params={{
          clientType: "web",
          redirectUri: "http://127.0.0.1:17723/auth/callback",
          codeChallenge: "c".repeat(43),
          codeChallengeMethod: "S256",
          state: "state-718"
        }}
        user={tokens.user}
        activeOrg={tokens.activeOrg}
        orgRole="org_admin"
        organizations={tokens.organizations}
        onSwitchAccount={async () => {}}
        onRedirect={() => {}}
        onGoHome={onGoHome}
      />
    );

    fireEvent.click(screen.getByRole("button", { name: /继续/ }));
    const donePage = await screen.findByTestId("sso-authorize-completed");
    expect(within(donePage).getByTestId("sso-status-icon-badge").className).toContain("rounded-xl");
    const doneHomeBtn = within(donePage).getByTestId("sso-go-home-btn");
    expect(doneHomeBtn.textContent).toBe("前往中控首页");
    expect(doneHomeBtn.className).toContain("w-full");
    fireEvent.click(doneHomeBtn);
    expect(onGoHome).toHaveBeenCalledTimes(1);
  });
});

describe("Issue #719: Sidebar avatar/role, nav grouping & unified H1 titles", () => {
  it("shows circular initial avatar and Chinese role label, hides single-group header for member, and unifies sidebar/H1 titles for admin", async () => {
    window.history.replaceState({}, "", "/");
    savePersistedAdminSession({
      controlCenterUrl: resolveDefaultAdminControlCenterUrl(),
      refreshToken: "rt-member-719"
    });
    const memberClient = makeMockAdminClient({
      refreshWithToken: vi.fn(async () => makeTokens("member")),
      getAuthStatus: vi.fn(async () => ({
        initialized: true,
        oidcEnabled: false,
        registrationAllowed: false
      }))
    });

    render(<App initialClient={memberClient} />);
    const avatar = await screen.findByTestId("sidebar-account-avatar");
    expect(avatar.className).toContain("rounded-full");
    expect(screen.getByTestId("sidebar-account-role").textContent).toBe("普通成员");
    // 单组普通成员隐藏冗余「个人中心」分组头
    expect(screen.queryByTestId("sidebar-nav-group-personal")).toBeNull();
    // 页头与侧栏命名一致
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("我的用量");

    cleanup();

    window.history.replaceState({}, "", "/");
    savePersistedAdminSession({
      controlCenterUrl: resolveDefaultAdminControlCenterUrl(),
      refreshToken: "rt-admin-719"
    });
    const adminClient = makeMockAdminClient({
      refreshWithToken: vi.fn(async () => makeTokens("org_admin")),
      getAuthStatus: vi.fn(async () => ({
        initialized: true,
        oidcEnabled: false,
        registrationAllowed: false
      }))
    });

    render(<App initialClient={adminClient} />);
    await screen.findByTestId("admin-overview-view");
    expect(screen.getByTestId("sidebar-account-role").textContent).toBe("组织管理员");
    expect(screen.getByTestId("sidebar-nav-group-personal")).toBeTruthy();
    expect(screen.getByTestId("sidebar-nav-group-admin").className).toContain("border-t");
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("总览");

    const nav = screen.getByLabelText("中控台导航");
    fireEvent.click(within(nav).getByRole("button", { name: "用户与角色" }));
    await waitFor(() => {
      expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("用户与角色");
    });
  });
});

describe("Issues #720 & #721: Overview KPI font/semantics, borderless Bot metrics & xl:grid-cols-4", () => {
  it("uses font-ui tabular-nums for KPI values, neutral color for normal/zero states, borderless Bot grid, and distinct empty vs healthy cards", async () => {
    const overviewData: AdminOverviewStats = {
      activeUsers: 4,
      totalUsers: 4,
      activeLoginSessions: 2,
      totalWorkspaces: 0,
      runningSandboxes: 0,
      errorSandboxes: 0,
      runningSessionSpaces: 0,
      retainedSessionSpaces: 0,
      errorSessionSpaces: 0,
      todayUsage: {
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
      monthUsage: {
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
      modelHealth: [],
      modelHealthPeriod: "today",
      quotaWarnings: [],
      botsSummary: {
        totalBots: 0,
        activeBots: 0,
        disabledBots: 0,
        workingBots: 0,
        errorBots: 0,
        offlineBots: 0,
        runningTickets: 0,
        queuedTickets: 0,
        attentionTickets: 0,
        errorTickets: 0,
        pendingEffects: 0,
        failedEffects: 0
      }
    };

    const client = makeMockAdminClient({
      getOverview: vi.fn(async () => overviewData)
    });

    render(
      <AdminToastProvider>
        <OverviewView
          client={client}
          onNavigateBots={() => {}}
          onNavigateUsers={() => {}}
          onNavigateWorkspaces={() => {}}
          onNavigateQuotas={() => {}}
        />
      </AdminToastProvider>
    );

    const usersCard = await screen.findByTestId("overview-stat-users");
    const usersNumber = within(usersCard).getByText("4 / 4");
    expect(usersNumber.className).toContain("font-ui");
    expect(usersNumber.className).not.toContain("font-code");
    expect(usersNumber.className).toContain("text-fg");
    expect(usersNumber.className).not.toContain("text-status-accent-fg");

    // 顶部 4 列网格断点上调至 xl:grid-cols-4
    const topGrid = usersCard.parentElement as HTMLElement;
    expect(topGrid.className).toContain("xl:grid-cols-4");
    expect(topGrid.className).not.toContain("lg:grid-cols-4");

    // 第 2 张卡补齐副文案，0 异常空间使用中性色
    const spacesCard = screen.getByTestId("overview-stat-spaces");
    expect(spacesCard.textContent).toContain("暂无保留空间");
    expect(within(spacesCard).getByText("0 / 0").className).toContain("text-fg");

    // 0 Bot 时异常卡使用中性色而非绿色
    const botAlertsCell = screen.getByTestId("overview-bot-metric-alerts");
    const alertsVal = within(botAlertsCell).getByText("0 / 0");
    expect(alertsVal.className).toContain("font-ui");
    expect(alertsVal.className).not.toContain("text-status-success-fg");
    expect(alertsVal.className).toContain("text-fg");

    // Bot 运行态势去除内嵌灰盒边框背景，改用 xl:grid-cols-4 + divide-subtle，且 ↗ 默认透明仅 group-hover 显现
    const botsGrid = screen.getByTestId("admin-overview-bots-grid");
    expect(botsGrid.className).not.toContain("bg-sidebar");
    expect(botsGrid.className).not.toContain("border-subtle");
    expect(botsGrid.className).toContain("xl:grid-cols-4");
    const arrowSvg = botAlertsCell.querySelector("svg");
    expect(arrowSvg?.getAttribute("class")).toContain("opacity-0");
    expect(arrowSvg?.getAttribute("class")).toContain("group-hover:opacity-100");

    // 下半屏「今日模型调用」中性空态与「配额使用预警」绿色健康态视觉区分
    const modelEmpty = screen.getByTestId("admin-overview-model-health-empty");
    const quotaHealthy = screen.getByTestId("admin-overview-quota-warnings-empty");
    expect(modelEmpty.className).toContain("text-fg-muted");
    expect(quotaHealthy.className).toContain("text-status-success-fg");
    expect(quotaHealthy.querySelector("svg")).toBeTruthy();
  });
});

describe("Issue #722: Admin tables truncation, hover, last-row border, tabular-nums & action header align", () => {
  it("truncates long emails with title tooltip, prevents narrow column collision, and aligns action headers right", async () => {
    const longEmail = "very.long.enterprise.member.address@sub.organization.example.com";
    const userItem = {
      id: "mem_722",
      orgId: "org-1",
      userId: "usr_722",
      email: longEmail,
      displayName: "林致远",
      platformRole: "user" as const,
      orgRole: "member" as const,
      userStatus: "active" as const,
      botCount: 2,
      activeBotCount: 2,
      lastLoginAt: now,
      createdAt: now
    };

    const userClient = makeMockAdminClient({
      listUsers: vi.fn(async () => ({ items: [userItem], total: 1 })) as never
    });

    render(
      <AdminToastProvider>
        <UsersView client={userClient} canWrite isPlatformAdmin={false} currentUserId="usr_admin" />
      </AdminToastProvider>
    );

    const userRow = await screen.findByTestId("admin-user-row-usr_722");
    expect(userRow.className).toContain("last:border-b-0");
    expect(userRow.className).toContain("hover:bg-hover/40");
    const emailEl = within(userRow).getByText(longEmail);
    expect(emailEl.className).toContain("truncate");
    expect(emailEl.getAttribute("title")).toBe(longEmail);
    const botCell = within(userRow).getByTestId("user-bot-count-usr_722").closest("td");
    expect(botCell?.className).toContain("whitespace-nowrap");
    expect(botCell?.className).toContain("pr-4");

    cleanup();

    const botItem: AdminBotProfile = {
      id: "bot_722",
      orgId: "org_1",
      name: "发布协同助手",
      ownerUserId: "usr_722",
      ownerDisplayName: "林致远",
      ownerEmail: longEmail,
      ownerBotCount: 1,
      status: "active",
      healthIssue: null,
      instructions: "",
      avatar: { kind: "preset", presetId: "bot", color: "ocean" },
      createdAt: now,
      updatedAt: now
    };
    const ticketItem: AdminBotTicketItem = {
      ticketId: "tkt_722",
      botId: "bot_722",
      botName: "发布协同助手",
      botOwnerDisplayName: "林致远",
      botOwnerEmail: longEmail,
      botStatus: "active",
      title: "检查发布流水线",
      shortName: "check-pipeline",
      state: "working",
      strength: "explicit",
      canRetry: false,
      preview: "",
      assignmentCount: 1,
      undeliveredCount: 0,
      createdAt: now,
      updatedAt: now
    };
    const botClient = makeMockAdminClient({
      listBots: vi.fn(async () => ({ items: [botItem], total: 1 })) as never,
      listBotTickets: vi.fn(async () => ({ items: [ticketItem], total: 1 }))
    });

    render(
      <AdminToastProvider>
        <BotsView client={botClient} canWrite initialViewMode="tickets" />
      </AdminToastProvider>
    );

    const ticketRow = await screen.findByTestId("admin-ticket-row-tkt_722");
    expect(ticketRow.className).toContain("last:border-b-0");
    expect(ticketRow.className).toContain("hover:bg-hover/40");
    const ticketTable = ticketRow.closest("table")!;
    const actionTh = within(ticketTable).getByRole("columnheader", { name: "操作" });
    expect(actionTh.className).toContain("text-right");
  });
});
