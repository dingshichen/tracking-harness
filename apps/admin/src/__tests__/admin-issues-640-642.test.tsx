// @vitest-environment happy-dom
import React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { OverviewView } from "../components/OverviewView.js";
import { UsersView } from "../components/UsersView.js";
import { WorkspacesView } from "../components/WorkspacesView.js";
import { AdminToastProvider } from "../components/AdminToast.js";
import { makeMockAdminClient } from "./helpers/admin-test-helpers.js";

afterEach(cleanup);

describe("apps/admin issues #640, #641, #642 regressions", () => {
  it("supports OverviewView drill-downs for KPI cards and quota warnings (#640)", async () => {
    const onNavigateUsers = vi.fn();
    const onNavigateWorkspaces = vi.fn();
    const onNavigateQuotas = vi.fn();

    const client = makeMockAdminClient({
      getOverview: vi.fn(async () => ({
        activeUsers: 3,
        totalUsers: 5,
        activeLoginSessions: 4,
        totalWorkspaces: 2,
        runningSandboxes: 1,
        errorSandboxes: 1,
        runningSessionSpaces: 1,
        retainedSessionSpaces: 2,
        errorSessionSpaces: 1,
        todayUsage: { requests: 10, totalTokens: 5000, orgCostUsd: 0.25 },
        monthUsage: { requests: 100, totalTokens: 50000, orgCostUsd: 2.5 },
        modelHealthPeriod: "month" as const,
        modelHealth: [],
        quotaWarnings: [
          {
            quotaId: "q-warn-1",
            targetType: "org" as const,
            targetLabel: "研发组织",
            period: "daily" as const,
            usedCostUsd: 9.5,
            maxCostUsd: 10,
            usedTokens: 10000,
            maxTotalTokens: null,
            utilizationRatio: 0.95
          }
        ]
      })) as never
    });

    render(
      <AdminToastProvider>
        <OverviewView
          client={client}
          onNavigateUsers={onNavigateUsers}
          onNavigateWorkspaces={onNavigateWorkspaces}
          onNavigateQuotas={onNavigateQuotas}
        />
      </AdminToastProvider>
    );

    fireEvent.click(await screen.findByTestId("overview-stat-users"));
    expect(onNavigateUsers).toHaveBeenCalledWith({ statusFilter: "active" });

    fireEvent.click(screen.getByTestId("overview-stat-spaces"));
    expect(onNavigateWorkspaces).toHaveBeenCalledWith({ statusFilter: "error" });

    fireEvent.click(screen.getByTestId("overview-stat-today-usage"));
    expect(onNavigateQuotas).toHaveBeenCalledWith({ range: "today" });

    fireEvent.click(screen.getByTestId("overview-stat-month-usage"));
    expect(onNavigateQuotas).toHaveBeenCalledWith({ range: "30d" });

    expect(screen.getByTestId("admin-overview-model-health-empty").textContent).toBe("本月暂无调用记录");

    fireEvent.click(screen.getByTestId("overview-quota-warning-q-warn-1"));
    expect(onNavigateQuotas).toHaveBeenCalledWith({ range: "today" });
  });

  it("supports edit name, reset password, modal session error retry, and platform_admin guard in UsersView (#641)", async () => {
    const now = new Date().toISOString();
    const updateMemberSpy = vi.fn(async () => ({}));
    let failSessions = true;
    const listUserSessionsSpy = vi.fn(async () => {
      if (failSessions) {
        failSessions = false;
        throw new Error("会话服务暂时不可用");
      }
      return { items: [], total: 0 };
    });

    const client = makeMockAdminClient({
      listUsers: vi.fn(async () => ({
        items: [
          {
            id: "mem-1",
            orgId: "org-1",
            userId: "u-1",
            email: "alice@acme.dev",
            displayName: "Alice",
            platformRole: "user",
            orgRole: "member",
            userStatus: "active",
            memberStatus: "active",
            lastLoginAt: now,
            createdAt: now
          },
          {
            id: "mem-2",
            orgId: "org-1",
            userId: "u-padmin",
            email: "root@acme.dev",
            displayName: "Root Admin",
            platformRole: "platform_admin",
            orgRole: "org_admin",
            userStatus: "active",
            memberStatus: "active",
            lastLoginAt: now,
            createdAt: now
          }
        ],
        total: 2
      })) as never,
      updateMember: updateMemberSpy as never,
      listUserSessions: listUserSessionsSpy as never
    });

    render(
      <AdminToastProvider>
        <UsersView client={client} canWrite currentUserId="u-self" isPlatformAdmin={false} />
      </AdminToastProvider>
    );

    const padminRow = await screen.findByTestId("admin-user-row-u-padmin");
    expect((within(padminRow).getByLabelText("root@acme.dev 组织角色") as HTMLButtonElement).disabled).toBe(true);
    expect((within(padminRow).getByTestId("admin-user-more-u-padmin") as HTMLButtonElement).disabled).toBe(true);

    // 编辑名称
    const aliceRow = screen.getByTestId("admin-user-row-u-1");
    fireEvent.click(within(aliceRow).getByTestId("admin-user-more-u-1"));
    fireEvent.click(screen.getByTestId("admin-user-edit-name-u-1"));
    fireEvent.change(screen.getByLabelText("成员新显示名"), { target: { value: "Alice Wang" } });
    fireEvent.click(screen.getByRole("button", { name: "保存名称" }));
    await waitFor(() => {
      expect(updateMemberSpy).toHaveBeenCalledWith("u-1", { displayName: "Alice Wang" });
    });

    // 重置密码
    fireEvent.click(within(aliceRow).getByTestId("admin-user-more-u-1"));
    fireEvent.click(screen.getByTestId("admin-user-reset-password-u-1"));
    fireEvent.change(screen.getByLabelText("成员新密码"), { target: { value: "NewPass123!" } });
    fireEvent.click(screen.getByRole("button", { name: "确认重置" }));
    await waitFor(() => {
      expect(updateMemberSpy).toHaveBeenCalledWith("u-1", { resetPassword: "NewPass123!" });
    });

    // 在线会话弹窗内独立错误与重试
    fireEvent.click(within(aliceRow).getByRole("button", { name: "在线会话" }));
    const errBox = await screen.findByTestId("admin-user-sessions-error");
    expect(errBox.textContent).toContain("会话服务暂时不可用");
    fireEvent.click(within(errBox).getByRole("button", { name: "重试" }));
    await waitFor(() => {
      expect(listUserSessionsSpy).toHaveBeenCalledTimes(2);
      expect(screen.queryByTestId("admin-user-sessions-error")).toBeNull();
    });
  });

  it("disables rollout button when nothing is outdated and splits bot outdated hint in WorkspacesView (#642)", async () => {
    const client = makeMockAdminClient({
      listSessionSpacesPage: vi.fn(async () => ({ items: [], total: 0 })) as never,
      getSandboxRolloutStatus: vi.fn(async () => ({
        rollout: {
          targetImage: "tracking-harness/sandbox:latest",
          targetImageId: "sha256:abcdef123456",
          totalSpaces: 1,
          currentCount: 1,
          upgradedCount: 0,
          pendingBusyCount: 0,
          upgradingCount: 0,
          stoppedOutdatedCount: 0,
          failedCount: 0,
          botSpacesOutdatedCount: 2,
          lastScanAt: new Date().toISOString()
        },
        controlPlane: null
      })) as never,
      triggerSandboxRollout: vi.fn(async () => ({})) as never,
      getBrowserPoolStatus: vi.fn(async () => ({
        enabled: false,
        maxSlots: 2,
        leasedSlots: 0,
        takeoverSlots: 0,
        idleSlots: 0,
        errorSlots: 0,
        slots: []
      })) as never
    });

    render(
      <AdminToastProvider>
        <WorkspacesView client={client} canWrite onInspectRuntime={() => {}} />
      </AdminToastProvider>
    );

    expect(await screen.findByTestId("rollout-bot-outdated-hint")).toBeTruthy();
    expect(screen.queryByTestId("rollout-filter-pending")).toBeNull();
    expect((screen.getByTestId("browser-pool-reap-btn") as HTMLButtonElement).disabled).toBe(true);
  });
});
