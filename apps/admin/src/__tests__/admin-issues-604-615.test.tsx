// @vitest-environment happy-dom
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type {
  AuditLogRecord,
  CloudSessionSpaceRuntimeDetail,
  CloudSessionSpaceSummary,
  QuotaRule,
  UsageDashboardStats,
  UsageLogRecord,
  WebToolUsageStats
} from "@tracking-harness/protocol";
import { AuditLogsView } from "../components/AuditLogsView.js";
import { MyUsageView } from "../components/MyUsageView.js";
import { QuotasUsageView } from "../components/QuotasUsageView.js";
import { RuntimeView } from "../components/RuntimeView.js";
import { WebToolsView } from "../components/WebToolsView.js";
import {
  AUDIT_ACTION_CATEGORIES,
  formatAuditActionLabel,
  formatAuditTargetTypeLabel
} from "../utils/labels.js";
import {
  makeMockAdminClient,
  now,
  registerAdminCleanup,
  selectCustomSelectOption
} from "./helpers/admin-test-helpers.js";

registerAdminCleanup();

function makeSpace(sessionId: string, title: string, spaceStatus: "running" | "stopped" = "running"): CloudSessionSpaceSummary {
  return {
    sessionId,
    orgId: "org-1",
    ownerUserId: "u-member",
    ownerEmail: "member@acme.dev",
    ownerDisplayName: "Carl Member",
    title,
    sessionStatus: "idle",
    spaceId: `csp_${sessionId}`,
    spaceStatus,
    sandboxImage: "local-process",
    lastActiveAt: now,
    createdAt: now,
    updatedAt: now
  };
}

function makeRuntimeDetail(space: CloudSessionSpaceSummary, chatTitle: string): CloudSessionSpaceRuntimeDetail {
  return {
    space,
    health: { ok: space.spaceStatus === "running", mode: "local", vncAvailable: false },
    sessions: [
      {
        id: `chat-${space.sessionId}`,
        title: chatTitle,
        status: "idle",
        permissionMode: "auto",
        workspaceRoot: `/tmp/${space.sessionId}`,
        lastSeq: 6,
        isArchived: false,
        createdAt: now,
        updatedAt: now
      }
    ],
    storageStats: {
      workspaceBytes: 4096,
      dataBytes: 8192,
      dbBytes: 2048,
      browserProfileBytes: 0,
      memoriesBytes: 0,
      skillsBytes: 0,
      fileCount: 3,
      dbPath: `/tmp/${space.sessionId}/harness.db`,
      collectedAt: now
    },
    routines: []
  };
}

function makeUsageDashboard(
  range: "today" | "7d" | "30d",
  requests: number,
  totalTokens: number
): UsageDashboardStats {
  return {
    range,
    from: now,
    to: now,
    totals: {
      requests,
      inputTokens: Math.floor(totalTokens * 0.7),
      outputTokens: totalTokens - Math.floor(totalTokens * 0.7),
      totalTokens,
      costUsd: requests * 0.01,
      orgCostUsd: requests * 0.01,
      personalByokCostUsd: 0,
      orgTokens: totalTokens,
      personalByokTokens: 0
    },
    byModel: [],
    byUser: [],
    byWorkspace: [],
    byDay: []
  };
}

function makeUsageLog(id: string, modelKey: string): UsageLogRecord {
  return {
    id,
    requestId: `req-${id}`,
    orgId: "org-1",
    userId: "u-member",
    userEmail: "member@acme.dev",
    workspaceId: "ws-1",
    providerId: "prov-1",
    modelId: "m-1",
    providerType: "openai",
    modelKey,
    billingSource: "org",
    callSource: "interactive",
    inputTokens: 100,
    cachedInputTokens: 0,
    reasoningTokens: 0,
    outputTokens: 50,
    totalTokens: 150,
    costUsd: 0.002,
    latencyMs: 240,
    httpStatus: 200,
    status: "ok",
    createdAt: now
  };
}

function deferred<T>() {
  let resolve!: (val: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("apps/admin issues #604 #605 #607 #612 #615", () => {
  it("clears stale runtime detail on switch/failure and guards against out-of-order responses (#604)", async () => {
    const spaceA = makeSpace("sess-space-a", "Space Alpha");
    const spaceB = makeSpace("sess-space-b", "Space Beta");
    const detailA = makeRuntimeDetail(spaceA, "Alpha Only Conversation");
    const detailB = makeRuntimeDetail(spaceB, "Beta Only Conversation");

    const slowA = deferred<CloudSessionSpaceRuntimeDetail>();
    const fastB = deferred<CloudSessionSpaceRuntimeDetail>();
    let callCount = 0;

    const getDetailSpy = vi.fn((sessionId: string) => {
      callCount += 1;
      if (callCount === 1 && sessionId === "sess-space-a") return Promise.resolve(detailA);
      if (sessionId === "sess-space-b") return fastB.promise;
      return slowA.promise;
    });
    const cloudSessionActionSpy = vi.fn(async () => ({ ok: true }));

    const client = makeMockAdminClient({
      listSessionSpaces: vi.fn(async () => [spaceA, spaceB]),
      getSessionSpaceRuntimeDetail: getDetailSpy,
      cloudSessionAction: cloudSessionActionSpy
    });

    render(<RuntimeView client={client} canWrite={true} />);

    // 初始加载空间 A 成功
    expect(await screen.findByText("Alpha Only Conversation")).toBeTruthy();

    // 切换到空间 B，立即清空空间 A 的旧详情；空间 B 请求失败后不残留 A 的会话列表
    const spaceSelect = screen.getByLabelText("选择要巡检的会话空间");
    selectCustomSelectOption(spaceSelect, "sess-space-b");

    expect(screen.queryByText("Alpha Only Conversation")).toBeNull();
    fastB.reject(new Error("空间 Beta 巡检超时"));
    expect(await screen.findByRole("alert")).toBeTruthy();
    expect(screen.getByRole("alert").textContent).toContain("空间 Beta 巡检超时");
    expect(screen.queryByText("Alpha Only Conversation")).toBeNull();

    // 验证乱序竞态：先切回 A（慢请求未返回），再切到 B（快请求先返回）
    const fastB2 = deferred<CloudSessionSpaceRuntimeDetail>();
    getDetailSpy.mockImplementation((sessionId: string) => {
      if (sessionId === "sess-space-a") return slowA.promise;
      return fastB2.promise;
    });

    selectCustomSelectOption(spaceSelect, "sess-space-a");
    selectCustomSelectOption(spaceSelect, "sess-space-b");

    fastB2.resolve(detailB);
    expect(await screen.findByText("Beta Only Conversation")).toBeTruthy();

    // 迟到的空间 A 响应必须被丢弃，不能覆盖当前选中的空间 B
    slowA.resolve(detailA);
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.getByText("Beta Only Conversation")).toBeTruthy();
    expect(screen.queryByText("Alpha Only Conversation")).toBeNull();

    // 针对空间 B 的会话行归档操作经「更多」菜单触发，并绑定行级 sessionId ("chat-sess-space-b") (#659)
    fireEvent.click(screen.getByTestId("runtime-session-more-chat-sess-space-b"));
    fireEvent.click(await screen.findByRole("menuitem", { name: "归档会话 Beta Only Conversation" }));
    await waitFor(() => {
      expect(cloudSessionActionSpy).toHaveBeenCalledWith("chat-sess-space-b", "archive");
    });
  });

  it("guards range-switch race conditions and supports server pagination with total count in MyUsageView (#605)", async () => {
    const slow30d = deferred<{ dashboard: UsageDashboardStats; logs: UsageLogRecord[]; logsTotal: number }>();
    const fastToday = deferred<{ dashboard: UsageDashboardStats; logs: UsageLogRecord[]; logsTotal: number }>();

    const getMyUsageSpy = vi.fn(
      (
        range: "today" | "7d" | "30d" = "30d",
        opts?: string | { tz?: string; limit?: number; offset?: number }
      ) => {
        const offset = typeof opts === "object" ? opts?.offset ?? 0 : 0;
        if (range === "30d" && offset === 0) return slow30d.promise;
        if (range === "today" && offset === 0) return fastToday.promise;
        return Promise.resolve({
          dashboard: makeUsageDashboard(range, 25, 2500),
          logs: [makeUsageLog("log-p2-1", "gpt-4o-page-2")],
          logsTotal: 25
        });
      }
    );

    const client = makeMockAdminClient({
      getMyUsage: getMyUsageSpy,
      getMyQuotas: vi.fn(async () => []),
      getMyCatalog: vi.fn(async () => ({
        models: [],
        policy: {
          defaultPermissionMode: "auto" as const,
          allowedPermissionModes: ["manual" as const, "auto" as const, "plan" as const],
          deniedTools: [],
          systemInstructionsPrefix: ""
        }
      }))
    });

    render(<MyUsageView client={client} />);

    // 初始加载 30d 尚未返回时，用户立即切换到「今日」
    fireEvent.click(screen.getByRole("button", { name: "今日" }));
    fastToday.resolve({
      dashboard: makeUsageDashboard("today", 25, 2500),
      logs: Array.from({ length: 20 }, (_, i) => ({
        ...makeUsageLog(`log-today-${i}`, `gpt-today-${i}`),
        reasoningEffort: i === 0 ? ("xhigh" as const) : null
      })),
      logsTotal: 25
    });

    expect(await screen.findByText("近期个人调用流水 · 共 25 条")).toBeTruthy();
    expect(screen.getByText("gpt-today-0")).toBeTruthy();
    expect(screen.getByText("推理强度")).toBeTruthy();
    expect(screen.getByText("极高")).toBeTruthy();
    expect(screen.getAllByText("—").length).toBeGreaterThanOrEqual(1);

    // 迟到的 30d 响应不能覆盖当前的「今日」视图
    slow30d.resolve({
      dashboard: makeUsageDashboard("30d", 999, 999000),
      logs: [makeUsageLog("log-stale-30d", "gpt-stale-30d")],
      logsTotal: 999
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.getByText("近期个人调用流水 · 共 25 条")).toBeTruthy();
    expect(screen.queryByText("gpt-stale-30d")).toBeNull();

    // 分页器显示 1 / 2，点击下一页携带 offset: 20 拉取第 2 页
    const pagination = screen.getByTestId("my-usage-logs-pagination");
    expect(pagination.textContent).toContain("1 / 2");
    fireEvent.click(within(pagination).getByRole("button", { name: "下一页" }));

    expect(await screen.findByText("gpt-4o-page-2")).toBeTruthy();
    expect(getMyUsageSpy).toHaveBeenLastCalledWith("today", { limit: 20, offset: 20 });
  });

  it("includes browser.* prefix in audit action categories and maps browser audit labels cleanly (#607)", async () => {
    const spacesCategory = AUDIT_ACTION_CATEGORIES.find((c) => c.id === "spaces");
    expect(spacesCategory?.prefixes).toContain("browser.");

    expect(formatAuditActionLabel("browser.profile.clear")).toBe("清理浏览器 Profile");
    expect(formatAuditActionLabel("browser.takeover.open")).toBe("开启浏览器人工接管");
    expect(formatAuditActionLabel("browser.takeover.close")).toBe("结束浏览器人工接管");
    expect(formatAuditActionLabel("browser.slot.force_release")).toBe("强制释放浏览器槽位");
    expect(formatAuditActionLabel("browser.pool.reap")).toBe("回收空闲浏览器实例");
    expect(formatAuditActionLabel("browser.unknown.event")).toBe("浏览器池操作");

    expect(formatAuditTargetTypeLabel("browser_pool")).toBe("浏览器池");
    expect(formatAuditTargetTypeLabel("browser_slot")).toBe("浏览器槽位");
    expect(formatAuditTargetTypeLabel("browser_lease")).toBe("浏览器租约");
    expect(formatAuditTargetTypeLabel("browser_profile")).toBe("浏览器 Profile");

    const browserLog: AuditLogRecord = {
      id: "aud-browser-1",
      orgId: "org-1",
      actorUserId: "u-org_admin",
      actorEmail: "org_admin@acme.dev",
      action: "browser.slot.force_release",
      targetType: "browser_slot",
      targetId: "slot-42",
      result: "success",
      detailJson: { released: true, destroyed: true },
      createdAt: now
    };
    const listAuditLogsSpy = vi.fn(async (_params?: { actionPrefixes?: string[] }) => ({
      items: [browserLog],
      total: 1
    }));
    const client = makeMockAdminClient({ listAuditLogs: listAuditLogsSpy });

    render(<AuditLogsView client={client} />);
    await screen.findByTestId("audit-logs-table-container");

    selectCustomSelectOption(screen.getByTestId("audit-category-filter"), "spaces");
    await waitFor(() => {
      const lastCall = listAuditLogsSpy.mock.calls.at(-1)?.[0];
      expect(lastCall?.actionPrefixes).toContain("browser.");
    });
    expect(screen.getByText("强制释放浏览器槽位")).toBeTruthy();
    expect(screen.getByText("浏览器槽位")).toBeTruthy();
  });

  it("blocks empty quota limits, preserves disabled state when editing, and supports enabled toggle (#612)", async () => {
    const disabledQuota: QuotaRule = {
      id: "q-disabled-1",
      orgId: "org-1",
      targetType: "org",
      targetId: "org-1",
      period: "monthly",
      maxCostUsd: 200,
      maxTotalTokens: null,
      enabled: false,
      createdAt: now,
      updatedAt: now
    };
    const upsertQuotaSpy = vi.fn(async (input) => ({
      ...disabledQuota,
      maxCostUsd: input.maxCostUsd ?? null,
      maxTotalTokens: input.maxTotalTokens ?? null,
      enabled: input.enabled ?? true
    }));

    const client = makeMockAdminClient({
      listQuotas: vi.fn(async () => [disabledQuota]),
      upsertQuota: upsertQuotaSpy
    });

    render(<QuotasUsageView client={client} canWrite={true} orgId="org-1" orgName="Acme Corp" />);

    const row = await screen.findByTestId("admin-quota-row-q-disabled-1");
    expect(row.className).toContain("opacity-65");
    expect(within(row).getByText("已停用")).toBeTruthy();

    // 1. 新建弹窗清空两项上限后禁止提交并给出明确提示
    fireEvent.click(screen.getByTestId("admin-quotas-add-btn"));
    const createForm = screen.getByTestId("quota-create-form");
    fireEvent.change(within(createForm).getByLabelText("费用上限 (USD)"), { target: { value: "" } });
    fireEvent.change(within(createForm).getByLabelText("Token 上限"), { target: { value: "" } });
    fireEvent.click(within(createForm).getByRole("button", { name: "确认新增" }));

    expect(await within(createForm).findByTestId("quota-form-error")).toBeTruthy();
    expect(within(createForm).getByTestId("quota-form-error").textContent).toContain("至少需要填写一项");
    expect(upsertQuotaSpy).not.toHaveBeenCalled();

    fireEvent.click(within(createForm).getByRole("button", { name: "取消" }));

    // 2. 编辑已禁用规则且不改开关，仅修改上限保存时，必须保留 enabled: false
    fireEvent.click(within(row).getByTestId("quota-edit-btn-q-disabled-1"));
    const editForm = screen.getByTestId("quota-create-form");
    const enabledSwitch = within(editForm).getByTestId("quota-enabled-switch");
    expect(enabledSwitch.getAttribute("aria-checked")).toBe("false");

    fireEvent.change(within(editForm).getByLabelText("费用上限 (USD)"), { target: { value: "350" } });
    fireEvent.click(within(editForm).getByRole("button", { name: "保存上限" }));

    await waitFor(() => {
      expect(upsertQuotaSpy).toHaveBeenCalledWith({
        targetType: "org",
        targetId: "org-1",
        period: "monthly",
        maxCostUsd: 350,
        maxTotalTokens: null,
        enabled: false
      });
    });

    // 3. 再次编辑并主动开启开关，提交 enabled: true
    fireEvent.click(within(row).getByTestId("quota-edit-btn-q-disabled-1"));
    const editForm2 = screen.getByTestId("quota-create-form");
    fireEvent.click(within(editForm2).getByTestId("quota-enabled-switch"));
    expect(within(editForm2).getByTestId("quota-enabled-switch").getAttribute("aria-checked")).toBe("true");
    fireEvent.click(within(editForm2).getByRole("button", { name: "保存上限" }));

    await waitFor(() => {
      expect(upsertQuotaSpy).toHaveBeenLastCalledWith(
        expect.objectContaining({
          enabled: true
        })
      );
    });
  });

  it("renders neutral placeholders on zero calls and non-green warning tone when all calls are denied or failed (#615)", async () => {
    const renderWithStats = async (stats: WebToolUsageStats) => {
      const client = makeMockAdminClient({
        getWebToolUsage: vi.fn(async () => ({ stats, logs: [], total: 0 }))
      });
      const result = render(<WebToolsView client={client} canWrite={true} />);
      await screen.findByTestId("web-tools-stats-strip");
      return result;
    };

    // 1. 零调用态：成功率与平均延迟均显示中性灰「—」
    const viewZero = await renderWithStats({
      range: "7d",
      totalRequests: 0,
      searchRequests: 0,
      fetchRequests: 0,
      successCount: 0,
      notFoundCount: 0,
      deniedCount: 0,
      errorCount: 0,
      successRate: 0,
      avgLatencyMs: 0,
      estimatedCostUsd: 0
    });
    const zeroRate = screen.getByTestId("web-tools-success-rate");
    const zeroLatency = screen.getByTestId("web-tools-avg-latency");
    expect(zeroRate.textContent).toBe("—");
    expect(zeroRate.className).toContain("text-fg-muted");
    expect(zeroRate.className).not.toContain("text-status-success-fg");
    expect(zeroLatency.textContent).toBe("—");
    expect(zeroLatency.className).toContain("text-fg-muted");
    viewZero.unmount();

    // 2. 全部被策略拦截态：0% 且不得为绿色
    const viewDenied = await renderWithStats({
      range: "7d",
      totalRequests: 4,
      searchRequests: 4,
      fetchRequests: 0,
      successCount: 0,
      notFoundCount: 0,
      deniedCount: 4,
      errorCount: 0,
      successRate: 0,
      avgLatencyMs: 12,
      estimatedCostUsd: 0
    });
    const deniedRate = screen.getByTestId("web-tools-success-rate");
    const deniedLatency = screen.getByTestId("web-tools-avg-latency");
    expect(deniedRate.textContent).toBe("0%");
    expect(deniedRate.className).toContain("text-status-warn-fg");
    expect(deniedRate.className).not.toContain("text-status-success-fg");
    expect(deniedLatency.textContent).toBe("12ms");
    viewDenied.unmount();

    // 3. 存在失败态：告警色
    const viewError = await renderWithStats({
      range: "7d",
      totalRequests: 5,
      searchRequests: 3,
      fetchRequests: 2,
      successCount: 3,
      notFoundCount: 0,
      deniedCount: 0,
      errorCount: 2,
      successRate: 0.6,
      avgLatencyMs: 320,
      estimatedCostUsd: 0.02
    });
    const errRate = screen.getByTestId("web-tools-success-rate");
    expect(errRate.textContent).toBe("60%");
    expect(errRate.className).toContain("text-status-warn-fg");
    expect(screen.getByTestId("web-tools-avg-latency").textContent).toBe("320ms");
    viewError.unmount();

    // 4. 全部成功态：绿色 100%
    const viewOk = await renderWithStats({
      range: "7d",
      totalRequests: 5,
      searchRequests: 5,
      fetchRequests: 0,
      successCount: 5,
      notFoundCount: 0,
      deniedCount: 0,
      errorCount: 0,
      successRate: 1,
      avgLatencyMs: 185,
      estimatedCostUsd: 0.01
    });
    const okRate = screen.getByTestId("web-tools-success-rate");
    expect(okRate.textContent).toBe("100%");
    expect(okRate.className).toContain("text-status-success-fg");
    expect(screen.getByTestId("web-tools-avg-latency").textContent).toBe("185ms");
    viewOk.unmount();
  });
});
