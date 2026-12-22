// @vitest-environment happy-dom
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type {
  AdminBotRuntimeDetail,
  AdminBotsOverview,
  AdminBotSummary,
  AdminBotTicketDetail,
  AdminBotTicketItem,
  AdminOverviewStats
} from "@tracking-harness/protocol";
import {
  resolveDefaultAdminControlCenterUrl,
  savePersistedAdminSession,
  type AdminControlCenterClient
} from "../api/admin-client.js";
import { App } from "../App.js";
import {
  makeMockAdminClient,
  makeTokens,
  now,
  registerAdminCleanup
} from "./helpers/admin-test-helpers.js";

registerAdminCleanup();

/**
 * 中控台 Bot 运行态监控、平台总览联动、全任务视图与宽屏二级排障详情页测试（Issue #462）。
 * @author ding.shichen
 */
describe("apps/admin Bot runtime monitoring & troubleshooting (#462)", () => {
  const sampleBotsOverview: AdminBotsOverview = {
    totalBots: 2,
    activeBots: 2,
    disabledBots: 0,
    workingBots: 1,
    errorBots: 1,
    offlineBots: 0,
    runningTickets: 1,
    queuedTickets: 0,
    attentionTickets: 1,
    errorTickets: 1,
    failedEffects: 1,
    pendingEffects: 1
  };

  const workingBot: AdminBotSummary = {
    id: "bot-ops-1",
    orgId: "org-1",
    name: "发布巡检官",
    avatar: { kind: "preset", presetId: "spark", color: "ocean" },
    ownerUserId: "u-member",
    ownerDisplayName: "Carl Member",
    ownerEmail: "member@acme.dev",
    ownerBotCount: 2,
    status: "active",
    healthIssue: "error",
    runtime: {
      sandboxStatus: "running",
      isWorking: true,
      routerRunning: true,
      activeTicketCount: 2,
      workingTicketCount: 1,
      queuedTicketCount: 0,
      attentionTicketCount: 0,
      errorTicketCount: 1,
      failedEffectCount: 1,
      pendingEffectCount: 1,
      droppedOutboxCount: 1,
      activeRoutineCount: 1,
      lastError: "Sandbox HTTP 503: upstream draining",
      lastErrorAt: now,
      lastActivityAt: now
    },
    createdAt: now,
    updatedAt: now
  };

  const sampleTickets: AdminBotTicketItem[] = [
    {
      ticketId: "tkt-run-1",
      botId: "bot-ops-1",
      botName: "发布巡检官",
      botOwnerDisplayName: "Carl Member",
      botOwnerEmail: "member@acme.dev",
      botStatus: "active",
      title: "排查线上 502 告警",
      shortName: "fix-502",
      state: "working",
      strength: "explicit",
      canRetry: false,
      preview: "正在检查 nginx 上游健康状态",
      assignmentCount: 1,
      undeliveredCount: 0,
      deliveryError: null,
      lastAssignmentReport: null,
      createdAt: now,
      updatedAt: now
    },
    {
      ticketId: "tkt-err-1",
      botId: "bot-ops-1",
      botName: "发布巡检官",
      botOwnerDisplayName: "Carl Member",
      botOwnerEmail: "member@acme.dev",
      botStatus: "active",
      title: "夜间构建任务失败",
      shortName: "nightly-build",
      state: "person/failed",
      strength: "explicit",
      canRetry: true,
      preview: "构建退出码 1",
      assignmentCount: 2,
      undeliveredCount: 1,
      deliveryError: { error: "Sandbox HTTP 503: upstream draining", at: now },
      lastAssignmentReport: { state: "failed", summary: "pnpm build 失败", at: now },
      createdAt: now,
      updatedAt: now
    }
  ];

  const sampleTicketDetail: AdminBotTicketDetail = {
    ticketId: "tkt-err-1",
    botId: "bot-ops-1",
    botName: "发布巡检官",
    botOwnerDisplayName: "Carl Member",
    botOwnerEmail: "member@acme.dev",
    botStatus: "active",
    title: "夜间构建任务失败",
    shortName: "nightly-build",
    state: "person/failed",
    strength: "explicit",
    canRetry: true,
    preview: "构建退出码 1",
    scope: "执行夜间全量构建并汇报失败原因",
    requestedBy: "Carl Member",
    originTriggerId: "trg-err-1",
    originText: "帮我重跑一下今晚的全量构建",
    threads: [{ thread: "chat:sess-1:root-1", bound: true }],
    assignments: [
      {
        id: "asg-1",
        state: "ended",
        createdAt: now,
        startedAt: now,
        endedAt: now,
        endedReason: "worker_failed",
        report: { state: "failed", summary: "pnpm build 退出码 1：缺少环境变量", at: now }
      }
    ],
    deliveryError: { error: "Sandbox HTTP 503: upstream draining", at: now },
    undeliveredCount: 1,
    relatedEffects: [
      {
        botId: "bot-ops-1",
        kind: "delivery",
        key: "tkt-err-1",
        payload: { ticketId: "tkt-err-1" },
        seq: 12,
        generation: 1,
        attempts: 5,
        maxAttempts: 5,
        exhausted: true,
        lastError: "Sandbox HTTP 503: upstream draining",
        dueAt: now,
        leaseOwner: null,
        leaseExpiresAt: null
      }
    ],
    relatedOutbox: [
      {
        id: "obx-1",
        botId: "bot-ops-1",
        ticketId: "tkt-err-1",
        kind: "reply",
        text: "夜间构建失败，请检查依赖配置",
        question: null,
        status: "dropped",
        attempts: 3,
        sentAt: null,
        droppedReason: "session_deleted",
        createdAt: now
      }
    ],
    createdAt: now,
    updatedAt: now
  };

  const sampleRuntimeDetail: AdminBotRuntimeDetail = {
    profile: {
      ...workingBot,
      instructions: "负责自动巡检线上发布与构建任务。",
      disabledAt: null
    },
    memoryContent: "历史排障记忆：优先核对中控配额与沙箱健康。",
    runtimeSpaceId: "bot_rt_bot-ops-1",
    dmSessionId: "sess-dm-1",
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
    runtime: workingBot.runtime!,
    tickets: sampleTickets,
    effects: sampleTicketDetail.relatedEffects,
    outbox: sampleTicketDetail.relatedOutbox,
    decisions: [
      {
        id: "dec-1",
        botId: "bot-ops-1",
        threadKey: "chat:sess-1:root-1",
        kind: "accept",
        reason: null,
        summary: "受理夜间构建任务",
        ticketId: "tkt-err-1",
        at: now
      }
    ],
    routines: [
      {
        id: "rtn-1",
        name: "每日巡检",
        prompt: "检查服务健康",
        scheduleCron: "0 9 * * *",
        scheduleTimezone: "Asia/Shanghai",
        webhookEnabled: false,
        enabled: true,
        lastRunAt: now,
        nextRunAt: now,
        lastStatus: "failed"
      }
    ],
    llmLogs: [
      {
        id: "ul-bot-1",
        requestId: "req-bot-1",
        orgId: "org-1",
        userId: "u-member",
        workspaceId: "bot_rt_bot-ops-1",
        providerId: "prov-1",
        modelId: "m-1",
        providerType: "openai",
        modelKey: "gpt-4o",
        billingSource: "org",
        callSource: "interactive",
        inputTokens: 1200,
        outputTokens: 300,
        cachedInputTokens: 0,
        reasoningTokens: 0,
        totalTokens: 1500,
        costUsd: 0.02,
        latencyMs: 920,
        httpStatus: 429,
        status: "quota_rejected",
        errorCode: "QUOTA_EXCEEDED",
        createdAt: now
      }
    ],
    sandboxDiagnostics: {
      reachable: true,
      sandboxStatus: "running",
      mode: "sandbox",
      checkedAt: now,
      routers: [
        {
          botId: "bot-ops-1",
          sessionId: "sa-router",
          running: true,
          modelId: "gpt-4o-mini",
          queuedCount: 1
        }
      ],
      workers: [
        {
          botId: "bot-ops-1",
          ticketId: "tkt-run-1",
          assignmentId: "asg-run-1",
          sessionId: "sa-worker-tkt-run-1",
          shortName: "fix-502",
          title: "排查线上 502 告警",
          running: true,
          settling: false,
          modelId: "gpt-4o",
          runningJobs: 1
        }
      ],
      backgroundJobs: [
        {
          jobId: "bg-1",
          sessionId: "sa-worker-tkt-run-1",
          ticketId: "tkt-run-1",
          kind: "shell",
          label: "curl -I http://upstream/health",
          status: "failed",
          startedAt: now,
          endedAt: now,
          exitCode: 52,
          error: "Empty reply from server"
        }
      ],
      recentEvents: [
        {
          id: "tr-1",
          at: now,
          role: "worker",
          level: "error",
          botId: "bot-ops-1",
          sessionId: "sa-worker-tkt-err-1",
          ticketId: "tkt-err-1",
          event: "worker.turn_error",
          summary: "Worker 执行失败：HTTP 429 配额超限",
          detail: "Error: QUOTA_EXCEEDED"
        },
        {
          id: "tr-2",
          at: now,
          role: "router",
          level: "info",
          botId: "bot-ops-1",
          sessionId: "sa-router",
          event: "router.tool_call",
          summary: "Router 调用 sa_route (45ms)"
        }
      ]
    }
  };

  it("supports overview Bot summary drill-down, dual-view monitoring, 4-tab detail troubleshooting, and write controls", async () => {
    savePersistedAdminSession({
      controlCenterUrl: resolveDefaultAdminControlCenterUrl(),
      refreshToken: "rt-admin"
    });

    const stopTicketSpy = vi.fn(async () => ({ ...sampleTickets[0]!, state: "stopped" as const }));
    const retryTicketSpy = vi.fn(async () => ({ ...sampleTickets[1]!, state: "working/queued" as const }));
    const retryEffectSpy = vi.fn(async () => ({ retried: true }));
    const discardEffectSpy = vi.fn(async () => ({ discarded: true }));
    const stopSandboxSpy = vi.fn(async () => ({ stopped: true }));
    const restartSandboxSpy = vi.fn(async () => ({ restarted: true, sandboxStatus: "running" }));
    const stopRouterSpy = vi.fn(async () => ({ stopped: true }));

    const baseClient = makeMockAdminClient();
    const baseOverview = await baseClient.getOverview();
    const mockClient = makeMockAdminClient({
      refreshWithToken: vi.fn(async () => makeTokens("org_admin")),
      getOverview: vi.fn(async (): Promise<AdminOverviewStats> => ({
        ...baseOverview,
        botsSummary: sampleBotsOverview
      })),
      getBotsOverview: vi.fn(async () => sampleBotsOverview),
      listBots: vi.fn(async () => ({ items: [workingBot], total: 1 })) as AdminControlCenterClient["listBots"],
      listBotTickets: vi.fn(async () => ({
        items: sampleTickets,
        total: sampleTickets.length
      })) as AdminControlCenterClient["listBotTickets"],
      getBotRuntimeDetail: vi.fn(async () => sampleRuntimeDetail),
      getBotTicketDetail: vi.fn(async () => sampleTicketDetail),
      stopBotTicket: stopTicketSpy,
      retryBotTicket: retryTicketSpy,
      retryBotEffect: retryEffectSpy,
      discardBotEffect: discardEffectSpy,
      stopBotSandbox: stopSandboxSpy,
      restartBotSandbox: restartSandboxSpy,
      stopBotRouter: stopRouterSpy
    });

    render(<App initialClient={mockClient} />);

    // 1. 平台总览展示「Bot 运行态势」卡片并支持一键跳转
    const overviewBotsCard = await screen.findByTestId("admin-overview-bots-card");
    expect(within(overviewBotsCard).getByText("工作中 / 启用 Bot")).toBeTruthy();
    expect(within(overviewBotsCard).getByText("异常任务 1 · 失败队列 1")).toBeTruthy();
    fireEvent.click(within(overviewBotsCard).getByRole("button", { name: "管理 Bot" }));

    // 2. 进入 Bot 页面：顶部概览卡与列表展示工作中徽章 + 报错摘要
    await screen.findByTestId("admin-bots-overview-cards");
    const botRow = await screen.findByTestId("admin-bot-row-bot-ops-1");
    expect(within(botRow).getByText("工作中")).toBeTruthy();
    expect(within(botRow).getByText("异常")).toBeTruthy();
    expect(within(botRow).getByText(/Sandbox HTTP 503/)).toBeTruthy();

    // 3. 切到「全部任务 / 异常」视角并弹窗展开任务排障详情，Esc 关闭 (#566)
    fireEvent.click(screen.getByTestId("bots-view-tab-tickets"));
    const errRow = await screen.findByTestId("admin-ticket-row-tkt-err-1");
    fireEvent.click(within(errRow).getByRole("button", { name: "排查" }));
    const ticketPanel = await screen.findByTestId("admin-bot-ticket-detail-panel");
    expect(within(ticketPanel).getByTestId("ticket-detail-origin-text").textContent).toContain(
      "帮我重跑一下今晚的全量构建"
    );
    expect(within(ticketPanel).getByTestId("ticket-delivery-error-box").textContent).toContain(
      "Sandbox HTTP 503"
    );
    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => expect(screen.queryByTestId("admin-bot-ticket-detail-panel")).toBeNull());

    // 切回按 Bot 查看并进入二级详情页
    fireEvent.click(screen.getByTestId("bots-view-tab-bots"));
    fireEvent.click(
      within(await screen.findByTestId("admin-bot-row-bot-ops-1")).getByRole("button", {
        name: "详情"
      })
    );

    // 4. 默认进入 Tab 1「工作动态与完成事项」（停止运行中任务需两步确认 + 重试失败任务）
    const detailView = await screen.findByTestId("admin-bot-detail-view");
    expect(within(detailView).getByTestId("bot-detail-hero")).toBeTruthy();
    const runRow = await screen.findByTestId("bot-detail-ticket-row-tkt-run-1");
    fireEvent.click(within(runRow).getByRole("button", { name: "停止任务 排查线上 502 告警" }));
    expect(stopTicketSpy).not.toHaveBeenCalled();
    fireEvent.click(within(await screen.findByTestId("bot-action-confirm-modal")).getByTestId("bot-action-confirm-submit"));
    await waitFor(() => expect(stopTicketSpy).toHaveBeenCalledWith("bot-ops-1", "tkt-run-1"));
    const failedRow = screen.getByTestId("bot-detail-ticket-row-tkt-err-1");
    fireEvent.click(within(failedRow).getByRole("button", { name: "重试任务 夜间构建任务失败" }));
    await waitFor(() => expect(retryTicketSpy).toHaveBeenCalledWith("bot-ops-1", "tkt-err-1"));

    // 5. Tab 3：档案与配置（操作分层收纳：重启沙箱 + 更多操作菜单，均需两步确认 #566 #658）
    fireEvent.click(within(detailView).getByTestId("bot-detail-tab-profile"));
    expect(within(detailView).getByTestId("admin-bot-profile-memory").textContent).toContain(
      "优先核对中控配额"
    );
    fireEvent.click(within(detailView).getByRole("button", { name: "重启沙箱 发布巡检官" }));
    expect(restartSandboxSpy).not.toHaveBeenCalled();
    fireEvent.click(within(await screen.findByTestId("bot-action-confirm-modal")).getByTestId("bot-action-confirm-submit"));
    await waitFor(() => expect(restartSandboxSpy).toHaveBeenCalledWith("bot-ops-1"));

    fireEvent.click(within(detailView).getByTestId("bot-detail-more-actions"));
    fireEvent.click(screen.getByRole("menuitem", { name: "中止 Router 发布巡检官" }));
    expect(stopRouterSpy).not.toHaveBeenCalled();
    fireEvent.click(within(await screen.findByTestId("bot-action-confirm-modal")).getByTestId("bot-action-confirm-submit"));
    await waitFor(() => expect(stopRouterSpy).toHaveBeenCalledWith("bot-ops-1"));

    fireEvent.click(within(detailView).getByTestId("bot-detail-more-actions"));
    fireEvent.click(screen.getByRole("menuitem", { name: "停止沙箱 发布巡检官" }));
    expect(stopSandboxSpy).not.toHaveBeenCalled();
    fireEvent.click(within(await screen.findByTestId("bot-action-confirm-modal")).getByTestId("bot-action-confirm-submit"));
    await waitFor(() => expect(stopSandboxSpy).toHaveBeenCalledWith("bot-ops-1"));

    // 6. Tab 4：运行与排障（合并队列、发件箱、决策与沙箱/模型诊断）
    fireEvent.click(within(detailView).getByTestId("bot-detail-tab-ops"));
    const opsTab = await screen.findByTestId("admin-bot-ops-tab");
    const effRow = await within(opsTab).findByTestId("bot-effect-row-delivery-tkt-err-1");
    expect(within(effRow).getByText("死信")).toBeTruthy();
    fireEvent.click(within(effRow).getByRole("button", { name: "重试队列项 tkt-err-1" }));
    await waitFor(() => expect(retryEffectSpy).toHaveBeenCalledWith("bot-ops-1", "delivery", "tkt-err-1"));
    fireEvent.click(within(effRow).getByRole("button", { name: "丢弃队列项 tkt-err-1" }));
    expect(discardEffectSpy).not.toHaveBeenCalled();
    fireEvent.click(within(await screen.findByTestId("bot-action-confirm-modal")).getByTestId("bot-action-confirm-submit"));
    await waitFor(() => expect(discardEffectSpy).toHaveBeenCalledWith("bot-ops-1", "delivery", "tkt-err-1"));
    expect(within(opsTab).getByText("夜间构建失败，请检查依赖配置")).toBeTruthy();
    expect(within(opsTab).getByText("受理夜间构建任务")).toBeTruthy();
    expect(within(opsTab).getByText("curl -I http://upstream/health")).toBeTruthy();
    expect(within(opsTab).getByText(/HTTP 429 · QUOTA_EXCEEDED/)).toBeTruthy();
    expect(within(opsTab).getByText("Router 调用 sa_route (45ms)")).toBeTruthy();
    fireEvent.click(within(opsTab).getByRole("switch", { name: "仅查看警告与错误轨迹" }));
    expect(within(opsTab).queryByText("Router 调用 sa_route (45ms)")).toBeNull();
    expect(within(opsTab).getByText("Worker 执行失败：HTTP 429 配额超限")).toBeTruthy();
  });

  it("hides all write/troubleshooting controls for auditor role while preserving full read-only transparency", async () => {
    savePersistedAdminSession({
      controlCenterUrl: resolveDefaultAdminControlCenterUrl(),
      refreshToken: "rt-auditor"
    });
    const mockClient = makeMockAdminClient({
      refreshWithToken: vi.fn(async () => makeTokens("auditor")),
      getBotsOverview: vi.fn(async () => sampleBotsOverview),
      listBots: vi.fn(async () => ({ items: [workingBot], total: 1 })) as AdminControlCenterClient["listBots"],
      getBotRuntimeDetail: vi.fn(async () => sampleRuntimeDetail)
    });

    render(<App initialClient={mockClient} />);
    const nav = await screen.findByRole("navigation", { name: "中控台导航" });
    fireEvent.click(within(nav).getByRole("button", { name: "Bot" }));
    fireEvent.click(
      within(await screen.findByTestId("admin-bot-row-bot-ops-1")).getByRole("button", {
        name: "详情"
      })
    );

    const detailView = await screen.findByTestId("admin-bot-detail-view");
    fireEvent.click(within(detailView).getByTestId("bot-detail-tab-profile"));
    expect(within(detailView).getByTestId("admin-bot-profile-memory").textContent).toContain(
      "优先核对中控配额"
    );
    expect(within(detailView).queryByTestId("bot-detail-more-actions")).toBeNull();
    expect(within(detailView).queryByRole("button", { name: /停止沙箱|重启沙箱|中止 Router/ })).toBeNull();

    fireEvent.click(within(detailView).getByTestId("bot-detail-tab-ops"));
    await screen.findByTestId("bot-effect-row-delivery-tkt-err-1");
    expect(within(detailView).queryByRole("button", { name: /重试队列项|丢弃队列项/ })).toBeNull();
  });
});
