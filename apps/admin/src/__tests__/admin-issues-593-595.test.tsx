// @vitest-environment happy-dom
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  AdminOverviewStats,
  CloudSessionSpaceRuntimeDetail,
  CloudSessionSpaceSummary,
  UsageDashboardStats
} from "@tracking-harness/protocol";
import { AdminToastProvider } from "../components/AdminToast.js";
import { MyUsageView } from "../components/MyUsageView.js";
import { OverviewView } from "../components/OverviewView.js";
import { QuotasUsageView } from "../components/QuotasUsageView.js";
import { RuntimeView } from "../components/RuntimeView.js";
import { WorkspacesView } from "../components/WorkspacesView.js";
import {
  makeMockAdminClient,
  now,
  readCustomSelectOptions,
  registerAdminCleanup
} from "./helpers/admin-test-helpers.js";

registerAdminCleanup();

afterEach(() => {
  cleanup();
});

/**
 * 中控管理台 #593（RuntimeView 只读安全默认选择与显式唤醒）、#594（WorkspacesView 服务端分页加载态与会话异常语义色）、
 * #595（MyUsageView 去重与移除僵尸工作区卡片、QuotasUsageView 有效请求口径说明、OverviewView 时间口径）回归测试。
 * @author ding.shichen
 */
describe("apps/admin issues #593, #594, #595", () => {
  it("labels space selector with status + short id, prefers running space, and restricts wake to org_admin (#593)", async () => {
    const stoppedSpaceA: CloudSessionSpaceSummary = {
      sessionId: "sess_aaaa1111bbbb2222",
      orgId: "org-1",
      ownerUserId: "u-1",
      ownerEmail: "alice@acme.dev",
      ownerDisplayName: "Alice",
      title: "你是谁？",
      sessionStatus: "idle",
      spaceId: "csp_a",
      spaceStatus: "stopped",
      lastActiveAt: now,
      createdAt: now,
      updatedAt: now
    };
    const stoppedSpaceB: CloudSessionSpaceSummary = {
      sessionId: "sess_cccc3333dddd4444",
      orgId: "org-1",
      ownerUserId: "u-1",
      ownerEmail: "alice@acme.dev",
      ownerDisplayName: "Alice",
      title: "你是谁？",
      sessionStatus: "idle",
      spaceId: "csp_b",
      spaceStatus: "stopped",
      lastActiveAt: now,
      createdAt: now,
      updatedAt: now
    };
    const runningSpace: CloudSessionSpaceSummary = {
      sessionId: "sess_eeee5555ffff6666",
      orgId: "org-1",
      ownerUserId: "u-2",
      ownerEmail: "bob@acme.dev",
      ownerDisplayName: "Bob",
      title: "活跃巡检空间",
      sessionStatus: "running",
      spaceId: "csp_r",
      spaceStatus: "running",
      lastActiveAt: now,
      createdAt: now,
      updatedAt: now
    };

    const inspectSpy = vi.fn(async (sessionId: string): Promise<CloudSessionSpaceRuntimeDetail> => {
      const target = [stoppedSpaceA, stoppedSpaceB, runningSpace].find((s) => s.sessionId === sessionId)!;
      const isRunning = target.spaceStatus === "running";
      return {
        space: target,
        health: { ok: isRunning, status: target.spaceStatus, mode: "sandbox", vncAvailable: false },
        sessions: [],
        routines: []
      };
    });
    const wakeSpy = vi.fn(async (sessionId: string) => ({
      sandboxId: "sbx_woken",
      sessionId,
      status: "running"
    }));

    // 1. 存在运行中空间时，默认优先选中运行中空间，不自动巡检首位已停止空间
    const mixedClient = makeMockAdminClient({
      listSessionSpaces: vi.fn(async () => [stoppedSpaceA, stoppedSpaceB, runningSpace]),
      getSessionSpaceRuntimeDetail: inspectSpy,
      wakeSessionSpace: wakeSpy
    });
    const mixedView = render(
      <AdminToastProvider>
        <RuntimeView client={mixedClient} canWrite={false} />
      </AdminToastProvider>
    );
    await waitFor(() => {
      expect(inspectSpy).toHaveBeenCalledWith(runningSpace.sessionId);
    });
    const selectBtn = screen.getByLabelText("选择要巡检的会话空间") as HTMLButtonElement;
    const opts = readCustomSelectOptions(selectBtn);
    expect(opts.map((o) => o.text)).toEqual([
      "[已停止] 你是谁？ · alice@acme.dev (aaaa1111)",
      "[已停止] 你是谁？ · alice@acme.dev (cccc3333)",
      "[运行中] 活跃巡检空间 · bob@acme.dev (eeee5555)"
    ]);
    mixedView.unmount();

    // 2. 全部停止时：不展示冗余离线实现说明横幅；auditor 无唤醒按钮
    inspectSpy.mockClear();
    const auditorOfflineClient = makeMockAdminClient({
      listSessionSpaces: vi.fn(async () => [stoppedSpaceA]),
      getSessionSpaceRuntimeDetail: inspectSpy,
      wakeSessionSpace: wakeSpy
    });
    const auditorView = render(
      <AdminToastProvider>
        <RuntimeView client={auditorOfflineClient} canWrite={false} />
      </AdminToastProvider>
    );
    await waitFor(() => {
      expect(inspectSpy).toHaveBeenCalledWith(stoppedSpaceA.sessionId);
    });
    expect(screen.queryByText(/只读巡检不会自动唤醒容器/)).toBeNull();
    expect(screen.queryByTestId("runtime-wake-space-btn")).toBeNull();
    auditorView.unmount();

    // 3. org_admin 可见唤醒入口且需要二次确认才调用 wakeSessionSpace
    render(
      <AdminToastProvider>
        <RuntimeView client={auditorOfflineClient} canWrite={true} />
      </AdminToastProvider>
    );
    const wakeBtn = await screen.findByTestId("runtime-wake-space-btn");
    fireEvent.click(wakeBtn);
    expect(wakeSpy).not.toHaveBeenCalled();
    fireEvent.click(within(screen.getByTestId("runtime-wake-confirm")).getByRole("button", { name: "确认唤醒" }));
    await waitFor(() => {
      expect(wakeSpy).toHaveBeenCalledWith(stoppedSpaceA.sessionId);
    });
  });

  it("shows loading state, server-paginated title, pagination controls, and semantic session error badge in WorkspacesView (#594)", async () => {
    const erroredStoppedSpace: CloudSessionSpaceSummary = {
      sessionId: "sess_err_594",
      orgId: "org-1",
      ownerUserId: "u-1",
      ownerDisplayName: "张工",
      ownerEmail: "zhang@acme.dev",
      title: "异常会话空间",
      sessionStatus: "error",
      spaceId: "csp_err",
      spaceStatus: "stopped",
      upgradeState: "current",
      lastActiveAt: now,
      createdAt: now,
      updatedAt: now
    };

    let resolveFirst!: (val: { items: CloudSessionSpaceSummary[]; total: number }) => void;
    const listSessionSpacesPageSpy = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise<{ items: CloudSessionSpaceSummary[]; total: number }>((resolve) => {
            resolveFirst = resolve;
          })
      )
      .mockImplementation(async () => ({ items: [erroredStoppedSpace], total: 25 }));

    const client = makeMockAdminClient({
      listSessionSpacesPage: listSessionSpacesPageSpy
    });

    render(
      <AdminToastProvider>
        <WorkspacesView client={client} canWrite={true} onInspectRuntime={() => {}} />
      </AdminToastProvider>
    );

    // 初始加载期间显示加载态，不闪烁「暂无会话空间」
    expect(screen.getByTestId("admin-workspaces-loading")).toBeTruthy();
    expect(screen.queryByText("暂无会话空间")).toBeNull();

    resolveFirst({ items: [erroredStoppedSpace], total: 25 });

    const row = await screen.findByTestId("admin-workspace-row-sess_err_594");
    expect(screen.getByText("全部会话空间 · 共 25 条")).toBeTruthy();
    expect(within(row).getByText("已停止")).toBeTruthy();
    expect(within(row).getByText("会话异常").getAttribute("data-status-tone")).toBe("danger");

    // 翻到第 2 页传入正确 offset
    const pagination = screen.getByTestId("workspaces-pagination");
    fireEvent.click(within(pagination).getByRole("button", { name: "下一页" }));
    await waitFor(() => {
      expect(listSessionSpacesPageSpy).toHaveBeenLastCalledWith(
        expect.objectContaining({ limit: 20, offset: 20 })
      );
    });

    // 搜索提交回到第 1 页
    const searchInput = screen.getByLabelText("搜索会话空间标题或成员");
    fireEvent.change(searchInput, { target: { value: "异常" } });
    fireEvent.click(screen.getByRole("button", { name: "查询" }));
    await waitFor(() => {
      expect(listSessionSpacesPageSpy).toHaveBeenLastCalledWith(
        expect.objectContaining({ query: "异常", limit: 20, offset: 0 })
      );
    });
  });

  it("removes zombie workspace card, explains billable vs total requests, and labels overview model health period (#595)", async () => {
    const dashboard: UsageDashboardStats = {
      range: "30d",
      from: now,
      to: now,
      totals: {
        requests: 838,
        totalRequests: 860,
        errorRequests: 12,
        quotaRejectedRequests: 10,
        inputTokens: 100000,
        outputTokens: 20000,
        totalTokens: 120000,
        costUsd: 12.34,
        orgCostUsd: 12.34,
        personalByokCostUsd: 0,
        orgTokens: 120000,
        personalByokTokens: 0
      },
      byUser: [],
      byModel: [
        {
          key: "grok-4.7",
          label: "grok-4.7",
          displayLabel: "Grok 4.7",
          providerName: "主网关",
          isActive: true,
          requests: 800,
          totalTokens: 100000,
          costUsd: 10.0
        },
        {
          key: "old-flash",
          label: "old-flash",
          displayLabel: "Old Flash",
          isActive: false,
          requests: 38,
          totalTokens: 20000,
          costUsd: 2.34
        }
      ],
      byWorkspace: [],
      byDay: [
        { key: "2026-12-15", label: "2026-12-15", requests: 50, totalTokens: 10000, costUsd: 1.5 }
      ]
    };

    const overviewMonth: AdminOverviewStats = {
      activeUsers: 1,
      totalUsers: 2,
      activeLoginSessions: 1,
      runningSessionSpaces: 0,
      retainedSessionSpaces: 2,
      errorSessionSpaces: 0,
      todayUsage: {
        requests: 0,
        totalRequests: 0,
        inputTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
        costUsd: 0,
        orgCostUsd: 0,
        personalByokCostUsd: 0,
        orgTokens: 0,
        personalByokTokens: 0
      },
      monthUsage: dashboard.totals,
      modelHealth: [
        {
          modelId: "m-1",
          label: "Grok 4.7",
          providerType: "openai",
          requests: 838,
          errorCount: 12,
          successRate: 0.9857,
          avgLatencyMs: 320
        }
      ],
      modelHealthPeriod: "month",
      quotaWarnings: []
    };

    const client = makeMockAdminClient({
      getMyUsage: vi.fn(async () => ({ dashboard, logs: [] })),
      getMyQuotas: vi.fn(async () => []),
      getUsageDashboard: vi.fn(async () => dashboard),
      listUsageLogs: vi.fn(async () => ({ items: [], total: 860 })),
      getOverview: vi.fn(async () => overviewMonth)
    });

    // 1. MyUsageView：无僵尸「按工作区统计」卡片，展示供应商/历史配置元信息与「按日期趋势」
    const myView = render(<MyUsageView client={client} />);
    await screen.findByTestId("portal-my-usage-view");
    expect(screen.queryByText("按工作区统计")).toBeNull();
    expect(screen.queryByText(/活跃工作区/)).toBeNull();
    expect(screen.getByText(/主网关/)).toBeTruthy();
    expect(screen.getByText(/历史配置/)).toBeTruthy();
    expect(screen.getByTestId("my-usage-by-day-card")).toBeTruthy();
    expect(screen.getByText(/共 860 条流水/)).toBeTruthy();
    myView.unmount();

    // 2. QuotasUsageView：顶部卡片透明解释 838 有效请求 vs 860 条流水
    const quotasView = render(
      <AdminToastProvider>
        <QuotasUsageView client={client} canWrite={true} orgId="org-1" orgName="Acme" />
      </AdminToastProvider>
    );
    const reqCard = await screen.findByTestId("quotas-usage-requests-card");
    expect(reqCard.textContent).toContain("有效请求数");
    expect(reqCard.textContent).toContain("838");
    expect(reqCard.textContent).toContain("共 860 条流水");
    expect(reqCard.textContent).toContain("失败 12");
    expect(reqCard.textContent).toContain("配额超限 10");
    quotasView.unmount();

    // 3. OverviewView：本月回退态展示「本月模型调用」与「今日暂无调用」
    render(<OverviewView client={client} />);
    expect(await screen.findByText("本月模型调用")).toBeTruthy();
    expect(screen.getByText("今日暂无调用")).toBeTruthy();
  });
});
