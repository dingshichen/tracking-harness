// @vitest-environment happy-dom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within
} from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type {
  AdminBotDeliverableItem,
  AdminBotEffectItem,
  AdminBotOption,
  AdminBotRuntimeDetail,
  AdminBotsOverview,
  AdminBotSummary,
  AdminBotTicketItem,
  OrgMemberSummary
} from "@tracking-harness/protocol";
import {
  resolveDefaultAdminControlCenterUrl,
  savePersistedAdminSession,
  type AdminControlCenterClient
} from "../api/admin-client.js";
import { App } from "../App.js";
import { AdminToastProvider } from "../components/AdminToast.js";
import { BotDeliverablesPanel } from "../components/BotDeliverablesPanel.js";
import { BotDetailView } from "../components/BotDetailView.js";
import { resolveBotWorkMood } from "../components/BotEmployeeDesk.js";
import { BotsView } from "../components/BotsView.js";
import {
  makeMockAdminClient,
  makeTokens,
  now,
  readCustomSelectOptions,
  registerAdminCleanup,
  selectCustomSelectOption
} from "./helpers/admin-test-helpers.js";

registerAdminCleanup();

function makeBot(overrides: Partial<AdminBotSummary> = {}): AdminBotSummary {
  return {
    id: "bot-1",
    orgId: "org-1",
    name: "霜华",
    avatar: { kind: "preset", presetId: "bot", color: "ocean" },
    ownerUserId: "u-1",
    ownerDisplayName: "Alice Admin",
    ownerEmail: "alice@acme.dev",
    ownerBotCount: 1,
    status: "active",
    healthIssue: null,
    createdAt: now,
    updatedAt: now,
    runtime: {
      sandboxStatus: "running",
      isWorking: false,
      routerRunning: false,
      activeTicketCount: 0,
      workingTicketCount: 0,
      queuedTicketCount: 0,
      attentionTicketCount: 0,
      errorTicketCount: 0,
      completedTicketCount: 0,
      deliverableCount: 0,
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
    ...overrides
  };
}

function makeDetail(overrides: Partial<AdminBotRuntimeDetail> = {}): AdminBotRuntimeDetail {
  const baseBot = makeBot();
  return {
    profile: {
      ...baseBot,
      instructions: "负责巡检与归档",
      disabledAt: null
    },
    memoryContent: "",
    runtimeSpaceId: "bot_rt_bot-1",
    dmSessionId: "sess_dm_bot-1",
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

/**
 * 中控台导航地址同步与 Bot 监控/详情全量缺陷回归测试（覆盖 #577-#587、#589）。
 * @author ding.shichen
 */
describe("apps/admin navigation URL sync & Bot monitoring/detail regressions (#577-#587, #589)", () => {
  it("writes tab & botId to URL on navigation, preserves menu on refresh, and supports browser back/forward (#589)", async () => {
    savePersistedAdminSession({
      controlCenterUrl: resolveDefaultAdminControlCenterUrl(),
      refreshToken: "rt-nav-589"
    });

    const bot = makeBot({ id: "bot-nav-1", name: "巡检导航Bot" });
    const mockClient = makeMockAdminClient({
      refreshWithToken: vi.fn(async () => makeTokens("org_admin")),
      listBots: vi.fn(async () => ({ items: [bot], total: 1 })) as AdminControlCenterClient["listBots"],
      getBotRuntimeDetail: vi.fn(async () =>
        makeDetail({
          profile: { ...bot, instructions: "", disabledAt: null },
          runtime: bot.runtime!
        })
      )
    });

    render(<App initialClient={mockClient} />);
    await screen.findByTestId("admin-overview-view");

    // 1. 侧栏点击「Bot」写入 ?tab=bots
    const nav = screen.getByLabelText("中控台导航");
    fireEvent.click(within(nav).getByRole("button", { name: "Bot" }));
    await screen.findByTestId("admin-bots-view");
    expect(window.location.search).toBe("?tab=bots");

    // 2. 点击「审计日志」写入 ?tab=audit，刷新（重挂载）仍停留在审计日志而非回到 Bot 或总览
    fireEvent.click(within(nav).getByRole("button", { name: "审计日志" }));
    await screen.findByTestId("admin-audit-logs-view");
    expect(window.location.search).toBe("?tab=audit");

    cleanup();
    render(<App initialClient={mockClient} />);
    await screen.findByTestId("admin-audit-logs-view");
    expect(window.location.search).toBe("?tab=audit");

    // 3. 模拟浏览器后退到 ?tab=bots（popstate）
    window.history.replaceState({ tab: "bots" }, "", "/?tab=bots");
    fireEvent(window, new PopStateEvent("popstate"));
    await screen.findByTestId("admin-bots-view");

    // 4. 进入 Bot 详情写入 ?tab=bots&botId=bot-nav-1，刷新后仍停留在该 Bot 详情
    const row = await screen.findByTestId("admin-bot-row-bot-nav-1");
    fireEvent.click(within(row).getByRole("button", { name: "详情" }));
    await screen.findByTestId("admin-bot-detail-view");
    expect(window.location.search).toBe("?tab=bots&botId=bot-nav-1");

    cleanup();
    render(<App initialClient={mockClient} />);
    await screen.findByTestId("admin-bot-detail-view");
    expect(window.location.search).toBe("?tab=bots&botId=bot-nav-1");

    // 5. 返回列表清除 botId
    fireEvent.click(screen.getByRole("button", { name: "返回 Bot 列表" }));
    await screen.findByTestId("admin-bots-view");
    expect(window.location.search).toBe("?tab=bots");

    // 6. 从用户列表钻取到 Bot 同样更新地址为 ?tab=bots
    fireEvent.click(within(screen.getByLabelText("中控台导航")).getByRole("button", { name: "用户与角色" }));
    await screen.findByTestId("admin-users-view");
    expect(window.location.search).toBe("?tab=users");
    const memberRow = await screen.findByTestId("admin-user-row-u-member");
    fireEvent.click(within(memberRow).getByTestId("user-bot-count-u-member"));
    await screen.findByTestId("admin-bots-view");
    expect(window.location.search).toBe("?tab=bots");
  });

  it("shows queued-only ticket count badge on '全部任务 / 异常' tab and hides when all counts are 0 (#587)", async () => {
    const queuedOnlyOverview: AdminBotsOverview = {
      totalBots: 1,
      activeBots: 1,
      disabledBots: 0,
      workingBots: 1,
      errorBots: 0,
      offlineBots: 0,
      runningTickets: 0,
      queuedTickets: 3,
      attentionTickets: 0,
      errorTickets: 0,
      failedEffects: 0,
      pendingEffects: 0
    };

    const view1 = render(
      <AdminToastProvider>
        <BotsView
          client={makeMockAdminClient({
            getBotsOverview: vi.fn(async () => queuedOnlyOverview),
            listBots: vi.fn(async () => ({ items: [makeBot()], total: 1 })) as AdminControlCenterClient["listBots"]
          })}
          canWrite={true}
        />
      </AdminToastProvider>
    );

    const ticketsTab = await screen.findByTestId("bots-view-tab-tickets");
    await waitFor(() => {
      expect(ticketsTab.textContent).toContain("3");
    });
    view1.unmount();

    const zeroOverview: AdminBotsOverview = {
      ...queuedOnlyOverview,
      queuedTickets: 0
    };
    render(
      <AdminToastProvider>
        <BotsView
          client={makeMockAdminClient({
            getBotsOverview: vi.fn(async () => zeroOverview),
            listBots: vi.fn(async () => ({ items: [makeBot()], total: 1 })) as AdminControlCenterClient["listBots"]
          })}
          canWrite={true}
        />
      </AdminToastProvider>
    );
    const zeroTab = await screen.findByTestId("bots-view-tab-tickets");
    await waitFor(() => {
      expect(screen.getByTestId("admin-bots-overview-cards")).toBeTruthy();
    });
    expect(zeroTab.textContent?.trim()).toBe("全部任务 / 异常");
  });

  it("does not apply unsubmitted search draft on filter changes or refresh for both Bots and Tickets (#586)", async () => {
    const listBotsSpy = vi.fn(async () => ({ items: [makeBot()], total: 1 }));
    const listTicketsSpy = vi.fn(async () => ({ items: [] as AdminBotTicketItem[], total: 0 }));

    render(
      <AdminToastProvider>
        <BotsView
          client={makeMockAdminClient({
            listBots: listBotsSpy as AdminControlCenterClient["listBots"],
            listBotTickets: listTicketsSpy as AdminControlCenterClient["listBotTickets"]
          })}
          canWrite={true}
        />
      </AdminToastProvider>
    );

    await screen.findByTestId("admin-bot-row-bot-1");

    // 1. 输入草稿关键词但不提交：切换状态与点击刷新均不携带该草稿
    const botSearchInput = screen.getByLabelText("按名称搜索 Bot");
    fireEvent.change(botSearchInput, { target: { value: "未提交关键词" } });
    selectCustomSelectOption(screen.getByLabelText("按状态筛选 Bot"), "active");
    await waitFor(() => {
      expect(listBotsSpy).toHaveBeenLastCalledWith(
        expect.objectContaining({ status: "active", query: undefined })
      );
    });

    fireEvent.click(screen.getByRole("button", { name: "刷新" }));
    await waitFor(() => {
      expect(listBotsSpy).toHaveBeenLastCalledWith(
        expect.objectContaining({ status: "active", query: undefined })
      );
    });

    // 2. 提交后生效，继续改草稿再切换筛选时保留已提交词
    fireEvent.submit(botSearchInput.closest("form")!);
    await waitFor(() => {
      expect(listBotsSpy).toHaveBeenLastCalledWith(
        expect.objectContaining({ query: "未提交关键词" })
      );
    });
    fireEvent.change(botSearchInput, { target: { value: "第二段草稿" } });
    selectCustomSelectOption(screen.getByLabelText("按运行状态筛选 Bot"), "working");
    await waitFor(() => {
      expect(listBotsSpy).toHaveBeenLastCalledWith(
        expect.objectContaining({ runtimeFilter: "working", query: "未提交关键词" })
      );
    });

    // 3. 点击清空时清除已提交词
    fireEvent.click(screen.getByLabelText("清空 Bot 名称搜索"));
    await waitFor(() => {
      expect(listBotsSpy).toHaveBeenLastCalledWith(
        expect.objectContaining({ query: undefined })
      );
    });

    // 4. 切换到「全部任务 / 异常」验证任务搜索遵守同一规则
    fireEvent.click(screen.getByTestId("bots-view-tab-tickets"));
    await screen.findByTestId("admin-bot-tickets-view");

    const ticketSearchInput = screen.getByLabelText("搜索任务标题、Bot 或报错");
    fireEvent.change(ticketSearchInput, { target: { value: "任务草稿" } });
    selectCustomSelectOption(screen.getByLabelText("按任务状态分组筛选"), "error");
    await waitFor(() => {
      expect(listTicketsSpy).toHaveBeenLastCalledWith(
        expect.objectContaining({ stateGroup: "error", query: undefined })
      );
    });
    fireEvent.submit(ticketSearchInput.closest("form")!);
    await waitFor(() => {
      expect(listTicketsSpy).toHaveBeenLastCalledWith(
        expect.objectContaining({ stateGroup: "error", query: "任务草稿" })
      );
    });
  });

  it("loads all org owners without 100-user cap (#584) and keeps full Bot options in task filter independent of roster pagination/filters (#577)", async () => {
    const manyUsers: OrgMemberSummary[] = Array.from({ length: 105 }, (_, i) => ({
      id: `mem-${i + 1}`,
      orgId: "org-1",
      userId: `u-${i + 1}`,
      email: `user${i + 1}@acme.dev`,
      displayName: `成员${i + 1}`,
      platformRole: "user" as const,
      orgRole: "member" as const,
      userStatus: "active" as const,
      memberStatus: "active" as const,
      createdAt: now
    }));
    const allBotOpts: AdminBotOption[] = Array.from({ length: 25 }, (_, i) => ({
      id: `bot-opt-${i + 1}`,
      name: `全量机器人-${i + 1}`,
      ownerUserId: `u-${i + 1}`,
      ownerDisplayName: `成员${i + 1}`,
      ownerEmail: `user${i + 1}@acme.dev`,
      status: "active"
    }));

    const listUsersSpy = vi.fn(async () => manyUsers);
    const listBotOptionsSpy = vi.fn(async () => allBotOpts);
    const listBotsSpy = vi.fn(async () => ({
      items: [makeBot({ id: "bot-opt-1", name: "全量机器人-1", ownerUserId: "u-1" })],
      total: 1
    }));

    render(
      <AdminToastProvider>
        <BotsView
          client={makeMockAdminClient({
            listUsers: listUsersSpy as unknown as AdminControlCenterClient["listUsers"],
            listBotOptions: listBotOptionsSpy,
            listBots: listBotsSpy as AdminControlCenterClient["listBots"]
          })}
          canWrite={true}
        />
      </AdminToastProvider>
    );

    await screen.findByTestId("admin-bot-row-bot-opt-1");
    // #584: 调用不带分页参数的 listUsers()，第 105 位成员出现在所属人下拉中
    expect(listUsersSpy).toHaveBeenCalledWith();
    const ownerOpts = readCustomSelectOptions(screen.getByLabelText("按所属人筛选 Bot"));
    expect(ownerOpts.some((o) => o.value === "u-105" && o.text.includes("成员105"))).toBe(true);

    // #577: 即使名单页只有 1 只 Bot（模拟已筛选或分页），任务视角的 Bot 下拉依然包含全部 25 只 Bot
    fireEvent.click(screen.getByTestId("bots-view-tab-tickets"));
    await screen.findByTestId("admin-bot-tickets-view");
    const taskBotOpts = readCustomSelectOptions(screen.getByLabelText("按 Bot 筛选任务"));
    expect(taskBotOpts.some((o) => o.value === "bot-opt-25" && o.text === "全量机器人-25")).toBe(true);
    selectCustomSelectOption(screen.getByLabelText("按 Bot 筛选任务"), "bot-opt-25");
    expect(screen.getByLabelText("按 Bot 筛选任务").textContent).toContain("全量机器人-25");
  });

  it("prioritizes attention badge over working badge in office card, table view, and detail header (#579) and surfaces droppedOutboxCount (#585)", async () => {
    const attentionAndWorkingBot = makeBot({
      id: "bot-attn-work",
      name: "双态助手",
      runtime: {
        ...makeBot().runtime!,
        isWorking: true,
        workingTicketCount: 1,
        attentionTicketCount: 1,
        currentTaskTitle: "确认上线窗口",
        currentTaskState: "person/answer"
      }
    });
    const droppedOnlyBot = makeBot({
      id: "bot-drop-only",
      name: "投递丢弃助手",
      healthIssue: "error",
      runtime: {
        ...makeBot().runtime!,
        droppedOutboxCount: 2,
        lastError: "消息投递丢弃：session_deleted"
      }
    });

    expect(
      resolveBotWorkMood({
        status: "active",
        healthIssue: null,
        runtime: droppedOnlyBot.runtime
      })
    ).toBe("error");

    render(
      <AdminToastProvider>
        <BotsView
          client={makeMockAdminClient({
            listBots: vi.fn(async () => ({
              items: [attentionAndWorkingBot, droppedOnlyBot],
              total: 2
            })) as AdminControlCenterClient["listBots"],
            getBotRuntimeDetail: vi.fn(async () =>
              makeDetail({
                profile: { ...attentionAndWorkingBot, instructions: "", disabledAt: null },
                runtime: attentionAndWorkingBot.runtime!
              })
            )
          })}
          canWrite={true}
        />
      </AdminToastProvider>
    );

    // 工位视图：待确认徽章替代「工作中」，与「等你回复」气泡一致；投递丢弃数可见
    const officeCard = await screen.findByTestId("admin-bot-row-bot-attn-work");
    expect(within(officeCard).getByText("举手待确认")).toBeTruthy();
    expect(within(officeCard).queryByText("工作中")).toBeNull();
    expect(within(officeCard).getByTestId("bot-desk-bubble-bot-attn-work").textContent).toContain("等你回复");

    const droppedCard = screen.getByTestId("admin-bot-row-bot-drop-only");
    expect(droppedCard.textContent).toContain("投递丢弃");
    expect(droppedCard.textContent).toContain("2");

    // 列表视图：名称旁展示「举手待确认」而非「工作中」，并展示投递丢弃计数
    fireEvent.click(screen.getByTestId("bots-layout-table"));
    const tableRow = await screen.findByTestId("admin-bot-row-bot-attn-work");
    expect(within(tableRow).getByText("举手待确认")).toBeTruthy();
    expect(within(tableRow).queryByText("工作中")).toBeNull();
    const droppedTableRow = screen.getByTestId("admin-bot-row-bot-drop-only");
    expect(droppedTableRow.textContent).toContain("投递丢弃 2");

    // 详情页头：消除面包屑重复徽章，仅在 Hero 区展示唯一的权威状态「举手待确认」而不显示「工作中」 (#627)
    fireEvent.click(within(tableRow).getByRole("button", { name: "详情" }));
    const detailView = await screen.findByTestId("admin-bot-detail-view");
    expect(within(detailView).getAllByText("举手待确认").length).toBeGreaterThanOrEqual(1);
    expect(within(detailView).queryByText("工作中")).toBeNull();
  });

  it("keeps deliverables tab count final-only (#578), paginates >100 tickets (#580), >200 deliverables (#582), >100 effects (#583), and sends refresh flag on refresh (#581)", async () => {
    // 1. #578: 无最终交付物、仅有 3 个过程文件时，产物库 Tab 不应显示 3
    const intermediateOnlyDetail = makeDetail({
      deliverables: [1, 2, 3].map((i) => ({
        id: `file:inter-${i}`,
        kind: "file" as const,
        title: `scratch-${i}.txt`,
        deliveryRole: "intermediate" as const,
        filePath: `/work/t/scratch-${i}.txt`,
        createdAt: now
      }))
    });
    const getDetailSpy = vi.fn(async () => intermediateOnlyDetail);

    const view578 = render(
      <AdminToastProvider>
        <BotDetailView
          client={makeMockAdminClient({ getBotRuntimeDetail: getDetailSpy })}
          botId="bot-1"
          canWrite={true}
          onBack={() => {}}
          onBotMutated={() => {}}
          onBotDeleted={() => {}}
        />
      </AdminToastProvider>
    );

    const delivTabBtn = await screen.findByTestId("bot-detail-tab-deliverables");
    expect(delivTabBtn.textContent?.trim()).toBe("产物库");
    expect(getDetailSpy).toHaveBeenCalledWith("bot-1");

    // #581: 手动点击刷新传入 { refresh: true }
    fireEvent.click(screen.getByRole("button", { name: "刷新" }));
    await waitFor(() => {
      expect(getDetailSpy).toHaveBeenLastCalledWith("bot-1", { refresh: true });
    });
    view578.unmount();

    // 2. #580 + #583 + #585: 105 条工单（80 进行中 + 25 已完成）、105 条 effects（含早期失败项）+ droppedOutboxCount
    const manyTickets: AdminBotTicketItem[] = Array.from({ length: 105 }, (_, idx) => {
      const isDone = idx >= 80;
      return {
        ticketId: `tkt-${idx + 1}`,
        botId: "bot-1",
        botName: "霜华",
        botOwnerDisplayName: "Alice Admin",
        botOwnerEmail: "alice@acme.dev",
        botStatus: "active",
        title: isDone ? `已完成记录-${idx + 1}` : `进行中记录-${idx + 1}`,
        shortName: `job-${idx + 1}`,
        state: isDone ? "completed" : "working",
        strength: "explicit",
        canRetry: false,
        preview: "",
        assignmentCount: 1,
        undeliveredCount: 0,
        ...(isDone ? { ended: { outcome: "completed" as const, at: now, by: "executor" as const } } : {}),
        createdAt: now,
        updatedAt: new Date(Date.parse(now) - idx * 1000).toISOString()
      };
    });

    const manyEffects: AdminBotEffectItem[] = [
      {
        botId: "bot-1",
        kind: "delivery",
        key: "failed-old-effect",
        payload: {},
        seq: 1,
        generation: 1,
        attempts: 5,
        maxAttempts: 5,
        exhausted: true,
        lastError: "early failure",
        dueAt: now,
        leaseOwner: null,
        leaseExpiresAt: null
      },
      ...Array.from({ length: 104 }, (_, i) => ({
        botId: "bot-1",
        kind: "notice" as const,
        key: `pending-eff-${i + 1}`,
        payload: {},
        seq: i + 2,
        generation: 1,
        attempts: 0,
        maxAttempts: 5,
        exhausted: false,
        lastError: null,
        dueAt: now,
        leaseOwner: null,
        leaseExpiresAt: null
      }))
    ];

    const largeDetail = makeDetail({
      runtime: {
        ...makeBot().runtime!,
        completedTicketCount: 25,
        workingTicketCount: 80,
        activeTicketCount: 80,
        failedEffectCount: 1,
        pendingEffectCount: 105,
        droppedOutboxCount: 2
      },
      tickets: manyTickets,
      effects: manyEffects
    });

    const retryEffectSpy = vi.fn(async () => ({ retried: true }));
    const largeView = render(
      <AdminToastProvider>
        <BotDetailView
          client={makeMockAdminClient({
            getBotRuntimeDetail: vi.fn(async () => largeDetail),
            retryBotEffect: retryEffectSpy
          })}
          botId="bot-1"
          canWrite={true}
          onBack={() => {}}
          onBotMutated={() => {}}
          onBotDeleted={() => {}}
        />
      </AdminToastProvider>
    );

    const activityTab = await screen.findByTestId("bot-detail-tab-activity");
    expect(activityTab.textContent).toContain("105");
    expect(screen.getByTestId("bot-activity-filter-completed").textContent).toContain("25");
    expect(screen.getByTestId("bot-activity-pagination")).toBeTruthy();
    expect(screen.getByTestId("bot-detail-hero").textContent).toContain("投递丢弃 2");

    // 切到「已完成事项」后立即可见历史已完成任务
    fireEvent.click(screen.getByTestId("bot-activity-filter-completed"));
    expect(await screen.findByTestId("bot-detail-ticket-row-tkt-81")).toBeTruthy();

    // 切到「运行与排障」：早期失败 effect 在第 1 页顶部可见且可重试，且支持分页浏览其余 effects
    fireEvent.click(screen.getByTestId("bot-detail-tab-ops"));
    const failedRow = await screen.findByTestId("bot-effect-row-delivery-failed-old-effect");
    expect(screen.getByTestId("bot-effects-pagination")).toBeTruthy();
    fireEvent.click(within(failedRow).getByRole("button", { name: "重试队列项 failed-old-effect" }));
    await waitFor(() => {
      expect(retryEffectSpy).toHaveBeenCalledWith("bot-1", "delivery", "failed-old-effect");
    });
    largeView.unmount();

    // 3. #582: 产物库超过 200 条时支持分页浏览早期产物
    const manyDeliverables: AdminBotDeliverableItem[] = Array.from({ length: 205 }, (_, idx) => ({
      id: `file:f-${idx + 1}`,
      kind: "file",
      title: `deliverable-${idx + 1}.txt`,
      deliveryRole: "final",
      filePath: `/work/job/deliverable-${idx + 1}.txt`,
      createdAt: new Date(Date.parse(now) - idx * 1000).toISOString()
    }));
    render(
      <AdminToastProvider>
        <BotDeliverablesPanel
          client={makeMockAdminClient()}
          botId="bot-1"
          deliverables={manyDeliverables}
          sandboxStatus="running"
        />
      </AdminToastProvider>
    );
    expect(screen.getByText("产物库（205）")).toBeTruthy();
    expect(screen.getByTestId("bot-deliverable-card-file:f-1")).toBeTruthy();
    expect(screen.queryByTestId("bot-deliverable-card-file:f-21")).toBeNull();
    const delivPagination = screen.getByTestId("bot-deliverables-pagination");
    fireEvent.click(within(delivPagination).getByRole("button", { name: "下一页" }));
    expect(await screen.findByTestId("bot-deliverable-card-file:f-21")).toBeTruthy();
  });

  it("passes { refresh: true } during 10s auto-refresh polling in BotDetailView (#581)", async () => {
    vi.useFakeTimers();
    try {
      const getDetailSpy = vi.fn(async () => makeDetail());
      render(
        <AdminToastProvider>
          <BotDetailView
            client={makeMockAdminClient({ getBotRuntimeDetail: getDetailSpy })}
            botId="bot-auto-1"
            canWrite={true}
            onBack={() => {}}
            onBotMutated={() => {}}
            onBotDeleted={() => {}}
          />
        </AdminToastProvider>
      );

      await act(async () => {
        await Promise.resolve();
      });
      expect(getDetailSpy).toHaveBeenCalledTimes(1);
      expect(getDetailSpy).toHaveBeenNthCalledWith(1, "bot-auto-1");

      await act(async () => {
        vi.advanceTimersByTime(10_000);
        await Promise.resolve();
      });
      expect(getDetailSpy).toHaveBeenCalledTimes(2);
      expect(getDetailSpy).toHaveBeenNthCalledWith(2, "bot-auto-1", { refresh: true });
    } finally {
      vi.useRealTimers();
    }
  });
});
