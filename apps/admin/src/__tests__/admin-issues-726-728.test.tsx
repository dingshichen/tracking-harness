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
  AuditLogRecord,
  OrganizationSummary,
  UsageDashboardStats
} from "@tracking-harness/protocol";
import { AdminToastProvider } from "../components/AdminToast.js";
import { AuditLogsView } from "../components/AuditLogsView.js";
import { PolicyView } from "../components/PolicyView.js";
import { QuotasUsageView } from "../components/QuotasUsageView.js";
import { makeMockAdminClient, makeOrg, now, registerAdminCleanup } from "./helpers/admin-test-helpers.js";

/**
 * Issues #726-#728 中控台专项回归测试：
 * - #726: 配额与用量看板第 1 张 StatCard 去除冗余外层 <div> 直接支持 data-testid 与 h-full 等高齐平；零支出 `$0.00` 改中性色且副标题标注组织模型维度避免复述
 * - #727: 安全策略页标准刷新按钮、固定保存栏盒模型高度消除脏态 CLS（未改动隐藏禁用主按钮）、统一表单 max-w-2xl 栏宽体系、移除权限模式教学 tooltip 并禁用末项取消
 * - #728: 审计日志响应式 table-fixed 列宽移除窄屏硬限宽截断、成功结果降噪为低饱和纯文本+微点仅异常保留 StatusBadge、展开详情精简为单层平铺结构
 * @author ding.shichen
 */

registerAdminCleanup();

describe("Issue #726: QuotasUsageView KPI equal-height cards & zero org-spend neutral tone", () => {
  it("renders requests StatCard directly as a grid child with h-full, uses neutral tone for $0.00 org spend, and avoids repeating total token count", async () => {
    const zeroDashboard: UsageDashboardStats = {
      range: "7d",
      from: now,
      to: now,
      totals: {
        requests: 0,
        totalRequests: 0,
        quotaRejectedRequests: 0,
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
    };

    const client = makeMockAdminClient({
      getUsageDashboard: vi.fn(async () => zeroDashboard),
      listUsageLogs: vi.fn(async () => ({ items: [], total: 0 })),
      listQuotas: vi.fn(async () => [])
    });

    render(
      <AdminToastProvider>
        <QuotasUsageView client={client} canWrite orgId="org-1" orgName="Acme Corp" />
      </AdminToastProvider>
    );

    const grid = await screen.findByTestId("quotas-usage-stats-grid");
    const reqCard = within(grid).getByTestId("quotas-usage-requests-card");
    const orgSpendCard = within(grid).getByTestId("quotas-usage-org-spend-card");

    // 1. 第 1 张请求总数卡片直接作为 grid 直接子元素（无冗余 wrapper <div>）且透传 h-full
    expect(reqCard.parentElement).toBe(grid);
    expect(reqCard.className).toContain("h-full");
    expect(orgSpendCard.parentElement).toBe(grid);
    expect(orgSpendCard.className).toContain("h-full");
    expect(grid.children.length).toBe(3);

    // 2. 零支出 `$0.00` 使用中性色（text-fg）而非亮橙 accent，副标题明确标注组织模型维度且不复述 `Token：0`
    const zeroValueEl = within(orgSpendCard).getByText("$0.00");
    expect(zeroValueEl.className).toContain("text-fg");
    expect(zeroValueEl.className).not.toContain("text-status-accent-fg");
    expect(orgSpendCard.textContent).toContain("组织模型计费");
    expect(orgSpendCard.textContent).not.toContain("Token：0");
    expect(orgSpendCard.textContent).not.toContain("Token: 0");

    // 3. 有真实组织支出时恢复 accent 高亮，并展示组织模型均价避免复述中间卡片总 Token
    cleanup();
    const activeDashboard: UsageDashboardStats = {
      ...zeroDashboard,
      totals: {
        ...zeroDashboard.totals,
        requests: 4,
        totalRequests: 4,
        inputTokens: 12_000,
        outputTokens: 8_000,
        totalTokens: 20_000,
        costUsd: 2.4,
        orgCostUsd: 2.4,
        orgTokens: 20_000
      }
    };
    const activeClient = makeMockAdminClient({
      getUsageDashboard: vi.fn(async () => activeDashboard),
      listUsageLogs: vi.fn(async () => ({ items: [], total: 0 })),
      listQuotas: vi.fn(async () => [])
    });

    render(
      <AdminToastProvider>
        <QuotasUsageView client={activeClient} canWrite orgId="org-1" orgName="Acme Corp" />
      </AdminToastProvider>
    );

    const activeSpendCard = await screen.findByTestId("quotas-usage-org-spend-card");
    const activeValueEl = within(activeSpendCard).getByText("$2.40");
    expect(activeValueEl.className).toContain("text-status-accent-fg");
    expect(activeSpendCard.textContent).toContain("组织模型 · 均价 $0.60 / 次");
    expect(activeSpendCard.textContent).not.toContain("Token：20.0K");
  });
});

describe("Issue #727: PolicyView refresh header, CLS-free save bar, unified form width, no tooltip lectures & last-mode disable", () => {
  it("hides save button when clean, keeps fixed save-bar height classes across clean/dirty, unifies max-w-2xl form width, removes mode title tooltips, and disables unchecking the last mode", async () => {
    const initialOrg: OrganizationSummary = {
      ...makeOrg(),
      defaultPermissionMode: "auto",
      allowedPermissionModes: ["auto", "manual"],
      deniedTools: []
    };
    const getOrganization = vi.fn(async () => initialOrg);
    const client = makeMockAdminClient({ getOrganization });

    render(
      <AdminToastProvider>
        <PolicyView client={client} canWrite />
      </AdminToastProvider>
    );

    const view = await screen.findByTestId("admin-policy-view");
    const saveBar = within(view).getByTestId("policy-save-bar");

    // 1. 页头包含标准刷新按钮；干净态隐藏禁用主按钮，且盒模型保留 min-h-[46px] + border + py-1.5 防 CLS
    const refreshBtn = within(saveBar).getByTestId("policy-refresh-btn");
    expect(refreshBtn.textContent).toContain("刷新");
    expect(within(saveBar).queryByRole("button", { name: "保存组织策略" })).toBeNull();
    expect(saveBar.className).toContain("min-h-[46px]");
    expect(saveBar.className).toContain("border-transparent");
    expect(saveBar.className).toContain("py-1.5");

    // 2. 统一表单栏宽体系：基本信息、权限与工具、展开后的高级区均对齐 max-w-2xl
    const basicSection = within(view).getByTestId("policy-section-basic");
    const permSection = within(view).getByTestId("policy-section-permissions");
    expect(basicSection.querySelector(".max-w-2xl")).toBeTruthy();
    expect(basicSection.querySelector(".max-w-md")).toBeNull();
    expect(permSection.querySelector(".max-w-2xl")).toBeTruthy();
    expect(permSection.querySelector(".max-w-md")).toBeNull();

    fireEvent.click(within(view).getByTestId("policy-section-advanced-toggle"));
    const advPanel = view.querySelector("#policy-section-advanced-panel");
    expect(advPanel?.className).toContain("max-w-2xl");

    // 3. 所有权限模式切换按钮均不将机制长说明塞入 title tooltip
    const autoToggle = within(view).getByTestId("policy-mode-toggle-auto") as HTMLButtonElement;
    const manualToggle = within(view).getByTestId("policy-mode-toggle-manual") as HTMLButtonElement;
    expect(autoToggle.getAttribute("title")).toBeNull();
    expect(manualToggle.getAttribute("title")).toBeNull();
    expect(autoToggle.disabled).toBe(false);
    expect(manualToggle.disabled).toBe(false);

    // 4. 取消勾选 manual 后仅剩 auto 1 项：auto 立刻进入 disabled 禁用态，脏态保存栏维持相同高度类并显示保存/放弃按钮
    fireEvent.click(manualToggle);
    expect(autoToggle.disabled).toBe(true);
    expect(manualToggle.disabled).toBe(false);
    expect(saveBar.className).toContain("min-h-[46px]");
    expect(saveBar.className).toContain("border-accent");
    expect(saveBar.className).toContain("py-1.5");
    expect(within(saveBar).getByRole("button", { name: "保存组织策略" })).toBeTruthy();
    expect(within(saveBar).getByTestId("policy-discard-btn")).toBeTruthy();

    // 5. 放弃修改后恢复多选与干净态，auto 解除禁用
    fireEvent.click(within(saveBar).getByTestId("policy-discard-btn"));
    expect(autoToggle.disabled).toBe(false);
    expect(within(saveBar).queryByRole("button", { name: "保存组织策略" })).toBeNull();

    // 6. 刷新按钮可重载配置
    fireEvent.click(refreshBtn);
    await waitFor(() => {
      expect(getOrganization).toHaveBeenCalledTimes(2);
    });
  });
});

describe("Issue #728: AuditLogsView responsive columns, de-noised success result & flat detail expansion", () => {
  it("uses responsive table-fixed columns without narrow hard max-w truncation, renders success as low-contrast text while keeping badges for denied/failed, and flattens expanded details", async () => {
    const records: AuditLogRecord[] = [
      {
        id: "aud-728-ok",
        orgId: "org-1",
        actorUserId: "u-admin",
        actorEmail: "admin@acme.dev",
        action: "runtime.session_space.inspect",
        targetType: "session_space",
        targetId: "sess_a5160918273645",
        sourceIp: "10.0.0.10",
        result: "success",
        detailJson: { reason: "routine_check", count: 3 },
        createdAt: now
      },
      {
        id: "aud-728-denied",
        orgId: "org-1",
        actorUserId: "u-member",
        actorEmail: "member@acme.dev",
        action: "cloud_session.deeplink.denied",
        targetType: "cloud_session",
        targetId: "sess_denied_9911",
        sourceIp: "10.0.0.22",
        result: "denied",
        detailJson: { reason: "forbidden" },
        createdAt: now
      },
      {
        id: "aud-728-failed",
        orgId: "org-1",
        actorUserId: "u-admin",
        actorEmail: "admin@acme.dev",
        action: "model_catalog.sync",
        targetType: "model_catalog",
        targetId: "cat_sync_001",
        sourceIp: "10.0.0.10",
        result: "failed",
        detailJson: { error: "上游超时" },
        createdAt: now
      }
    ];

    const client = makeMockAdminClient({
      listAuditLogs: vi.fn(async () => ({ items: records, total: records.length }))
    });

    render(
      <AdminToastProvider>
        <AuditLogsView client={client} />
      </AdminToastProvider>
    );

    const tableContainer = await screen.findByTestId("audit-logs-table-container");
    const table = tableContainer.querySelector("table")!;

    // 1. 表格采用 table-fixed 响应式列宽，移除窄屏 max-w-[150px] / max-w-[140px] / max-w-[110px] 硬锁截断
    expect(table.className).toContain("table-fixed");
    expect(table.querySelectorAll("colgroup col").length).toBe(6);
    const firstRowCells = table.querySelectorAll("tbody tr:first-child td");
    const actionDiv = firstRowCells[2]?.querySelector("div");
    const targetDiv = firstRowCells[3]?.querySelector("div");
    expect(actionDiv?.className).not.toContain("max-w-[150px]");
    expect(actionDiv?.className).toContain("w-full");
    expect(targetDiv?.className).not.toContain("max-w-[140px]");
    expect(targetDiv?.className).toContain("w-full");
    expect(targetDiv?.textContent).toContain("sess_a5160918273645");

    // 2. 结果列：success 降噪为低饱和文本+微点（无 StatusBadge），denied/failed 保留醒目 StatusBadge
    const rows = Array.from(table.querySelectorAll("tbody tr"));
    const okResultCell = rows[0]!.querySelectorAll("td")[4]!;
    const deniedResultCell = rows[1]!.querySelectorAll("td")[4]!;
    const failedResultCell = rows[2]!.querySelectorAll("td")[4]!;

    expect(okResultCell.querySelector('[data-status-tone]')).toBeNull();
    expect(okResultCell.querySelector('[data-audit-result="success"]')).toBeTruthy();
    expect(okResultCell.textContent).toContain("成功");

    expect(deniedResultCell.querySelector('[data-status-tone="warn"]')?.textContent).toBe("已拒绝");
    expect(failedResultCell.querySelector('[data-status-tone="danger"]')?.textContent).toBe("失败");

    // 3. 展开详情精简为单层平铺结构（行底 bg-sidebar/45，内部 <dl> 与 <pre> 不再套娃 bg-elevated 边框子卡）
    fireEvent.click(screen.getByTestId("audit-detail-toggle-aud-728-ok"));
    const detailRow = await screen.findByTestId("audit-detail-row-aud-728-ok");
    expect(detailRow.className).toContain("bg-sidebar/45");
    expect(detailRow.querySelector(".rounded-xl.border.bg-sidebar")).toBeNull();

    const kv = within(detailRow).getByTestId("audit-detail-kv-aud-728-ok");
    expect(kv.className).not.toContain("bg-elevated");
    expect(kv.className).not.toContain("rounded-lg");

    fireEvent.click(within(detailRow).getByTestId("audit-detail-raw-toggle-aud-728-ok"));
    const rawPre = within(detailRow).getByTestId("audit-detail-raw-json-aud-728-ok");
    expect(rawPre.className).not.toContain("bg-elevated");
    expect(rawPre.className).not.toContain("rounded-lg");
    expect(rawPre.textContent).toContain('"action": "runtime.session_space.inspect"');
  });
});
