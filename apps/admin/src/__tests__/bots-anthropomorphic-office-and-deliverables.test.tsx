// @vitest-environment happy-dom
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type {
  AdminBotDeliverableItem,
  AdminBotRuntimeDetail,
  AdminBotSummary,
  AdminBotTicketItem
} from "@tracking-harness/protocol";
import type { AdminControlCenterClient } from "../api/admin-client.js";
import { AdminToastProvider } from "../components/AdminToast.js";
import { BotsView } from "../components/BotsView.js";
import { makeMockAdminClient, now, registerAdminCleanup } from "./helpers/admin-test-helpers.js";

registerAdminCleanup();

/**
 * 中控台 Bot 拟人化卡通员工工位、详情页工作记录时间线与产物库安全预览回归测试。
 * @author ding.shichen
 */
describe("apps/admin anthropomorphic Bot office view, activity timeline & deliverables library", () => {
  const sampleBots: AdminBotSummary[] = [
    {
      id: "bot-working",
      orgId: "org-1",
      name: "研发小李",
      avatar: { kind: "preset", presetId: "terminal", color: "ocean" },
      instructionsSummary: "负责前端缺陷排查与自动化测试编写",
      ownerUserId: "u-1",
      ownerDisplayName: "Alice",
      ownerEmail: "alice@acme.dev",
      ownerBotCount: 2,
      status: "active",
      healthIssue: null,
      runtime: {
        sandboxStatus: "running",
        isWorking: true,
        routerRunning: false,
        activeTicketCount: 1,
        workingTicketCount: 1,
        queuedTicketCount: 0,
        attentionTicketCount: 0,
        errorTicketCount: 0,
        completedTicketCount: 5,
        deliverableCount: 3,
        currentTaskTitle: "修复登录态刷新竞态",
        currentTaskState: "working",
        failedEffectCount: 0,
        pendingEffectCount: 0,
        droppedOutboxCount: 0,
        activeRoutineCount: 1,
        lastError: null,
        lastErrorAt: null,
        lastActivityAt: now
      },
      createdAt: now,
      updatedAt: now
    },
    {
      id: "bot-attention",
      orgId: "org-1",
      name: "产品小周",
      avatar: { kind: "preset", presetId: "feather", color: "amber" },
      instructionsSummary: "负责整理需求文档与上线方案",
      ownerUserId: "u-1",
      ownerDisplayName: "Alice",
      ownerEmail: "alice@acme.dev",
      ownerBotCount: 2,
      status: "active",
      healthIssue: null,
      runtime: {
        sandboxStatus: "running",
        isWorking: false,
        routerRunning: false,
        activeTicketCount: 1,
        workingTicketCount: 0,
        queuedTicketCount: 0,
        attentionTicketCount: 1,
        errorTicketCount: 0,
        completedTicketCount: 2,
        deliverableCount: 1,
        currentTaskTitle: "确认 Q4 路线图优先级",
        currentTaskState: "person/answer",
        failedEffectCount: 0,
        pendingEffectCount: 0,
        droppedOutboxCount: 0,
        activeRoutineCount: 0,
        lastError: null,
        lastErrorAt: null,
        lastActivityAt: now
      },
      createdAt: now,
      updatedAt: now
    },
    {
      id: "bot-idle",
      orgId: "org-1",
      name: "数据小陈",
      avatar: { kind: "preset", presetId: "compass", color: "sage" },
      ownerUserId: "u-2",
      ownerDisplayName: "Bob",
      ownerEmail: "bob@acme.dev",
      ownerBotCount: 1,
      status: "active",
      healthIssue: null,
      runtime: {
        sandboxStatus: "stopped",
        isWorking: false,
        routerRunning: false,
        activeTicketCount: 0,
        workingTicketCount: 0,
        queuedTicketCount: 0,
        attentionTicketCount: 0,
        errorTicketCount: 0,
        completedTicketCount: 4,
        deliverableCount: 2,
        currentTaskTitle: null,
        currentTaskState: null,
        failedEffectCount: 0,
        pendingEffectCount: 0,
        droppedOutboxCount: 0,
        activeRoutineCount: 0,
        lastError: null,
        lastErrorAt: null,
        lastActivityAt: now
      },
      createdAt: now,
      updatedAt: now
    },
    {
      id: "bot-offline",
      orgId: "org-1",
      name: "休假老王",
      avatar: { kind: "preset", presetId: "bot", color: "slate" },
      ownerUserId: "u-2",
      ownerDisplayName: "Bob",
      ownerEmail: "bob@acme.dev",
      ownerBotCount: 1,
      status: "disabled",
      healthIssue: null,
      runtime: {
        sandboxStatus: "stopped",
        isWorking: false,
        routerRunning: false,
        activeTicketCount: 0,
        workingTicketCount: 0,
        queuedTicketCount: 0,
        attentionTicketCount: 0,
        errorTicketCount: 0,
        completedTicketCount: 1,
        deliverableCount: 0,
        currentTaskTitle: null,
        currentTaskState: null,
        failedEffectCount: 0,
        pendingEffectCount: 0,
        droppedOutboxCount: 0,
        activeRoutineCount: 0,
        lastError: null,
        lastErrorAt: null,
        lastActivityAt: null
      },
      createdAt: now,
      updatedAt: now
    }
  ];

  const sampleDeliverables: AdminBotDeliverableItem[] = [
    {
      id: "artifact:art-report",
      kind: "artifact",
      title: "登录竞态排查报告",
      deliveryRole: "final",
      ticketId: "tkt-done-1",
      ticketTitle: "修复登录态刷新竞态",
      sessionId: "sess-1",
      artifactKind: "markdown",
      content: "# 排查结论\n已通过互斥锁解决并发 refreshToken 竞态。",
      version: 2,
      filePath: "/work/fix-login/report.md",
      createdAt: now
    },
    {
      id: "artifact:art-html",
      kind: "artifact",
      title: "性能压测可视化看板",
      deliveryRole: "final",
      ticketId: "tkt-done-1",
      ticketTitle: "修复登录态刷新竞态",
      sessionId: "sess-1",
      artifactKind: "html",
      content: "<html><body><h1>压测通过</h1><script>alert('xss')</script></body></html>",
      version: 1,
      createdAt: now
    },
    {
      id: "file:file-csv",
      kind: "file",
      title: "latency-metrics.csv",
      deliveryRole: "final",
      ticketId: "tkt-done-1",
      ticketTitle: "修复登录态刷新竞态",
      sessionId: "sess-1",
      filePath: "/work/fix-login/latency-metrics.csv",
      fileCategory: "file",
      mimeType: "text/csv",
      sizeBytes: 2048,
      createdAt: now
    },
    {
      id: "file:file-draft",
      kind: "file",
      title: "temp-notes.txt",
      deliveryRole: "intermediate",
      ticketId: "tkt-done-1",
      ticketTitle: "修复登录态刷新竞态",
      sessionId: "sess-1",
      filePath: "/work/fix-login/temp-notes.txt",
      fileCategory: "file",
      mimeType: "text/plain",
      sizeBytes: 128,
      createdAt: now
    }
  ];

  const sampleTickets: AdminBotTicketItem[] = [
    {
      ticketId: "tkt-done-1",
      botId: "bot-working",
      botName: "研发小李",
      botOwnerDisplayName: "Alice",
      botOwnerEmail: "alice@acme.dev",
      botStatus: "active",
      title: "修复登录态刷新竞态",
      shortName: "fix-login",
      state: "completed",
      strength: "explicit",
      canRetry: false,
      preview: "已提交修复并补齐单元测试",
      assignmentCount: 1,
      undeliveredCount: 0,
      deliveryError: null,
      lastAssignmentReport: {
        state: "ready",
        summary: "已定位并发刷新导致令牌失效问题，补充单测并验证全量通过。",
        at: now
      },
      ended: { outcome: "completed", at: now, by: "executor" },
      createdAt: now,
      updatedAt: now
    },
    {
      ticketId: "tkt-active-1",
      botId: "bot-working",
      botName: "研发小李",
      botOwnerDisplayName: "Alice",
      botOwnerEmail: "alice@acme.dev",
      botStatus: "active",
      title: "优化列表首屏加载速度",
      shortName: "perf-list",
      state: "working",
      strength: "explicit",
      canRetry: false,
      preview: "正在分析组件重渲染热点",
      assignmentCount: 1,
      undeliveredCount: 0,
      deliveryError: null,
      lastAssignmentReport: null,
      createdAt: now,
      updatedAt: now
    }
  ];

  const makeDetail = (sandboxStatus: "running" | "stopped"): AdminBotRuntimeDetail => ({
    profile: {
      ...sampleBots[0]!,
      instructions: "负责前端缺陷排查与自动化测试编写，每日汇报进展。",
      disabledAt: null
    },
    memoryContent: "偏好先写最小复现单测再改源码。",
    runtimeSpaceId: "bot_rt_bot-working",
    dmSessionId: "sess_dm_bot-working",
    allowOwnerConnections: true,
    runtimeConfig: {
      routerSessionId: "sa-router",
      policyVersion: "v1",
      paused: false,
      maxWorkers: 3,
      routerModelId: "gpt-4o-mini",
      workerModelId: "gpt-4o",
      updatedAt: now
    },
    runtime: {
      ...sampleBots[0]!.runtime!,
      sandboxStatus
    },
    tickets: sampleTickets,
    deliverables: sampleDeliverables,
    effects: [],
    outbox: [],
    decisions: [],
    routines: [
      {
        id: "rtn-daily",
        name: "每日回归巡检",
        prompt: "运行核心回归套件",
        scheduleCron: "0 9 * * *",
        scheduleTimezone: "Asia/Shanghai",
        webhookEnabled: false,
        enabled: true,
        lastRunAt: now,
        nextRunAt: now,
        lastStatus: "ok"
      }
    ],
    llmLogs: [],
    sandboxDiagnostics: {
      reachable: sandboxStatus === "running",
      sandboxStatus,
      checkedAt: now,
      routers: [],
      workers: [],
      backgroundJobs: [],
      recentEvents: []
    }
  });

  it("renders anthropomorphic employee desk cards by default, switches to table view, and opens work activity & deliverables library with sandboxed preview", async () => {
    const previewFileSpy = vi.fn(async () => ({
      path: "/work/fix-login/latency-metrics.csv",
      name: "latency-metrics.csv",
      kind: "text" as const,
      mimeType: "text/csv",
      sizeBytes: 2048,
      textContent: "p50,p95\n12ms,28ms"
    }));
    const disableBotSpy = vi.fn(async () => ({
      ...sampleBots[0]!,
      status: "disabled" as const,
      instructions: "",
      disabledAt: now
    }));

    const client = makeMockAdminClient({
      listBots: vi.fn(async () => ({
        items: sampleBots,
        total: sampleBots.length
      })) as AdminControlCenterClient["listBots"],
      getBotRuntimeDetail: vi.fn(async () => makeDetail("running")),
      previewBotDeliverableFile: previewFileSpy,
      disableBot: disableBotSpy
    });

    render(
      <AdminToastProvider>
        <BotsView client={client} canWrite={true} />
      </AdminToastProvider>
    );

    // 1. 默认渲染拟人化办公室工位网格，4 种状态与实时气泡均准确呈现
    await screen.findByTestId("admin-bots-office-grid");
    expect(screen.getByTestId("bot-employee-desk-bot-working").getAttribute("data-mood")).toBe("working");
    expect(screen.getByTestId("bot-desk-bubble-bot-working").textContent).toContain("正在处理：修复登录态刷新竞态");
    expect(screen.getByTestId("bot-employee-desk-bot-attention").getAttribute("data-mood")).toBe("attention");
    expect(screen.getByTestId("bot-desk-bubble-bot-attention").textContent).toContain("等你回复：确认 Q4 路线图优先级");
    expect(screen.getByTestId("bot-employee-desk-bot-idle").getAttribute("data-mood")).toBe("idle");
    expect(screen.getByTestId("bot-employee-desk-bot-offline").getAttribute("data-mood")).toBe("offline");

    // 卡片内展示业绩微指标与职责摘要
    const workingCard = screen.getByTestId("admin-bot-row-bot-working");
    expect(workingCard.textContent).toContain("负责前端缺陷排查与自动化测试编写");
    expect(workingCard.textContent).toContain("完成5");
    expect(workingCard.textContent).toContain("产物3");

    // 右上角「更多操作」菜单可触发两步确认停用（并可 Esc 取消）
    fireEvent.click(within(workingCard).getByTestId("admin-bot-more-bot-working"));
    fireEvent.click(screen.getByRole("menuitem", { name: "停用 Bot 研发小李" }));
    expect(screen.getByTestId("bot-disable-confirm-bot-working")).toBeTruthy();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByTestId("bot-disable-confirm-bot-working")).toBeNull();

    // 支持一键切换到紧凑列表视图并切回工位视图
    fireEvent.click(screen.getByTestId("bots-layout-table"));
    expect(screen.getByTestId("admin-bots-table-view")).toBeTruthy();
    fireEvent.click(screen.getByTestId("bots-layout-office"));
    expect(screen.getByTestId("admin-bots-office-grid")).toBeTruthy();

    // 2. 点击工位卡片进入员工详情页
    fireEvent.click(within(screen.getByTestId("admin-bot-row-bot-working")).getByRole("button", { name: "查看员工 研发小李 详情" }));
    const detailView = await screen.findByTestId("admin-bot-detail-view");
    expect(within(detailView).getByTestId("bot-detail-hero")).toBeTruthy();
    expect(within(detailView).queryByTestId("bot-achievements-banner")).toBeNull();

    // 默认首屏显示工作成果摘要与关联产物标签，并支持按「已完成事项」筛选
    expect(within(detailView).getByText(/已定位并发刷新导致令牌失效问题/)).toBeTruthy();
    expect(within(detailView).getByText("例行任务 · 每日回归巡检")).toBeTruthy();
    fireEvent.click(within(detailView).getByTestId("bot-activity-filter-completed"));
    expect(within(detailView).queryByTestId("bot-detail-ticket-row-tkt-active-1")).toBeNull();
    expect(within(detailView).getByTestId("bot-detail-ticket-row-tkt-done-1")).toBeTruthy();

    // 3. 切到「产物库」Tab：默认隐藏过程文件，开启开关后展示
    fireEvent.click(within(detailView).getByTestId("bot-detail-tab-deliverables"));
    const deliverablesTab = await screen.findByTestId("admin-bot-deliverables-tab");
    expect(within(deliverablesTab).getByTestId("bot-deliverable-card-artifact:art-report")).toBeTruthy();
    expect(within(deliverablesTab).getByTestId("bot-deliverable-card-artifact:art-html")).toBeTruthy();
    expect(within(deliverablesTab).getByTestId("bot-deliverable-card-file:file-csv")).toBeTruthy();
    expect(within(deliverablesTab).queryByTestId("bot-deliverable-card-file:file-draft")).toBeNull();

    fireEvent.click(within(deliverablesTab).getByRole("switch", { name: "包含过程文件" }));
    expect(within(deliverablesTab).getByTestId("bot-deliverable-card-file:file-draft")).toBeTruthy();

    // 预览 HTML 结构化产物：默认使用空 sandbox 属性的 iframe 防 XSS，并支持切到源码模式
    fireEvent.click(
      within(deliverablesTab).getByRole("button", { name: "预览产物 性能压测可视化看板" })
    );
    const previewModal = await screen.findByTestId("bot-deliverable-preview-modal");
    const iframe = within(previewModal).getByTitle("安全预览 性能压测可视化看板") as HTMLIFrameElement;
    expect(iframe.getAttribute("sandbox")).toBe("");
    fireEvent.click(within(previewModal).getByRole("button", { name: "源码" }));
    expect(within(previewModal).getByTestId("bot-deliverable-preview-text").textContent).toContain("压测通过");
    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => expect(screen.queryByTestId("bot-deliverable-preview-modal")).toBeNull());

    // 预览在线沙箱 CSV 文件：调用代理接口并展示文本内容
    fireEvent.click(
      within(deliverablesTab).getByRole("button", { name: "预览产物 latency-metrics.csv" })
    );
    await waitFor(() =>
      expect(previewFileSpy).toHaveBeenCalledWith("bot-working", "/work/fix-login/latency-metrics.csv")
    );
    const csvModal = await screen.findByTestId("bot-deliverable-preview-modal");
    expect(within(csvModal).getByTestId("bot-deliverable-preview-text").textContent).toContain("12ms,28ms");
  });

  it("allows auditor read-only preview of archived artifacts while keeping dormant sandbox files non-waking and hiding all write controls", async () => {
    const previewFileSpy = vi.fn();
    const client = makeMockAdminClient({
      listBots: vi.fn(async () => ({
        items: [sampleBots[0]!],
        total: 1
      })) as AdminControlCenterClient["listBots"],
      getBotRuntimeDetail: vi.fn(async () => makeDetail("stopped")),
      previewBotDeliverableFile: previewFileSpy
    });

    render(
      <AdminToastProvider>
        <BotsView client={client} canWrite={false} />
      </AdminToastProvider>
    );

    const card = await screen.findByTestId("admin-bot-row-bot-working");
    expect(within(card).queryByTestId("admin-bot-more-bot-working")).toBeNull();
    fireEvent.click(within(card).getByRole("button", { name: "详情" }));

    const detailView = await screen.findByTestId("admin-bot-detail-view");
    expect(within(detailView).queryByRole("button", { name: /停止任务|重试任务/ })).toBeNull();

    // 切到产物库：休眠沙箱时结构化产物依然可读，磁盘文件按钮禁用且不会发起唤醒请求，且不再展示讲解横幅 (#573)
    fireEvent.click(within(detailView).getByTestId("bot-detail-tab-deliverables"));
    const deliverablesTab = await screen.findByTestId("admin-bot-deliverables-tab");
    expect(within(deliverablesTab).queryByText(/不主动唤醒休眠沙箱/)).toBeNull();
    expect(within(deliverablesTab).getByText("沙箱未运行，暂不可读")).toBeTruthy();

    const csvPreviewBtn = within(deliverablesTab).getByRole("button", {
      name: "预览产物 latency-metrics.csv"
    }) as HTMLButtonElement;
    expect(csvPreviewBtn.disabled).toBe(true);
    expect(previewFileSpy).not.toHaveBeenCalled();

    // 结构化 Markdown 产物即使在沙箱休眠时也可由审计员预览
    fireEvent.click(
      within(deliverablesTab).getByRole("button", { name: "预览产物 登录竞态排查报告" })
    );
    const modal = await screen.findByTestId("bot-deliverable-preview-modal");
    expect(within(modal).getByTestId("bot-deliverable-preview-text").textContent).toContain(
      "已通过互斥锁解决并发 refreshToken 竞态"
    );
  });

  it("classifies .xlsx deliverables under docs and renders interactive spreadsheet preview in modal", async () => {
    const previewFileSpy = vi.fn(async () => ({
      path: "/work/q4-report/budget.xlsx",
      name: "budget.xlsx",
      kind: "spreadsheet" as const,
      mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      sizeBytes: 8192,
      truncated: false,
      spreadsheet: {
        totalSheets: 2,
        sheets: [
          {
            name: "预算汇总",
            rows: [
              ["部门", "金额"],
              ["研发", "500000"]
            ],
            totalRows: 2,
            totalCols: 2
          },
          {
            name: "说明",
            rows: [["备注"], ["Q4 终版"]],
            totalRows: 2,
            totalCols: 1
          }
        ]
      }
    }));

    const detail = makeDetail("running");
    detail.deliverables = [
      ...(detail.deliverables ?? []),
      {
        id: "file:file-xlsx",
        kind: "file",
        title: "budget.xlsx",
        deliveryRole: "final",
        filePath: "/work/q4-report/budget.xlsx",
        mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        sizeBytes: 8192,
        createdAt: now
      }
    ];

    const client = makeMockAdminClient({
      listBots: vi.fn(async () => ({
        items: [sampleBots[0]!],
        total: 1
      })) as AdminControlCenterClient["listBots"],
      getBotRuntimeDetail: vi.fn(async () => detail),
      previewBotDeliverableFile: previewFileSpy
    });

    render(
      <AdminToastProvider>
        <BotsView client={client} canWrite={true} />
      </AdminToastProvider>
    );

    const card = await screen.findByTestId("admin-bot-row-bot-working");
    fireEvent.click(within(card).getByRole("button", { name: "查看员工 研发小李 详情" }));
    const detailView = await screen.findByTestId("admin-bot-detail-view");
    fireEvent.click(within(detailView).getByTestId("bot-detail-tab-deliverables"));

    const deliverablesTab = await screen.findByTestId("admin-bot-deliverables-tab");
    // 筛选「文档与报告」分类可包含 .xlsx 产物，且显示「表格文件」类型标签
    fireEvent.click(within(deliverablesTab).getByTestId("bot-deliverables-filter-docs"));
    const xlsxCard = within(deliverablesTab).getByTestId("bot-deliverable-card-file:file-xlsx");
    expect(xlsxCard.textContent).toContain("表格文件");

    fireEvent.click(within(xlsxCard).getByRole("button", { name: "预览产物 budget.xlsx" }));
    await waitFor(() =>
      expect(previewFileSpy).toHaveBeenCalledWith("bot-working", "/work/q4-report/budget.xlsx")
    );

    const modal = await screen.findByTestId("bot-deliverable-preview-modal");
    expect(within(modal).getByTestId("spreadsheet-preview")).toBeTruthy();
    expect(within(modal).getByText("500000")).toBeTruthy();
    fireEvent.click(within(modal).getByTestId("spreadsheet-sheet-tab-1"));
    expect(within(modal).getByText("Q4 终版")).toBeTruthy();
  });
});
