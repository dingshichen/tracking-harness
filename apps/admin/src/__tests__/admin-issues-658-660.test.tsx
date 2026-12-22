// @vitest-environment happy-dom
/**
 * 中控台 Bot 详情/产物库/高危确认与配额用量看板回归测试（Issue #658 #660）。
 * @author ding.shichen
 */
import React from "react";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type {
  AdminBotDeliverableItem,
  AdminBotEffectItem,
  AdminBotRuntimeDetail,
  AdminBotSummary,
  AdminBotTicketItem,
  QuotaRule,
  UsageDashboardStats,
  UsageLogRecord,
  WorkspaceFilePreviewResult
} from "@tracking-harness/protocol";
import type { AdminControlCenterClient } from "../api/admin-client.js";
import { AdminToastProvider } from "../components/AdminToast.js";
import { BotActivityTimelinePanel } from "../components/BotActivityTimelinePanel.js";
import { BotDeliverablesPanel } from "../components/BotDeliverablesPanel.js";
import { BotDetailView } from "../components/BotDetailView.js";
import { BotsView } from "../components/BotsView.js";
import { QuotasUsageView } from "../components/QuotasUsageView.js";
import {
  makeMockAdminClient,
  now,
  registerAdminCleanup
} from "./helpers/admin-test-helpers.js";

registerAdminCleanup();

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeBotSummary(overrides: Partial<AdminBotSummary> = {}): AdminBotSummary {
  return {
    id: "bot-658",
    orgId: "org-1",
    name: "值班助手",
    avatar: { kind: "preset", presetId: "bot", color: "ocean" },
    ownerUserId: "u-1",
    ownerDisplayName: "Alice",
    ownerEmail: "alice@acme.dev",
    ownerBotCount: 1,
    status: "active",
    healthIssue: null,
    createdAt: now,
    updatedAt: now,
    runtime: {
      sandboxStatus: "running",
      isWorking: false,
      routerRunning: true,
      activeTicketCount: 0,
      workingTicketCount: 0,
      queuedTicketCount: 0,
      attentionTicketCount: 0,
      errorTicketCount: 0,
      completedTicketCount: 0,
      deliverableCount: 0,
      failedEffectCount: 0,
      pendingEffectCount: 0,
      droppedOutboxCount: 0,
      activeRoutineCount: 0,
      lastError: null,
      lastErrorAt: null,
      lastActivityAt: now
    },
    ...overrides
  };
}

function makeTicket(overrides: Partial<AdminBotTicketItem> = {}): AdminBotTicketItem {
  return {
    ticketId: "tkt-1",
    botId: "bot-658",
    botName: "值班助手",
    botOwnerDisplayName: "Alice",
    botOwnerEmail: "alice@acme.dev",
    botStatus: "active",
    title: "确认发布窗口",
    shortName: "confirm-release",
    state: "person/answer",
    strength: "explicit",
    canRetry: false,
    preview: "等待确认是否继续发布",
    attention: { id: "attn-1", question: "是否立即执行灰度发布？" },
    assignmentCount: 1,
    undeliveredCount: 0,
    deliveryError: null,
    lastAssignmentReport: null,
    createdAt: now,
    updatedAt: now,
    ...overrides
  };
}

function makeDetail(overrides: Partial<AdminBotRuntimeDetail> = {}): AdminBotRuntimeDetail {
  const baseBot = makeBotSummary();
  return {
    profile: {
      ...baseBot,
      instructions: "协助发布与日常巡检",
      disabledAt: null
    },
    memoryContent: "",
    runtimeSpaceId: "bot_rt_658",
    dmSessionId: "sess_dm_658",
    allowOwnerConnections: true,
    runtimeConfig: {
      routerSessionId: "sa-router",
      policyVersion: "v1",
      paused: false,
      maxWorkers: 3,
      routerModelId: null,
      workerModelId: null,
      updatedAt: now
    },
    runtime: { ...baseBot.runtime! },
    tickets: [],
    deliverables: [],
    effects: [],
    outbox: [],
    decisions: [],
    routines: [],
    llmLogs: [],
    sandboxDiagnostics: {
      reachable: true,
      sandboxStatus: "running",
      checkedAt: now,
      routers: [],
      workers: [],
      backgroundJobs: [],
      recentEvents: []
    },
    ...overrides
  };
}

function makeUsageLog(overrides: Partial<UsageLogRecord> = {}): UsageLogRecord {
  return {
    id: "ul-1",
    requestId: "req-1",
    orgId: "org-1",
    userId: "u-alice",
    userEmail: "alice@acme.dev",
    workspaceId: "ws-1",
    providerId: "prov-1",
    modelId: "m-1",
    providerType: "openai",
    modelKey: "gpt-4o",
    billingSource: "org",
    callSource: "interactive",
    inputTokens: 12_500,
    outputTokens: 3_400,
    cachedInputTokens: 0,
    reasoningTokens: 0,
    totalTokens: 15_900,
    costUsd: 0.085,
    latencyMs: 842,
    httpStatus: 200,
    status: "ok",
    errorCode: null,
    createdAt: now,
    ...overrides
  };
}

describe("Issue #658: Bot activity/deliverables empty states, preview modal guards, high-risk confirms & tickets pagination fallback", () => {
  it("renders clear empty states with reset filter buttons, dynamic all-record count, and fixes attention KPI jump", async () => {
    const attentionTicket = makeTicket({
      ticketId: "tkt-attn-1",
      title: "确认生产回滚方案",
      state: "person/answer"
    });
    const detail = makeDetail({
      runtime: {
        ...makeBotSummary().runtime!,
        workingTicketCount: 0,
        queuedTicketCount: 0,
        attentionTicketCount: 1,
        activeTicketCount: 1
      },
      tickets: [attentionTicket],
      routines: [
        {
          id: "rtn-1",
          name: "晨间巡检",
          prompt: "检查集群",
          scheduleCron: "0 9 * * *",
          scheduleTimezone: "Asia/Shanghai",
          webhookEnabled: false,
          enabled: true,
          lastRunAt: now,
          nextRunAt: now,
          lastStatus: "ok"
        }
      ],
      outbox: [
        {
          id: "obx-standalone-1",
          botId: "bot-658",
          ticketId: null,
          kind: "reply",
          text: "今日集群巡检完成，所有服务正常",
          question: null,
          status: "sent",
          attempts: 1,
          sentAt: now,
          droppedReason: null,
          createdAt: now
        }
      ]
    });

    const client = makeMockAdminClient({
      getBotRuntimeDetail: vi.fn(async () => detail)
    });

    render(
      <AdminToastProvider>
        <BotDetailView
          client={client}
          botId="bot-658"
          canWrite={true}
          onBack={() => {}}
          onBotMutated={() => {}}
          onBotDeleted={() => {}}
        />
      </AdminToastProvider>
    );

    await screen.findByTestId("admin-bot-activity-tab");

    // 开启「含例行与汇报」时，「全部工作记录」计数动态包含 1 工单 + 1 例行 + 1 独立汇报 = 3
    const allFilterBtn = screen.getByTestId("bot-activity-filter-all");
    expect(allFilterBtn.textContent).toContain("3");
    fireEvent.click(screen.getByRole("switch", { name: "包含例行任务与汇报动态" }));
    expect(allFilterBtn.textContent).toContain("1");

    // 切到「已完成事项」无命中时展示清晰中文空态与「重置筛选」按钮，点击后恢复
    fireEvent.click(screen.getByTestId("bot-activity-filter-completed"));
    const emptyBox = screen.getByTestId("bot-activity-empty");
    expect(emptyBox.textContent).toContain("当前筛选下暂无工作记录");
    fireEvent.click(within(emptyBox).getByTestId("bot-activity-reset-filter"));
    expect(screen.getByTestId("bot-detail-ticket-row-tkt-attn-1")).toBeTruthy();

    // 切到「档案与配置」再点击顶部指标卡「进行中任务 / 待你确认 1」（此时 activeTaskCount=0）应正确筛选出 person/answer 任务而非白屏
    fireEvent.click(screen.getByTestId("bot-detail-tab-profile"));
    fireEvent.click(screen.getByTestId("bot-detail-attention-metric"));
    await screen.findByTestId("admin-bot-activity-tab");
    expect(screen.getByTestId("bot-activity-filter-attention_error").getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByTestId("bot-detail-ticket-row-tkt-attn-1")).toBeTruthy();

    // 切走后再点「进行中任务」主卡（0 进行中 + 1 待确认），同样不落白屏，映射到 attention_error
    fireEvent.click(screen.getByTestId("bot-detail-tab-profile"));
    fireEvent.click(screen.getByTestId("bot-detail-active-metric"));
    await screen.findByTestId("admin-bot-activity-tab");
    expect(screen.getByTestId("bot-detail-ticket-row-tkt-attn-1")).toBeTruthy();
  });

  it("eliminates deliverable preview ghost reopen across tabs, guards async preview races, fixes clipboard fallback/error, and adapts SVG preview for dark theme", async () => {
    const svgDeliverable: AdminBotDeliverableItem = {
      id: "artifact:svg-1",
      kind: "artifact",
      title: "架构拓扑图.svg",
      deliveryRole: "final",
      ticketId: "tkt-done-1",
      ticketTitle: "绘制架构图",
      artifactKind: "svg",
      content: '<svg viewBox="0 0 100 100"><circle cx="50" cy="50" r="40" /></svg>',
      createdAt: now
    };
    const fileA: AdminBotDeliverableItem = {
      id: "file:slow-a",
      kind: "file",
      title: "slow-a.log",
      deliveryRole: "final",
      filePath: "/work/slow-a.log",
      createdAt: now
    };
    const fileB: AdminBotDeliverableItem = {
      id: "file:fast-b",
      kind: "file",
      title: "fast-b.log",
      deliveryRole: "final",
      filePath: "/work/fast-b.log",
      createdAt: now
    };

    const previewA = deferred<WorkspaceFilePreviewResult>();
    const previewB = deferred<WorkspaceFilePreviewResult>();
    const previewSpy = vi.fn((_botId: string, filePath: string) => {
      if (filePath.endsWith("slow-a.log")) return previewA.promise;
      return previewB.promise;
    });

    const detail = makeDetail({
      tickets: [
        makeTicket({
          ticketId: "tkt-done-1",
          title: "绘制架构图",
          state: "completed",
          attention: undefined,
          ended: { outcome: "completed", at: now, by: "executor" }
        })
      ],
      deliverables: [svgDeliverable, fileA, fileB]
    });

    document.documentElement.classList.add("dark");
    const originalClipboard = navigator.clipboard;
    const originalExecCommand = document.execCommand;
    try {
      render(
        <AdminToastProvider>
          <BotDetailView
            client={makeMockAdminClient({
              getBotRuntimeDetail: vi.fn(async () => detail),
              previewBotDeliverableFile: previewSpy
            })}
            botId="bot-658"
            canWrite={true}
            onBack={() => {}}
            onBotMutated={() => {}}
            onBotDeleted={() => {}}
          />
        </AdminToastProvider>
      );

      // 1. 从时间线点击关联产物跳到产物库弹出预览弹窗
      const chip = await screen.findByRole("button", { name: "架构拓扑图.svg" });
      fireEvent.click(chip);
      const svgModal = await screen.findByTestId("bot-deliverable-preview-modal");

      // SVG 预览遵循暗色主题背景，不含硬编码 background:#ffffff
      const iframe = within(svgModal).getByTitle("安全预览 架构拓扑图.svg") as HTMLIFrameElement;
      const srcDoc = iframe.getAttribute("srcdoc") ?? iframe.srcdoc ?? "";
      expect(srcDoc).not.toContain("background:#ffffff");
      expect(srcDoc).toContain("background:transparent");
      expect(srcDoc).toContain("color-scheme:dark");

      // 非 HTTPS 下无 navigator.clipboard 且 execCommand 返回 false 时应弹错误 Toast，不误弹「已复制」
      Object.defineProperty(navigator, "clipboard", { value: undefined, configurable: true });
      document.execCommand = vi.fn(() => false);
      fireEvent.click(within(svgModal).getByRole("button", { name: "复制内容" }));
      await waitFor(() => {
        expect(screen.getByTestId("admin-toast-viewport").textContent).toContain("复制失败");
      });
      expect(screen.getByTestId("admin-toast-viewport").textContent).not.toContain("已复制产物内容");

      // execCommand 降级成功时才提示已复制
      document.execCommand = vi.fn(() => true);
      fireEvent.click(within(svgModal).getByRole("button", { name: "复制内容" }));
      await waitFor(() => {
        expect(screen.getByTestId("admin-toast-viewport").textContent).toContain("已复制产物内容");
      });

      // 关闭弹窗后切回工作动态再切回产物库，绝不能幽灵复弹
      fireEvent.keyDown(window, { key: "Escape" });
      await waitFor(() => expect(screen.queryByTestId("bot-deliverable-preview-modal")).toBeNull());
      fireEvent.click(screen.getByTestId("bot-detail-tab-activity"));
      fireEvent.click(screen.getByTestId("bot-detail-tab-deliverables"));
      await screen.findByTestId("admin-bot-deliverables-tab");
      expect(screen.queryByTestId("bot-deliverable-preview-modal")).toBeNull();

      // 2. 搜索无命中空态 + 重置筛选按钮
      const searchInput = screen.getByLabelText("搜索产物名称或所属任务");
      fireEvent.change(searchInput, { target: { value: "不存在的产物关键词" } });
      const delivEmpty = screen.getByTestId("bot-deliverables-empty");
      expect(delivEmpty.textContent).toContain("没有匹配的产物");
      fireEvent.click(within(delivEmpty).getByTestId("bot-deliverables-reset-filter"));
      expect(screen.getByTestId("bot-deliverable-card-file:slow-a")).toBeTruthy();

      // 3. 沙箱文件预览关闭守卫：打开 slow-a 加载中关闭弹窗，随后 slow-a 返回不得让弹窗复活
      fireEvent.click(screen.getByRole("button", { name: "预览产物 slow-a.log" }));
      await screen.findByTestId("bot-deliverable-preview-modal");
      fireEvent.keyDown(window, { key: "Escape" });
      await waitFor(() => expect(screen.queryByTestId("bot-deliverable-preview-modal")).toBeNull());

      previewA.resolve({
        path: "/work/slow-a.log",
        name: "slow-a.log",
        kind: "text",
        mimeType: "text/plain",
        sizeBytes: 15,
        textContent: "stale-a-content"
      });
      await new Promise((r) => setTimeout(r, 20));
      expect(screen.queryByTestId("bot-deliverable-preview-modal")).toBeNull();

      // 4. 异步竞态：连续点击 slow-a2 与 fast-b，fast-b 先返回后，迟到的 slow-a2 不得覆盖 fast-b
      const previewA2 = deferred<WorkspaceFilePreviewResult>();
      previewSpy.mockImplementation((_botId: string, filePath: string) => {
        if (filePath.endsWith("slow-a.log")) return previewA2.promise;
        return previewB.promise;
      });
      fireEvent.click(screen.getByRole("button", { name: "预览产物 slow-a.log" }));
      fireEvent.click(screen.getByRole("button", { name: "预览产物 fast-b.log" }));
      previewB.resolve({
        path: "/work/fast-b.log",
        name: "fast-b.log",
        kind: "text",
        mimeType: "text/plain",
        sizeBytes: 15,
        textContent: "fresh-b-content"
      });
      expect(
        (await screen.findByTestId("bot-deliverable-preview-text")).textContent
      ).toContain("fresh-b-content");

      previewA2.resolve({
        path: "/work/slow-a.log",
        name: "slow-a.log",
        kind: "text",
        mimeType: "text/plain",
        sizeBytes: 15,
        textContent: "late-a2-content"
      });
      await new Promise((r) => setTimeout(r, 20));
      expect(screen.getByTestId("bot-deliverable-preview-text").textContent).toContain("fresh-b-content");
      expect(screen.getByTestId("bot-deliverable-preview-text").textContent).not.toContain("late-a2-content");
    } finally {
      document.documentElement.classList.remove("dark");
      Object.defineProperty(navigator, "clipboard", { value: originalClipboard, configurable: true });
      document.execCommand = originalExecCommand;
    }
  });

  it("requires two-step confirmation for all 5 high-risk actions, styles effect discard button with clear outline, and falls back page when last ticket page becomes empty", async () => {
    const runningTicket = makeTicket({
      ticketId: "tkt-run-658",
      title: "长耗时数据导入",
      state: "working",
      attention: undefined
    });
    const eff: AdminBotEffectItem = {
      botId: "bot-658",
      kind: "delivery",
      key: "eff-drop-1",
      payload: {},
      seq: 1,
      generation: 1,
      attempts: 5,
      maxAttempts: 5,
      exhausted: true,
      lastError: "timeout",
      dueAt: now,
      leaseOwner: null,
      leaseExpiresAt: null
    };

    const stopTicketSpy = vi.fn(async () => ({ ...runningTicket, state: "stopped" as const }));
    const discardEffectSpy = vi.fn(async () => ({ discarded: true }));
    const restartSandboxSpy = vi.fn(async () => ({ restarted: true, sandboxStatus: "running" }));
    const stopSandboxSpy = vi.fn(async () => ({ stopped: true }));
    const stopRouterSpy = vi.fn(async () => ({ stopped: true }));

    // 1. 验证 BotDetailView 内 5 处高危操作：单击均只弹确认框，取消不执行，确认才调用 API
    const detailView = render(
      <AdminToastProvider>
        <BotDetailView
          client={makeMockAdminClient({
            getBotRuntimeDetail: vi.fn(async () =>
              makeDetail({
                tickets: [runningTicket],
                effects: [eff]
              })
            ),
            stopBotTicket: stopTicketSpy,
            discardBotEffect: discardEffectSpy,
            restartBotSandbox: restartSandboxSpy,
            stopBotSandbox: stopSandboxSpy,
            stopBotRouter: stopRouterSpy
          })}
          botId="bot-658"
          canWrite={true}
          onBack={() => {}}
          onBotMutated={() => {}}
          onBotDeleted={() => {}}
        />
      </AdminToastProvider>
    );

    // 强停工单：取消不调用，确认才调用
    const row = await screen.findByTestId("bot-detail-ticket-row-tkt-run-658");
    fireEvent.click(within(row).getByRole("button", { name: "停止任务 长耗时数据导入" }));
    const cancelModal = await screen.findByTestId("bot-action-confirm-modal");
    fireEvent.click(within(cancelModal).getByRole("button", { name: "取消" }));
    expect(stopTicketSpy).not.toHaveBeenCalled();

    fireEvent.click(within(row).getByRole("button", { name: "停止任务 长耗时数据导入" }));
    fireEvent.click(within(await screen.findByTestId("bot-action-confirm-modal")).getByTestId("bot-action-confirm-submit"));
    await waitFor(() => expect(stopTicketSpy).toHaveBeenCalledTimes(1));

    // 重启沙箱、中止 Router、停止沙箱均需弹窗确认
    fireEvent.click(screen.getByTestId("bot-detail-tab-profile"));
    fireEvent.click(screen.getByRole("button", { name: "重启沙箱 值班助手" }));
    expect(restartSandboxSpy).not.toHaveBeenCalled();
    fireEvent.click(within(await screen.findByTestId("bot-action-confirm-modal")).getByTestId("bot-action-confirm-submit"));
    await waitFor(() => expect(restartSandboxSpy).toHaveBeenCalledTimes(1));

    fireEvent.click(screen.getByTestId("bot-detail-more-actions"));
    fireEvent.click(screen.getByRole("menuitem", { name: "中止 Router 值班助手" }));
    expect(stopRouterSpy).not.toHaveBeenCalled();
    fireEvent.click(within(await screen.findByTestId("bot-action-confirm-modal")).getByTestId("bot-action-confirm-submit"));
    await waitFor(() => expect(stopRouterSpy).toHaveBeenCalledTimes(1));

    fireEvent.click(screen.getByTestId("bot-detail-more-actions"));
    fireEvent.click(screen.getByRole("menuitem", { name: "停止沙箱 值班助手" }));
    expect(stopSandboxSpy).not.toHaveBeenCalled();
    fireEvent.click(within(await screen.findByTestId("bot-action-confirm-modal")).getByTestId("bot-action-confirm-submit"));
    await waitFor(() => expect(stopSandboxSpy).toHaveBeenCalledTimes(1));

    // 丢弃队列项需弹窗确认，且按钮带清晰边框轮廓
    fireEvent.click(screen.getByTestId("bot-detail-tab-ops"));
    const effRow = await screen.findByTestId("bot-effect-row-delivery-eff-drop-1");
    const discardBtn = within(effRow).getByRole("button", { name: "丢弃队列项 eff-drop-1" });
    expect(discardBtn.className).toContain("border");
    fireEvent.click(discardBtn);
    expect(discardEffectSpy).not.toHaveBeenCalled();
    fireEvent.click(within(await screen.findByTestId("bot-action-confirm-modal")).getByTestId("bot-action-confirm-submit"));
    await waitFor(() => expect(discardEffectSpy).toHaveBeenCalledTimes(1));
    detailView.unmount();

    // 2. 验证 BotsView 跨 Bot 任务表强停两步确认 + 末页停空自动回退到第 1 页（防止出现 2 / 1）
    const page1Tickets = Array.from({ length: 20 }, (_, i) =>
      makeTicket({ ticketId: `tkt-p1-${i + 1}`, title: `第一页任务-${i + 1}`, state: "working", attention: undefined })
    );
    const page2Ticket = makeTicket({
      ticketId: "tkt-p2-last",
      title: "第二页唯一任务",
      state: "working",
      attention: undefined
    });
    let stoppedLastOnPage2 = false;
    const listTicketsSpy = vi.fn(async (params?: { offset?: number }) => {
      const offset = params?.offset ?? 0;
      if (offset === 0) {
        return { items: page1Tickets, total: stoppedLastOnPage2 ? 20 : 21 };
      }
      if (stoppedLastOnPage2) {
        return { items: [], total: 20 };
      }
      return { items: [page2Ticket], total: 21 };
    });
    const stopTicketGlobalSpy = vi.fn(async () => {
      stoppedLastOnPage2 = true;
      return { ...page2Ticket, state: "stopped" as const };
    });

    render(
      <AdminToastProvider>
        <BotsView
          client={makeMockAdminClient({
            listBotTickets: listTicketsSpy as AdminControlCenterClient["listBotTickets"],
            stopBotTicket: stopTicketGlobalSpy
          })}
          canWrite={true}
          initialViewMode="tickets"
        />
      </AdminToastProvider>
    );

    await screen.findByTestId("admin-ticket-row-tkt-p1-1");
    const pagination = screen.getByTestId("bot-tickets-pagination");
    expect(pagination.textContent).toContain("1 / 2");
    fireEvent.click(within(pagination).getByRole("button", { name: "下一页" }));

    const p2Row = await screen.findByTestId("admin-ticket-row-tkt-p2-last");
    fireEvent.click(within(p2Row).getByRole("button", { name: "停止任务 第二页唯一任务" }));
    expect(stopTicketGlobalSpy).not.toHaveBeenCalled();
    fireEvent.click(within(await screen.findByTestId("bot-action-confirm-modal")).getByTestId("bot-action-confirm-submit"));

    // 停空第 2 页后自动回退到第 1 页并重新展示第 1 页数据，不会出现 2 / 1
    await screen.findByTestId("admin-ticket-row-tkt-p1-1");
    expect(screen.queryByText("2 / 1")).toBeNull();
  });

  it("renders BotActivityTimelinePanel standalone empty text", () => {
    render(
      <BotActivityTimelinePanel
        botStatus="active"
        tickets={[]}
        deliverables={[]}
        routines={[]}
        outbox={[]}
        canWrite={false}
        isBusy={() => false}
        filter="all"
        onFilterChange={() => {}}
        onInspectTicket={() => {}}
        onStopTicket={() => {}}
        onRetryTicket={() => {}}
        onOpenDeliverable={() => {}}
      />
    );
    expect(screen.getByTestId("bot-activity-empty").textContent).toBe("暂无工作记录");
  });

  it("renders BotDeliverablesPanel standalone empty text when no deliverables exist", () => {
    render(
      <AdminToastProvider>
        <BotDeliverablesPanel
          client={makeMockAdminClient()}
          botId="bot-658"
          deliverables={[]}
          sandboxStatus="running"
        />
      </AdminToastProvider>
    );
    expect(screen.getByTestId("bot-deliverables-empty").textContent).toBe("暂无产物");
  });
});

describe("Issue #660: QuotasUsageView range race guard, byUser/byModel rankings drill-down, logs loading/formatting & Input primitives", () => {
  it("guards all state updates in load() against out-of-order range-switch responses and shows loading state instead of flashing empty", async () => {
    const slow7dDash = deferred<UsageDashboardStats>();
    const fastTodayDash = deferred<UsageDashboardStats>();
    const slow7dLogs = deferred<{ items: UsageLogRecord[]; total: number }>();
    const fastTodayLogs = deferred<{ items: UsageLogRecord[]; total: number }>();
    const slow7dQuotas = deferred<QuotaRule[]>();
    const fastTodayQuotas = deferred<QuotaRule[]>();

    let loadIdx = 0;
    const client = makeMockAdminClient({
      listQuotas: vi.fn(() => {
        loadIdx += 1;
        return loadIdx === 1 ? slow7dQuotas.promise : fastTodayQuotas.promise;
      }),
      getUsageDashboard: vi.fn((params?: { range?: string }) =>
        params?.range === "today" ? fastTodayDash.promise : slow7dDash.promise
      ),
      listUsageLogs: vi.fn((params?: { range?: string }) =>
        params?.range === "today" ? fastTodayLogs.promise : slow7dLogs.promise
      )
    });

    render(
      <AdminToastProvider>
        <QuotasUsageView client={client} canWrite={true} orgId="org-1" orgName="Acme" />
      </AdminToastProvider>
    );

    // 首次加载期间显示加载态，不闪现「没有匹配的结果」
    expect(screen.getByTestId("usage-logs-loading-state")).toBeTruthy();
    expect(screen.queryByTestId("usage-logs-empty-state")).toBeNull();

    // 7d 请求未返回时立即切到「今日」
    fireEvent.click(screen.getByRole("button", { name: "今日" }));

    fastTodayQuotas.resolve([
      {
        id: "q-today",
        orgId: "org-1",
        targetType: "org",
        targetId: "org-1",
        period: "daily",
        maxCostUsd: 50,
        maxTotalTokens: null,
        enabled: true,
        createdAt: now,
        updatedAt: now
      }
    ]);
    fastTodayDash.resolve({
      range: "today",
      from: now,
      to: now,
      totals: {
        requests: 12,
        inputTokens: 1000,
        outputTokens: 500,
        totalTokens: 1500,
        costUsd: 0.12,
        orgCostUsd: 0.12,
        personalByokCostUsd: 0,
        orgTokens: 1500,
        personalByokTokens: 0
      },
      byUser: [],
      byModel: [],
      byWorkspace: [],
      byDay: []
    });
    fastTodayLogs.resolve({
      items: [makeUsageLog({ id: "ul-today", modelId: "m-today", modelKey: "gpt-today-fresh" })],
      total: 1
    });

    expect(await screen.findByText("gpt-today-fresh")).toBeTruthy();
    expect(screen.getByTestId("quotas-usage-requests-card").textContent).toContain("12");
    expect(screen.getByTestId("admin-quota-row-q-today")).toBeTruthy();

    // 迟到的 7d 响应返回（哪怕带不同数据），绝对不能覆盖当前的「今日」汇总卡、配额规则或流水
    slow7dQuotas.resolve([
      {
        id: "q-stale-7d",
        orgId: "org-1",
        targetType: "org",
        targetId: "org-1",
        period: "monthly",
        maxCostUsd: 999,
        maxTotalTokens: null,
        enabled: true,
        createdAt: now,
        updatedAt: now
      }
    ]);
    slow7dDash.resolve({
      range: "7d",
      from: now,
      to: now,
      totals: {
        requests: 999,
        inputTokens: 800_000,
        outputTokens: 200_000,
        totalTokens: 1_000_000,
        costUsd: 88.88,
        orgCostUsd: 88.88,
        personalByokCostUsd: 0,
        orgTokens: 1_000_000,
        personalByokTokens: 0
      },
      byUser: [],
      byModel: [],
      byWorkspace: [],
      byDay: []
    });
    slow7dLogs.resolve({
      items: [makeUsageLog({ id: "ul-stale-7d", modelKey: "gpt-stale-7d" })],
      total: 1
    });

    await new Promise((r) => setTimeout(r, 20));
    expect(screen.getByTestId("quotas-usage-requests-card").textContent).toContain("12");
    expect(screen.getByTestId("quotas-usage-requests-card").textContent).not.toContain("999");
    expect(screen.getByTestId("admin-quota-row-q-today")).toBeTruthy();
    expect(screen.queryByTestId("admin-quota-row-q-stale-7d")).toBeNull();
    expect(screen.queryByText("gpt-stale-7d")).toBeNull();
  });

  it("renders byUser/byModel Top rankings with one-click drill-down filtering, compact tokens, latency, error summary, disabled quota contrast and Input primitives", async () => {
    const listUsageLogsSpy = vi.fn(async (_params?: Record<string, unknown>) => ({
      items: [
        makeUsageLog({
          id: "ul-ok",
          reasoningEffort: "high",
          inputTokens: 12_500,
          outputTokens: 1_500_000,
          totalTokens: 1_512_500,
          latencyMs: 842,
          httpStatus: 200,
          status: "ok",
          errorCode: null
        }),
        makeUsageLog({
          id: "ul-rejected",
          userId: "u-bob",
          userEmail: "bob@acme.dev",
          modelKey: "claude-3-7-sonnet",
          reasoningEffort: null,
          inputTokens: 2_000,
          outputTokens: 0,
          totalTokens: 2_000,
          latencyMs: 45,
          httpStatus: 429,
          status: "quota_rejected",
          errorCode: "QUOTA_EXCEEDED"
        })
      ],
      total: 2
    }));

    const disabledQuota: QuotaRule = {
      id: "q-off",
      orgId: "org-1",
      targetType: "org",
      targetId: "org-1",
      period: "monthly",
      maxCostUsd: 100,
      maxTotalTokens: null,
      enabled: false,
      createdAt: now,
      updatedAt: now
    };

    const client = makeMockAdminClient({
      listQuotas: vi.fn(async () => [disabledQuota]),
      getUsageDashboard: vi.fn(async (): Promise<UsageDashboardStats> => ({
        range: "7d",
        from: now,
        to: now,
        totals: {
          requests: 20,
          inputTokens: 1_000_000,
          outputTokens: 500_000,
          totalTokens: 1_500_000,
          costUsd: 12.5,
          orgCostUsd: 12.5,
          personalByokCostUsd: 0,
          orgTokens: 1_500_000,
          personalByokTokens: 0
        },
        byUser: [
          {
            key: "u-org_admin",
            label: "org_admin@acme.dev",
            requests: 15,
            totalTokens: 1_200_000,
            costUsd: 10.2
          },
          {
            key: "u-member",
            label: "member@acme.dev",
            requests: 5,
            totalTokens: 300_000,
            costUsd: 2.3
          }
        ],
        byModel: [
          {
            key: "gpt-4o",
            label: "gpt-4o",
            displayLabel: "GPT-4o Enterprise",
            providerName: "Enterprise OpenAI",
            requests: 18,
            totalTokens: 1_400_000,
            costUsd: 11.8
          }
        ],
        byWorkspace: [],
        byDay: []
      })),
      listUsageLogs: listUsageLogsSpy
    });

    render(
      <AdminToastProvider>
        <QuotasUsageView client={client} canWrite={true} orgId="org-1" orgName="Acme" />
      </AdminToastProvider>
    );

    // 1. Top 排行卡片默认展示「按成员」，点击成员行一键下钻传 userId 筛选下方流水
    const rankingCard = await screen.findByTestId("quotas-usage-ranking-card");
    const memberRow = within(rankingCard).getByTestId("quotas-ranking-row-user-u-member");
    expect(memberRow.textContent).toContain("300.0K");
    fireEvent.click(memberRow);

    await waitFor(() => {
      expect(listUsageLogsSpy).toHaveBeenLastCalledWith(
        expect.objectContaining({ userId: "u-member" })
      );
    });
    const filterBar = screen.getByTestId("usage-logs-active-filter-bar");
    expect(filterBar.textContent).toContain("成员");

    // 点击一键清除筛选，恢复无 userId 查询
    fireEvent.click(within(filterBar).getByTestId("usage-logs-clear-drilldown-btn"));
    await waitFor(() => {
      const lastArg = listUsageLogsSpy.mock.calls.at(-1)?.[0] as Record<string, unknown> | undefined;
      expect(lastArg?.userId).toBeUndefined();
    });
    expect(screen.queryByTestId("usage-logs-active-filter-bar")).toBeNull();

    // 切换至「按模型」排行并点击模型行联动筛选 query
    fireEvent.click(within(rankingCard).getByTestId("quotas-ranking-tab-model"));
    const modelRow = within(rankingCard).getByTestId("quotas-ranking-row-model-gpt-4o");
    expect(modelRow.textContent).toContain("GPT-4o Enterprise");
    fireEvent.click(modelRow);
    await waitFor(() => {
      expect(listUsageLogsSpy).toHaveBeenLastCalledWith(
        expect.objectContaining({ query: "gpt-4o" })
      );
    });
    expect(screen.getByTestId("usage-logs-active-filter-bar").textContent).toContain("GPT-4o Enterprise");

    // 2. 流水表紧凑格式化 Token、展示推理强度中文档位与「—」兜底、耗时及失败/超限错误码摘要
    expect(screen.getByTestId("usage-logs-table").textContent).toContain("推理强度");
    const okRow = screen.getByTestId("usage-log-row-ul-ok");
    expect(okRow.textContent).toContain("高");
    expect(okRow.textContent).toContain("12.5K / 1.50M");
    expect(okRow.textContent).toContain("842 ms");

    const rejRow = screen.getByTestId("usage-log-row-ul-rejected");
    expect(rejRow.textContent).toContain("—");
    expect(rejRow.textContent).toContain("2.0K / 0");
    expect(rejRow.textContent).toContain("45 ms");
    expect(within(rejRow).getByTestId("usage-log-error-ul-rejected").textContent).toBe(
      "HTTP 429 · QUOTA_EXCEEDED"
    );

    // 3. 已停用配额规则降低行对比度并标识
    const disabledRow = screen.getByTestId("admin-quota-row-q-off");
    expect(disabledRow.getAttribute("data-enabled")).toBe("false");
    expect(disabledRow.className).toContain("opacity-65");
    expect(disabledRow.className).toContain("bg-sidebar/40");
    expect(within(disabledRow).getByText("已停用")).toBeTruthy();

    // 4. 配额编辑弹窗使用 Input 原语（含统一 border-strong / focus:border-accent 样式，#683）
    fireEvent.click(screen.getByTestId("admin-quotas-add-btn"));
    const modal = screen.getByTestId("quota-editor-modal");
    const costInput = within(modal).getByLabelText("费用上限 (USD)");
    const tokensInput = within(modal).getByLabelText("Token 上限");
    expect(costInput.className).toContain("border-strong");
    expect(costInput.className).toContain("focus:border-accent");
    expect(tokensInput.className).toContain("border-strong");
    expect(tokensInput.className).toContain("focus:border-accent");
  });
});
