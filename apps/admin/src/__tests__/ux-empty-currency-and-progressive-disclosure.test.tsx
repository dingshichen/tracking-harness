// @vitest-environment happy-dom
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within
} from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type {
  AdminOverviewStats,
  CloudSessionSpaceRuntimeDetail,
  CloudSessionSpaceSummary,
  OrganizationSummary,
  QuotaRule
} from "@tracking-harness/protocol";
import { formatUsd } from "../components/AdminPrimitives.js";
import { AdminToastProvider } from "../components/AdminToast.js";
import { MyResourcesView } from "../components/MyResourcesView.js";
import { MyUsageView } from "../components/MyUsageView.js";
import { OverviewView } from "../components/OverviewView.js";
import { PolicyView } from "../components/PolicyView.js";
import { QuotasUsageView } from "../components/QuotasUsageView.js";
import { RuntimeView } from "../components/RuntimeView.js";
import { WebToolsView } from "../components/WebToolsView.js";
import {
  makeMockAdminClient,
  makeOrg,
  now,
  readCustomSelectOptions,
  registerAdminCleanup
} from "./helpers/admin-test-helpers.js";

registerAdminCleanup();

/**
 * 中控管理台空态收口、金额口径统一、目标名称净化、开关统一及表单渐进式披露回归测试 (#542 #543 #544 #551 #552 #553 #554 #557)。
 * @author ding.shichen
 */
describe("apps/admin UX empty states, currency, quotas, runtime, policy & web tools", () => {
  it("renders quiet empty states without title-only blank cards and aligns currency/metric labels (#542 #543)", async () => {
    expect(formatUsd(0)).toBe("$0.00");
    expect(formatUsd(500)).toBe("$500.00");
    expect(formatUsd(0.0023)).toBe("$0.0023");

    const emptyOverview: AdminOverviewStats = {
      totalUsers: 2,
      activeUsers: 1,
      totalWorkspaces: 1,
      runningSandboxes: 1,
      errorSandboxes: 0,
      runningSessionSpaces: 1,
      retainedSessionSpaces: 1,
      errorSessionSpaces: 0,
      activeLoginSessions: 1,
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
        requests: 3,
        inputTokens: 8000,
        outputTokens: 4000,
        totalTokens: 12000,
        costUsd: 12.5,
        orgCostUsd: 12.5,
        personalByokCostUsd: 0,
        orgTokens: 12000,
        personalByokTokens: 0
      },
      modelHealth: [],
      quotaWarnings: []
    };

    const client = makeMockAdminClient({
      getOverview: vi.fn(async () => emptyOverview),
      getMyCatalog: vi.fn(async () => ({
        models: [],
        policy: {
          defaultPermissionMode: "auto" as const,
          allowedPermissionModes: ["auto", "manual"] as Array<"auto" | "manual">,
          deniedTools: [],
          systemInstructionsPrefix: ""
        },
        orgMcpCatalog: [],
        webToolsEnabled: false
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
            orgTokens: 0,
            orgCostUsd: 0,
            personalByokTokens: 0,
            personalByokCostUsd: 0
          },
          byUser: [],
          byModel: [],
          byWorkspace: [],
          byDay: []
        },
        logs: []
      })),
      getMyQuotas: vi.fn(async () => [])
    });

    const overviewRender = render(<OverviewView client={client} />);
    expect(await screen.findByTestId("admin-overview-model-health-empty")).toBeTruthy();
    expect(screen.getByTestId("admin-overview-model-health-empty").textContent).toContain("暂无调用记录");
    expect(screen.getByTestId("admin-overview-quota-warnings-empty").textContent).toContain("配额使用正常");

    // 指标标题与数值匹配，金额两位小数且统一使用「组织支出」
    const overviewText = overviewRender.container.textContent ?? "";
    expect(overviewText).toContain("今日 Token 用量");
    expect(overviewText).toContain("本月 Token 用量");
    expect(overviewText).not.toContain("今日用量 (Token / 费用)");
    expect(overviewText).not.toContain("组织花费");
    expect(overviewText).toContain("组织支出 $0.00");
    expect(overviewText).toContain("组织支出 $12.50");
    expect(overviewText).not.toContain("$0.0000");

    overviewRender.unmount();

    const resourcesRender = render(<MyResourcesView client={client} />);
    expect(await screen.findByTestId("my-resources-models-empty")).toBeTruthy();
    expect(screen.getByTestId("my-resources-models-empty").textContent).toContain("暂未获得组织模型授权");
    resourcesRender.unmount();

    render(<MyUsageView client={client} />);
    expect(await screen.findByTestId("my-usage-quotas-empty")).toBeTruthy();
    expect(screen.getByTestId("my-usage-by-model-empty").textContent).toContain("暂无模型用量记录");
    expect(screen.queryByTestId("my-usage-by-workspace-empty")).toBeNull();
    expect(screen.queryByText("按工作区统计")).toBeNull();
    expect(screen.queryByText(/活跃工作区/)).toBeNull();
    expect(screen.getByTestId("my-usage-logs-empty").textContent).toContain("暂无调用记录");
    expect(screen.getByText("组织支出")).toBeTruthy();
  });

  it("hides internal org IDs in quota target selector/rows and collapses create form when rules exist (#543 #544 #554)", async () => {
    const existingQuota: QuotaRule = {
      id: "q-org-544",
      orgId: "org_ffc87e120c147ed",
      targetType: "org",
      targetId: "org_ffc87e120c147ed",
      period: "monthly",
      maxCostUsd: 500,
      maxTotalTokens: null,
      enabled: true,
      createdAt: now,
      updatedAt: now
    };
    const quotasStore: QuotaRule[] = [existingQuota];
    const upsertQuotaSpy = vi.fn(async (input) => {
      const existingIdx = quotasStore.findIndex(
        (q) =>
          q.targetType === input.targetType &&
          q.targetId === input.targetId &&
          q.period === input.period
      );
      if (existingIdx >= 0) {
        const updated: QuotaRule = {
          ...quotasStore[existingIdx]!,
          maxCostUsd: input.maxCostUsd ?? null,
          maxTotalTokens: input.maxTotalTokens ?? null,
          updatedAt: now
        };
        quotasStore[existingIdx] = updated;
        return updated;
      }
      const created: QuotaRule = {
        id: `q-created-${quotasStore.length + 1}`,
        orgId: "org_ffc87e120c147ed",
        targetType: input.targetType,
        targetId: input.targetId,
        period: input.period,
        maxCostUsd: input.maxCostUsd ?? null,
        maxTotalTokens: input.maxTotalTokens ?? null,
        enabled: true,
        createdAt: now,
        updatedAt: now
      };
      quotasStore.push(created);
      return created;
    });

    const client = makeMockAdminClient({
      listQuotas: vi.fn(async () => [...quotasStore]),
      upsertQuota: upsertQuotaSpy
    });

    const { unmount } = render(
      <AdminToastProvider>
        <QuotasUsageView
          client={client}
          canWrite
          orgId="org_ffc87e120c147ed"
          orgName="E2E Organization"
        />
      </AdminToastProvider>
    );

    const view = await screen.findByTestId("admin-quotas-usage-view");
    const row = await within(view).findByTestId("admin-quota-row-q-org-544");

    // 规则行不裸露内部组织 ID，放进 title；金额两位小数 $500.00；指标口径为「组织支出」
    expect(row.textContent).toContain("E2E Organization");
    expect(row.textContent).not.toContain("org_ffc87e120c147ed");
    expect(row.textContent).toContain("$500.00");
    expect(row.textContent).not.toContain("$500.0000");
    expect(within(row).getByText("E2E Organization").getAttribute("title")).toBe("org_ffc87e120c147ed");
    expect(within(view).getByText("组织支出")).toBeTruthy();
    expect(within(view).queryByText("组织托管支出")).toBeNull();

    // 有规则时默认不打开弹窗
    const toggleBtn = within(view).getByTestId("admin-quotas-add-btn");
    expect(toggleBtn.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByTestId("quota-create-form")).toBeNull();

    // 点击「新增配额」弹出 AdminModal，目标对象下拉只展示组织名，不拼接内部 ID
    fireEvent.click(toggleBtn);
    expect(toggleBtn.getAttribute("aria-expanded")).toBe("true");
    const form = screen.getByTestId("quota-create-form");
    const targetSelect = within(form).getByLabelText("目标对象") as HTMLButtonElement;
    expect(readCustomSelectOptions(targetSelect).map(({ value, text }) => ({ value, text }))).toEqual([
      { value: "org_ffc87e120c147ed", text: "E2E Organization" }
    ]);

    // 提交创建后自动关闭弹窗
    fireEvent.click(within(form).getByRole("button", { name: "确认新增" }));
    await waitFor(() => {
      expect(upsertQuotaSpy).toHaveBeenCalledTimes(1);
      expect(screen.queryByTestId("quota-create-form")).toBeNull();
    });
    expect(toggleBtn.getAttribute("aria-expanded")).toBe("false");

    // 点击行内「编辑」按钮可在弹窗中修改上限并直接调用 upsertQuota (#564)
    fireEvent.click(within(row).getByTestId("quota-edit-btn-q-org-544"));
    const editForm = screen.getByTestId("quota-create-form");
    const costInput = within(editForm).getByLabelText("费用上限 (USD)") as HTMLInputElement;
    expect(costInput.value).toBe("100");
    fireEvent.change(costInput, { target: { value: "800" } });
    fireEvent.click(within(editForm).getByRole("button", { name: "保存上限" }));
    await waitFor(() => {
      expect(upsertQuotaSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          targetType: "org",
          targetId: "org_ffc87e120c147ed",
          period: "monthly",
          maxCostUsd: 800
        })
      );
      expect(screen.queryByTestId("quota-create-form")).toBeNull();
    });

    unmount();

    // 无规则空态时不自动弹窗遮挡视口，显示简洁空态
    const emptyClient = makeMockAdminClient({
      listQuotas: vi.fn(async () => [])
    });
    render(
      <AdminToastProvider>
        <QuotasUsageView
          client={emptyClient}
          canWrite
          orgId="org_ffc87e120c147ed"
          orgName="E2E Organization"
        />
      </AdminToastProvider>
    );
    expect(await screen.findByTestId("admin-quotas-empty")).toBeTruthy();
    expect(screen.queryByTestId("quota-create-form")).toBeNull();
  });

  it("hides duplicate disabled-webhook pill in RuntimeView while keeping rotate button for enabled webhooks (#551)", async () => {
    const space: CloudSessionSpaceSummary = {
      sessionId: "sess-551",
      orgId: "org-1",
      ownerUserId: "u-1",
      ownerEmail: "alice@acme.dev",
      ownerDisplayName: "Alice",
      title: "Runtime Space",
      sessionStatus: "idle",
      spaceId: "csp_551",
      spaceStatus: "running",
      sandboxImage: "local-process",
      lastActiveAt: now,
      createdAt: now,
      updatedAt: now
    };
    const runtimeDetail: CloudSessionSpaceRuntimeDetail = {
      space,
      health: { ok: true, mode: "local", vncAvailable: false },
      sessions: [],
      storageStats: {
        workspaceBytes: 1024,
        dataBytes: 1024,
        dbBytes: 1024,
        browserProfileBytes: 0,
        memoriesBytes: 0,
        skillsBytes: 0,
        fileCount: 1,
        dbPath: ".tracking-harness/harness.db",
        collectedAt: now
      },
      routines: [
        {
          id: "rtn-disabled-wh",
          name: "E2E Morning Check",
          prompt: "Daily health check",
          scheduleCron: "0 9 * * *",
          webhookEnabled: false,
          enabled: true,
          workspaceId: "sess-551",
          lastStatus: "idle"
        },
        {
          id: "rtn-enabled-wh",
          name: "E2E Webhook Triggered",
          prompt: "Run on webhook",
          webhookEnabled: true,
          enabled: true,
          workspaceId: "sess-551",
          lastStatus: "idle"
        }
      ]
    };

    const client = makeMockAdminClient({
      listSessionSpaces: vi.fn(async () => [space]),
      getSessionSpaceRuntimeDetail: vi.fn(async () => runtimeDetail)
    });

    render(
      <AdminToastProvider>
        <RuntimeView client={client} canWrite />
      </AdminToastProvider>
    );

    const disabledRow = await screen.findByTestId("admin-routine-item-rtn-disabled-wh");
    expect(disabledRow.textContent).not.toContain("Webhook 未启用");
    expect(disabledRow.textContent).not.toContain("未启用 Webhook（不可轮换密钥）");
    expect(within(disabledRow).queryByRole("button", { name: "轮换 Webhook 密钥" })).toBeNull();

    const enabledRow = screen.getByTestId("admin-routine-item-rtn-enabled-wh");
    expect(enabledRow.textContent).toContain("Webhook 已启用");
    expect(within(enabledRow).getByRole("button", { name: "轮换 Webhook 密钥" })).toBeTruthy();
  });

  it("groups PolicyView into 3 sections with collapsed defaults, live summaries, and quiet header save bar (#542 #553)", async () => {
    const initialOrg: OrganizationSummary = {
      ...makeOrg(),
      maxRunningSessionSpaces: 12,
      maxRetainedSessionSpaces: 40,
      sessionSpaceRetentionDays: 21,
      sessionSpaceIdleTimeoutMinutes: 45,
      sandboxImage: "tracking-harness/sandbox:v2",
      systemInstructionsPrefix: ""
    };
    const updateOrgSpy = vi.fn(async (patch: Partial<OrganizationSummary>) => ({
      ...initialOrg,
      ...patch
    }));
    const client = makeMockAdminClient({
      getOrganization: vi.fn(async () => initialOrg),
      updateOrganization: updateOrgSpy
    });

    render(
      <AdminToastProvider>
        <PolicyView client={client} canWrite />
      </AdminToastProvider>
    );

    const view = await screen.findByTestId("admin-policy-view");
    const saveBar = await within(view).findByTestId("policy-save-bar");
    // 未修改态无独立空壳白卡边框，仅呈现标题与保存按钮
    expect(saveBar.className).not.toContain("border-subtle");
    expect(within(saveBar).queryByTestId("policy-unsaved-notice")).toBeNull();

    // 权限与工具默认展开；资源与保留、高级默认折叠且展示当前值摘要
    expect(within(view).getByTestId("policy-section-permissions")).toBeTruthy();
    const resToggle = within(view).getByTestId("policy-section-resources-toggle");
    const advToggle = within(view).getByTestId("policy-section-advanced-toggle");
    expect(resToggle.getAttribute("aria-expanded")).toBe("false");
    expect(advToggle.getAttribute("aria-expanded")).toBe("false");
    expect(within(view).queryByLabelText("最大同时运行会话空间数")).toBeNull();
    expect(within(view).queryByLabelText("默认沙箱容器镜像")).toBeNull();

    expect(within(view).getByTestId("policy-section-resources-summary").textContent).toContain("运行上限 12");
    expect(within(view).getByTestId("policy-section-resources-summary").textContent).toContain("保留 21 天");
    expect(within(view).getByTestId("policy-section-advanced-summary").textContent).toContain(
      "沙箱镜像 tracking-harness/sandbox:v2"
    );
    expect(within(view).getByTestId("policy-section-advanced-summary").textContent).toContain("未配置前置提示词");

    // 展开态立即隐藏头部摘要避免重复，编辑后折叠恢复展示更新后的摘要 (#568)
    fireEvent.click(resToggle);
    expect(resToggle.getAttribute("aria-expanded")).toBe("true");
    expect(within(view).queryByTestId("policy-section-resources-summary")).toBeNull();
    fireEvent.change(within(view).getByLabelText("最大同时运行会话空间数"), { target: { value: "8" } });
    fireEvent.click(resToggle);
    expect(within(view).getByTestId("policy-section-resources-summary").textContent).toContain("运行上限 8");

    fireEvent.click(advToggle);
    expect(advToggle.getAttribute("aria-expanded")).toBe("true");
    expect(within(view).queryByTestId("policy-section-advanced-summary")).toBeNull();
    fireEvent.change(within(view).getByLabelText("组织强制前置系统提示词约束"), {
      target: { value: "禁止泄露凭据" }
    });
    fireEvent.click(advToggle);
    expect(within(view).getByTestId("policy-section-advanced-summary").textContent).toContain("已配置前置提示词");

    expect(saveBar.className).toContain("border-accent");
    fireEvent.click(within(saveBar).getByRole("button", { name: "保存组织策略" }));
    await waitFor(() => {
      expect(updateOrgSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          maxRunningSessionSpaces: 8,
          systemInstructionsPrefix: "禁止泄露凭据"
        })
      );
    });
  });

  it("uses Switch primitives and folds advanced web-tool parameters with non-default summary (#552 #557)", async () => {
    const updateCfgSpy = vi.fn(async (patch) => ({
      enabled: true,
      searchEnabled: true,
      fetchEnabled: true,
      defaultSearchProviderId: null,
      defaultFetchProviderId: null,
      fallbackSearchProviderIds: [],
      fallbackFetchProviderIds: [],
      defaultSearchCount: 10,
      defaultLocalization: "",
      maxFetchContentChars: 40000,
      timeoutMs: 25000,
      allowDomainPatterns: ["docs.github.com", "*.deepseek.com"],
      denyDomainPatterns: ["*.internal.corp"],
      ...patch
    }));

    const client = makeMockAdminClient({
      getWebToolsConfig: vi.fn(async () => ({
        enabled: true,
        searchEnabled: true,
        fetchEnabled: false,
        defaultSearchProviderId: null,
        defaultFetchProviderId: null,
        fallbackSearchProviderIds: [],
        fallbackFetchProviderIds: [],
        defaultSearchCount: 10,
        defaultLocalization: "",
        maxFetchContentChars: 40000,
        timeoutMs: 25000,
        allowDomainPatterns: ["docs.github.com", "*.deepseek.com"],
        denyDomainPatterns: ["*.internal.corp"]
      })),
      updateWebToolsConfig: updateCfgSpy
    });

    render(
      <AdminToastProvider>
        <WebToolsView client={client} canWrite />
      </AdminToastProvider>
    );

    const view = await screen.findByTestId("web-tools-view");

    // 三张主开关使用 Switch 原语 (role="switch") 而非原生 checkbox
    const mainSwitch = within(view).getByRole("switch", { name: "启用组织联网工具" });
    const searchSwitch = within(view).getByRole("switch", { name: "开放网页搜索" });
    const fetchSwitch = within(view).getByRole("switch", { name: "开放网页抓取" });
    expect(mainSwitch.getAttribute("aria-checked")).toBe("true");
    expect(searchSwitch.getAttribute("aria-checked")).toBe("true");
    expect(fetchSwitch.getAttribute("aria-checked")).toBe("false");

    // 高级参数默认折叠，展示非默认值摘要
    const advToggle = within(view).getByTestId("web-tools-advanced-toggle");
    expect(advToggle.getAttribute("aria-expanded")).toBe("false");
    expect(within(view).queryByLabelText(/允许抓取域名白名单/)).toBeNull();
    const summaryText = within(view).getByTestId("web-tools-advanced-summary").textContent ?? "";
    expect(summaryText).toContain("超时 25000 ms");
    expect(summaryText).toContain("白名单 2 项");
    expect(summaryText).toContain("黑名单 1 项");

    // 展开高级参数时隐藏摘要避免重复，修改后折叠恢复更新摘要并触发 isDirty
    fireEvent.click(advToggle);
    expect(advToggle.getAttribute("aria-expanded")).toBe("true");
    expect(within(view).queryByTestId("web-tools-advanced-summary")).toBeNull();
    fireEvent.change(within(view).getByLabelText("请求超时（毫秒）"), { target: { value: "30000" } });
    fireEvent.click(advToggle);
    expect(within(view).getByTestId("web-tools-advanced-summary").textContent).toContain("超时 30000 ms");
    expect(within(view).getByTestId("web-tools-config-unsaved-notice")).toBeTruthy();

    fireEvent.click(within(view).getByTestId("save-web-tools-config-btn"));
    await waitFor(() => {
      expect(updateCfgSpy).toHaveBeenCalledWith(expect.objectContaining({ timeoutMs: 30000 }));
    });
  });
});
