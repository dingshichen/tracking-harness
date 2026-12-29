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
  AdminBotDeliverableItem,
  AdminBotRuntimeDetail,
  AdminBotSummary,
  AdminBotsOverview
} from "@tracking-harness/protocol";
import type { AdminControlCenterClient } from "../api/admin-client.js";
import { AdminToastProvider } from "../components/AdminToast.js";
import { BotActivityTimelinePanel } from "../components/BotActivityTimelinePanel.js";
import { BotDeliverablesPanel } from "../components/BotDeliverablesPanel.js";
import { BotDetailView } from "../components/BotDetailView.js";
import { BotsView } from "../components/BotsView.js";
import { OverviewView } from "../components/OverviewView.js";
import { RuntimeView } from "../components/RuntimeView.js";
import {
  makeMockAdminClient,
  now,
  registerAdminCleanup
} from "./helpers/admin-test-helpers.js";

registerAdminCleanup();

function makeBotSummary(overrides: Partial<AdminBotSummary> = {}): AdminBotSummary {
  return {
    id: "bot-ux-1",
    orgId: "org-1",
    name: "值班小助",
    avatar: { kind: "preset", presetId: "bot", color: "ocean" },
    ownerUserId: "u-owner-1",
    ownerDisplayName: "审查管理员",
    ownerEmail: "reviewer@acme.dev",
    ownerBotCount: 3,
    status: "active",
    healthIssue: null,
    instructionsSummary: "负责巡检与归档",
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
      pendingEffectCount: 0,
      failedEffectCount: 0,
      droppedOutboxCount: 0,
      activeRoutineCount: 0,
      completedTicketCount: 0,
      deliverableCount: 0,
      currentTaskTitle: null,
      lastError: null,
      lastActivityAt: now
    },
    ...overrides
  };
}

function makeBotRuntimeDetail(
  overrides: Partial<AdminBotRuntimeDetail> = {}
): AdminBotRuntimeDetail {
  return {
    profile: {
      id: "bot-ux-1",
      orgId: "org-1",
      name: "值班小助",
      avatar: { kind: "preset", presetId: "bot", color: "ocean" },
      ownerUserId: "u-owner-1",
      ownerDisplayName: "审查管理员",
      ownerEmail: "reviewer@acme.dev",
      ownerBotCount: 3,
      status: "active",
      healthIssue: null,
      instructions: "负责巡检与归档",
      createdAt: now,
      updatedAt: now
    },
    memoryContent: "",
    runtimeSpaceId: "bot_rt_bot-ux-1",
    dmSessionId: "sess_dm_bot-ux-1",
    allowOwnerConnections: true,
    runtime: {
      sandboxStatus: "running",
      isWorking: false,
      routerRunning: true,
      activeTicketCount: 0,
      workingTicketCount: 0,
      queuedTicketCount: 0,
      attentionTicketCount: 0,
      errorTicketCount: 0,
      pendingEffectCount: 0,
      failedEffectCount: 0,
      droppedOutboxCount: 0,
      activeRoutineCount: 0,
      completedTicketCount: 0,
      deliverableCount: 0,
      currentTaskTitle: null,
      lastError: null,
      lastErrorAt: null,
      lastActivityAt: now
    },
    runtimeConfig: {
      routerSessionId: "sa-router-1",
      policyVersion: "v1",
      paused: false,
      maxWorkers: 4,
      routerModelId: null,
      workerModelId: null,
      updatedAt: now
    },
    sandboxDiagnostics: {
      reachable: true,
      sandboxStatus: "running",
      checkedAt: now,
      routers: [],
      workers: [],
      backgroundJobs: [],
      recentEvents: []
    },
    tickets: [],
    effects: [],
    decisions: [],
    routines: [],
    outbox: [],
    llmLogs: [],
    deliverables: [],
    ...overrides
  };
}

/**
 * 中控管理台 UX 精简与空态一致性回归测试（#571 ~ #576、#588、#590）。
 * @author ding.shichen
 */
describe("apps/admin UX polish & empty states (#571-#576, #588, #590)", () => {
  it("removes instructional click/reset hints and quiet normal subtitles from Bot KPI cards (#571)", async () => {
    const overview: AdminBotsOverview = {
      totalBots: 3,
      activeBots: 3,
      disabledBots: 0,
      workingBots: 1,
      errorBots: 0,
      offlineBots: 0,
      runningTickets: 1,
      queuedTickets: 2,
      attentionTickets: 2,
      errorTickets: 0,
      pendingEffects: 0,
      failedEffects: 0
    };

    const listBots = vi.fn(async () => ({ items: [makeBotSummary()], total: 1 }));
    const listBotTickets = vi.fn(async () => ({ items: [], total: 0 }));
    const client = makeMockAdminClient({
      getBotsOverview: vi.fn(async () => overview),
      listBots: listBots as AdminControlCenterClient["listBots"],
      listBotTickets: listBotTickets as AdminControlCenterClient["listBotTickets"]
    });

    const botsView = render(
      <AdminToastProvider>
        <BotsView client={client} canWrite={true} />
      </AdminToastProvider>
    );

    const kpiGrid = await screen.findByTestId("admin-bots-overview-cards");
    expect(within(kpiGrid).queryByText(/点击查看待处理任务|暂无待处理任务|运行正常|再次点击重置/)).toBeNull();
    // 有拆分数字的副行应保留
    expect(within(kpiGrid).getByText("执行中 1 · 排队中 2")).toBeTruthy();

    // 点击「进行中任务」指标卡进入选中态：保留选中高亮，不显示「当前已筛选 · 再次点击重置」
    const activeTicketsCard = within(kpiGrid).getByTestId("bots-kpi-card-active-tickets");
    fireEvent.click(activeTicketsCard);
    await waitFor(() => {
      expect(activeTicketsCard.getAttribute("data-active")).toBe("true");
    });
    expect(within(kpiGrid).queryByText(/当前已筛选|再次点击重置/)).toBeNull();
    expect(within(activeTicketsCard).getByText("执行中 1 · 排队中 2")).toBeTruthy();
    botsView.unmount();

    // 「总览」页的 Bot 运行态势指标卡同样不出现点击说明、空态复述和「运行正常」
    const navigateSpy = vi.fn();
    render(
      <AdminToastProvider>
        <OverviewView
          client={makeMockAdminClient({
            getOverview: vi.fn(
              async (): Promise<Awaited<ReturnType<AdminControlCenterClient["getOverview"]>>> => ({
                totalUsers: 5,
                activeUsers: 5,
                activeLoginSessions: 2,
                runningSessionSpaces: 1,
                retainedSessionSpaces: 1,
                errorSessionSpaces: 0,
                todayUsage: {
                  requests: 1,
                  totalTokens: 100,
                  inputTokens: 60,
                  outputTokens: 40,
                  costUsd: 0.01,
                  orgCostUsd: 0.01,
                  personalByokCostUsd: 0,
                  orgTokens: 100,
                  personalByokTokens: 0
                },
                monthUsage: {
                  requests: 10,
                  totalTokens: 1000,
                  inputTokens: 600,
                  outputTokens: 400,
                  costUsd: 0.1,
                  orgCostUsd: 0.1,
                  personalByokCostUsd: 0,
                  orgTokens: 1000,
                  personalByokTokens: 0
                },
                modelHealth: [],
                quotaWarnings: [],
                botsSummary: overview
              })
            )
          })}
          onNavigateBots={navigateSpy}
        />
      </AdminToastProvider>
    );

    const overviewBotsCard = await screen.findByTestId("admin-overview-bots-card");
    expect(
      within(overviewBotsCard).queryByText(/点击查看待处理任务|暂无待处理任务|运行正常/)
    ).toBeNull();
    expect(within(overviewBotsCard).getByText("执行中 1 · 排队中 2")).toBeTruthy();
    fireEvent.click(within(overviewBotsCard).getByTestId("overview-bot-metric-attention-tickets"));
    expect(navigateSpy).toHaveBeenCalledWith({
      viewMode: "tickets",
      ticketStateGroup: "attention"
    });
  });

  it("removes restated KPI subtitles and unrelated concurrency cap on BotDetailView (#572)", async () => {
    const cleanDetail = makeBotRuntimeDetail();
    const client = makeMockAdminClient({
      getBotRuntimeDetail: vi.fn(async () => cleanDetail)
    });

    const view = render(
      <AdminToastProvider>
        <BotDetailView
          botId="bot-ux-1"
          client={client}
          canWrite={true}
          onBack={() => {}}
          onBotMutated={() => {}}
          onBotDeleted={() => {}}
        />
      </AdminToastProvider>
    );

    const hero = await screen.findByTestId("bot-detail-hero");
    expect(
      within(hero).queryByText(/项已完成任务|文档与文件产出|并发上限|当前运行平稳/)
    ).toBeNull();
    view.unmount();

    // 当存在过程文件、待确认事项和异常告警时，仍保留有信息量的拆分副行
    const richDetail = makeBotRuntimeDetail({
      runtime: {
        ...cleanDetail.runtime,
        attentionTicketCount: 2,
        errorTicketCount: 1,
        failedEffectCount: 3
      },
      deliverables: [
        {
          id: "artifact:a1",
          kind: "artifact",
          deliveryRole: "final",
          title: "交付报告",
          artifactKind: "markdown",
          content: "# ok",
          createdAt: now
        },
        {
          id: "file:f1",
          kind: "file",
          deliveryRole: "intermediate",
          title: "draft.txt",
          filePath: "/work/draft.txt",
          createdAt: now
        }
      ]
    });

    render(
      <AdminToastProvider>
        <BotDetailView
          botId="bot-ux-1"
          client={makeMockAdminClient({
            getBotRuntimeDetail: vi.fn(async () => richDetail)
          })}
          canWrite={true}
          onBack={() => {}}
          onBotMutated={() => {}}
          onBotDeleted={() => {}}
        />
      </AdminToastProvider>
    );

    const richHero = await screen.findByTestId("bot-detail-hero");
    expect(within(richHero).getByText("含过程文件共 2")).toBeTruthy();
    expect(within(richHero).getByText("待你确认 2")).toBeTruthy();
    expect(within(richHero).getByText("异常任务 1 · 队列 3")).toBeTruthy();
    expect(within(richHero).queryByText(/项已完成任务|文档与文件产出|并发上限|当前运行平稳/)).toBeNull();
  });

  it("quiets deliverables readable status, dormant banner, empty hint, and preview download instructions (#573 #575)", async () => {
    const truncatedPreview: Awaited<ReturnType<AdminControlCenterClient["previewBotDeliverableFile"]>> = {
      name: "long.log",
      path: "/work/long.log",
      kind: "text",
      sizeBytes: 1024 * 1024,
      mimeType: "text/plain",
      textContent: "line 1\nline 2",
      truncated: true
    };
    const binaryPreview: Awaited<ReturnType<AdminControlCenterClient["previewBotDeliverableFile"]>> = {
      name: "archive.bin",
      path: "/work/archive.bin",
      kind: "unsupported",
      sizeBytes: 2048,
      mimeType: "application/octet-stream"
    };

    const previewSpy = vi.fn(async (_botId: string, filePath: string) =>
      filePath.endsWith("long.log") ? truncatedPreview : binaryPreview
    );

    const deliverables: AdminBotDeliverableItem[] = [
      {
        id: "artifact:doc-1",
        kind: "artifact",
        deliveryRole: "final",
        title: "周报总结",
        artifactKind: "markdown",
        content: "# 周报",
        createdAt: now
      },
      {
        id: "file:log-1",
        kind: "file",
        deliveryRole: "final",
        title: "long.log",
        filePath: "/work/long.log",
        sizeBytes: 1024 * 1024,
        createdAt: now
      },
      {
        id: "file:bin-1",
        kind: "file",
        deliveryRole: "final",
        title: "archive.bin",
        filePath: "/work/archive.bin",
        sizeBytes: 2048,
        createdAt: now
      }
    ];

    const client = makeMockAdminClient({
      previewBotDeliverableFile: previewSpy
    });

    const onlinePanel = render(
      <AdminToastProvider>
        <BotDeliverablesPanel
          botId="bot-ux-1"
          client={client}
          sandboxStatus="running"
          deliverables={deliverables}
        />
      </AdminToastProvider>
    );

    // 可读产物不再展示「云端已存档，随时可读」或「沙箱在线可读」
    expect(screen.queryByText(/云端已存档，随时可读|沙箱在线可读/)).toBeNull();

    // 截断文本预览：说明已截断，不指路点下载
    fireEvent.click(screen.getByRole("button", { name: "预览产物 long.log" }));
    const textModal = await screen.findByTestId("bot-deliverable-preview-modal");
    expect(within(textModal).getByText("内容较长，仅展示前部片段")).toBeTruthy();
    expect(within(textModal).queryByText(/请点击上方「下载」/)).toBeNull();
    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => expect(screen.queryByTestId("bot-deliverable-preview-modal")).toBeNull());

    // 二进制无法预览：保留「暂不支持在线预览」，不写「请点击右上角「下载」查看」
    fireEvent.click(screen.getByRole("button", { name: "预览产物 archive.bin" }));
    const binModal = await screen.findByTestId("bot-deliverable-preview-modal");
    expect(within(binModal).getByText("暂不支持在线预览")).toBeTruthy();
    expect(within(binModal).queryByText(/请点击右上角「下载」查看/)).toBeNull();
    onlinePanel.unmount();

    // 沙箱未运行且仅有过程文件：不显示休眠讲解横幅，空态保持安静不再讲解打开「包含过程文件」
    const intermediateOnly: AdminBotDeliverableItem[] = [
      {
        id: "file:draft-1",
        kind: "file",
        deliveryRole: "intermediate",
        title: "draft.csv",
        filePath: "/work/draft.csv",
        createdAt: now
      }
    ];
    render(
      <AdminToastProvider>
        <BotDeliverablesPanel
          botId="bot-ux-1"
          client={client}
          sandboxStatus="stopped"
          deliverables={intermediateOnly}
        />
      </AdminToastProvider>
    );

    expect(screen.queryByText(/不主动唤醒休眠沙箱/)).toBeNull();
    const emptyEl = screen.getByTestId("bot-deliverables-empty");
    expect(emptyEl.textContent).toBe("暂无最终交付产物");
    expect(screen.queryByText(/可开启右上角「包含过程文件」/)).toBeNull();

    // 开启「包含过程文件」后，离线磁盘文件仍保留「沙箱未运行，暂不可读」
    fireEvent.click(screen.getByRole("switch", { name: "包含过程文件" }));
    expect(screen.getByText("沙箱未运行，暂不可读")).toBeTruthy();
  });

  it("removes duplicate achievements banner and quiet empty state sentences in BotActivityTimelinePanel (#574)", () => {
    const onFilterChange = vi.fn();
    const { rerender } = render(
      <BotActivityTimelinePanel
        botStatus="active"
        tickets={[]}
        routines={[]}
        outbox={[]}
        deliverables={[]}
        filter="all"
        onFilterChange={onFilterChange}
        canWrite={true}
        isBusy={() => false}
        onInspectTicket={() => {}}
        onStopTicket={() => {}}
        onRetryTicket={() => {}}
        onOpenDeliverable={() => {}}
      />
    );

    expect(screen.queryByTestId("bot-achievements-banner")).toBeNull();
    const emptyAll = screen.getByTestId("bot-activity-empty");
    expect(emptyAll.textContent).toBe("暂无工作记录");
    expect(
      screen.queryByText(
        /这位员工还没有留下工作记录|暂时还没有已完成的任务记录|当前没有正在进行中的任务|目前没有待处理或异常的任务/
      )
    ).toBeNull();

    // 切换不同筛选提供清晰空态文案与重置按钮，不堆叠长旁白
    for (const filter of ["completed", "active", "attention_error"] as const) {
      rerender(
        <BotActivityTimelinePanel
          botStatus="active"
          tickets={[]}
          routines={[]}
          outbox={[]}
          deliverables={[]}
          filter={filter}
          onFilterChange={onFilterChange}
          canWrite={true}
          isBusy={() => false}
          onInspectTicket={() => {}}
          onStopTicket={() => {}}
          onRetryTicket={() => {}}
          onOpenDeliverable={() => {}}
        />
      );
      expect(screen.getByTestId("bot-activity-empty").textContent).toContain("当前筛选下暂无工作记录");
    }

    // 即使有已完成任务，也不再展示重复页头数字的成果横条和「只看已完成事项」按钮，但筛选按钮保留
    rerender(
      <BotActivityTimelinePanel
        botStatus="active"
        tickets={[
          {
            ticketId: "tkt-done-1",
            botId: "bot-ux-1",
            botName: "值班小助",
            botOwnerDisplayName: "审查管理员",
            botOwnerEmail: "reviewer@acme.dev",
            botStatus: "active",
            title: "完成夜间巡检",
            shortName: "night-check",
            state: "completed",
            strength: "explicit",
            canRetry: false,
            preview: "巡检完成",
            assignmentCount: 1,
            undeliveredCount: 0,
            deliveryError: null,
            lastAssignmentReport: null,
            ended: { outcome: "completed", at: now, by: "executor" },
            createdAt: now,
            updatedAt: now
          }
        ]}
        routines={[]}
        outbox={[]}
        deliverables={[]}
        filter="all"
        onFilterChange={onFilterChange}
        canWrite={true}
        isBusy={() => false}
        onInspectTicket={() => {}}
        onStopTicket={() => {}}
        onRetryTicket={() => {}}
        onOpenDeliverable={() => {}}
      />
    );

    expect(screen.queryByTestId("bot-achievements-banner")).toBeNull();
    expect(screen.queryByRole("button", { name: "只看已完成事项" })).toBeNull();
    expect(screen.getByTestId("bot-activity-filter-completed")).toBeTruthy();
  });

  it("shows loading before empty state, unified empty copy for bots/tickets, and labeled owner bot count on office cards (#576 #590)", async () => {
    let resolveBots!: (value: { items: AdminBotSummary[]; total: number }) => void;
    const deferredBots = new Promise<{ items: AdminBotSummary[]; total: number }>((resolve) => {
      resolveBots = resolve;
    });
    const listBotsSpy = vi.fn(() => deferredBots);
    const listTicketsSpy = vi.fn(async () => ({ items: [], total: 0 }));

    const view = render(
      <AdminToastProvider>
        <BotsView
          client={makeMockAdminClient({
            listBots: listBotsSpy as unknown as AdminControlCenterClient["listBots"],
            listBotTickets: listTicketsSpy as AdminControlCenterClient["listBotTickets"]
          })}
          canWrite={true}
        />
      </AdminToastProvider>
    );

    // 首次加载尚未返回时，不先露出空态
    expect(screen.getByTestId("bots-loading-state")).toBeTruthy();
    expect(screen.queryByTestId("bots-empty-state")).toBeNull();

    // 返回空列表（无筛选）后显示初始空态「暂无 Bot」(#729)
    resolveBots({ items: [], total: 0 });
    const botsEmpty = await screen.findByTestId("bots-empty-state");
    expect(botsEmpty.textContent).toBe("暂无 Bot");

    // 切到「全部任务 / 异常」无筛选无结果时显示初始空态「暂无任务工单」(#729)
    fireEvent.click(screen.getByTestId("bots-view-tab-tickets"));
    const ticketsEmpty = await screen.findByTestId("bot-tickets-empty-state");
    expect(ticketsEmpty.textContent).toBe("暂无任务工单");
    view.unmount();

    // #590: 工位卡片所属人旁胶囊可见文字写明「3 只 Bot」，点击仍按所属人筛选
    const ownerFilterListSpy = vi.fn(async () => ({
      items: [makeBotSummary({ ownerBotCount: 3 })],
      total: 1
    }));
    render(
      <AdminToastProvider>
        <BotsView
          client={makeMockAdminClient({
            listBots: ownerFilterListSpy as AdminControlCenterClient["listBots"]
          })}
          canWrite={true}
        />
      </AdminToastProvider>
    );

    const card = await screen.findByTestId("admin-bot-row-bot-ux-1");
    const ownerCountBtn = within(card).getByRole("button", {
      name: "筛选 审查管理员 的 Bot（3）"
    });
    expect(ownerCountBtn.textContent).toContain("3");
    expect(ownerCountBtn.textContent).toContain("只 Bot");

    fireEvent.click(ownerCountBtn);
    await waitFor(() => {
      expect(ownerFilterListSpy).toHaveBeenLastCalledWith(
        expect.objectContaining({ ownerUserId: "u-owner-1" })
      );
    });
  });

  it("shows empty placeholder in RuntimeView space selector and unified empty state when no spaces exist (#588)", async () => {
    const client = makeMockAdminClient({
      listSessionSpaces: vi.fn(async () => [])
    });

    render(
      <AdminToastProvider>
        <RuntimeView client={client} canWrite={true} />
      </AdminToastProvider>
    );

    const emptyState = await screen.findByTestId("admin-runtime-empty-state");
    expect(emptyState.textContent).toBe("暂无会话空间");

    const spaceSelect = screen.getByLabelText("选择要巡检的会话空间") as HTMLButtonElement;
    expect(spaceSelect.disabled).toBe(true);
    expect(spaceSelect.textContent).toContain("暂无会话空间");
  });
});
