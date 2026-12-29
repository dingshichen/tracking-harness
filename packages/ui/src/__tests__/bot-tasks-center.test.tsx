// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BotSummary, BotTicketCard, BotTicketDetail } from "@tracking-harness/protocol";
import { BotTasksPanel } from "../components/BotTasksPanel.js";
import { useHarnessStore } from "../store/useHarnessStore.js";
import {
  aggregateDuplicateGoalTickets,
  deriveTicketBlockedReason,
  deriveTicketCheckpointRecovery,
  deriveTicketDependencies,
  deriveTicketPriority
} from "../utils/bot-tasks-center.js";
import { REAL_INIT, registerUiWorkbenchHooks } from "./helpers/ui-test-helpers.js";

registerUiWorkbenchHooks();

function makeTicket(overrides: Partial<BotTicketCard>): BotTicketCard {
  return {
    ticketId: "tkt_default",
    botId: "bot_1",
    botName: "研报助手",
    title: "整理季度报告",
    shortName: "quarterly-report",
    state: "working",
    strength: "explicit",
    canRetry: false,
    preview: "正在汇总数据",
    createdAt: "2026-12-22T08:00:00.000Z",
    updatedAt: "2026-12-22T08:10:00.000Z",
    ...overrides
  };
}

describe("Bot 任务中心增强 (#752)", () => {
  beforeEach(() => {
    useHarnessStore.setState({
      init: vi.fn(async () => {}),
      activeSessionId: "sess_bot_1",
      sessionTickets: [],
      selectedTicketDetail: null,
      selectedTicketLoading: false,
      activeThreadRootId: null,
      bots: []
    });
  });

  afterEach(() => {
    cleanup();
    useHarnessStore.setState({
      init: REAL_INIT,
      activeSessionId: null,
      sessionTickets: [],
      selectedTicketDetail: null,
      bots: []
    });
  });

  it("纯函数正确推导优先级、依赖、阻塞原因、检查点恢复与同一目标重复执行聚合", () => {
    const depTicket = makeTicket({
      ticketId: "tkt_dep",
      title: "拉取原始指标",
      state: "working",
      threadRootId: "msg_root_1",
      createdAt: "2026-12-22T08:00:00.000Z"
    });
    const queuedTicket = makeTicket({
      ticketId: "tkt_queued",
      title: "生成财务分析",
      state: "working/queued",
      threadRootId: "msg_root_1",
      createdAt: "2026-12-22T08:05:00.000Z"
    });
    const failedRun1 = makeTicket({
      ticketId: "tkt_goal_1",
      title: "同步客户清单",
      state: "person/failed",
      canRetry: true,
      preview: "上游接口 503",
      createdAt: "2026-12-22T07:00:00.000Z",
      updatedAt: "2026-12-22T07:10:00.000Z"
    });
    const retryRun2 = makeTicket({
      ticketId: "tkt_goal_2",
      title: "重试：同步客户清单 第2次",
      state: "stopped",
      canRetry: false,
      ended: { at: "2026-12-22T07:30:00.000Z", by: "human", outcome: "stopped" },
      createdAt: "2026-12-22T07:20:00.000Z",
      updatedAt: "2026-12-22T07:30:00.000Z"
    });

    expect(deriveTicketPriority(failedRun1)).toBe("high");
    expect(deriveTicketPriority(depTicket)).toBe("medium");

    const deps = deriveTicketDependencies(queuedTicket, [depTicket, queuedTicket]);
    expect(deps).toHaveLength(1);
    expect(deps[0]?.ticketId).toBe("tkt_dep");
    expect(deriveTicketBlockedReason(queuedTicket, deps)).toContain("拉取原始指标");

    expect(deriveTicketCheckpointRecovery(failedRun1)).toMatchObject({
      canRecover: true,
      mode: "direct_retry"
    });
    expect(deriveTicketCheckpointRecovery(retryRun2)).toMatchObject({
      canRecover: true,
      mode: "resume_prompt"
    });

    const groups = aggregateDuplicateGoalTickets([failedRun1, retryRun2, depTicket]);
    const syncedGroup = groups.find((g) => g.runs.some((r) => r.ticketId === "tkt_goal_1"));
    expect(syncedGroup?.runCount).toBe(2);
    expect(syncedGroup?.primary.ticketId).toBe("tkt_goal_1"); // 仍活跃的工单优先作为主卡
  });

  it("面板展示负责人、优先级、依赖、阻塞原因，并支持检查点重试、复制、重新分配、单停/批停与重复任务聚合展开", async () => {
    const stopBotTicket = vi.fn(async () => {});
    const retryBotTicket = vi.fn(async () => {});
    const openTicketDetail = vi.fn(async () => {});
    const showToast = vi.fn();
    const clientCall = vi.fn(async () => ({}));

    const bots: BotSummary[] = [
      {
        id: "bot_1",
        name: "研报助手",
        instructions: "",
        dmSessionId: "sess_bot_1",
        createdAt: "2026-12-22T00:00:00.000Z",
        updatedAt: "2026-12-22T00:00:00.000Z"
      },
      {
        id: "bot_2",
        name: "代码审查 Bot",
        instructions: "",
        dmSessionId: "sess_bot_2",
        createdAt: "2026-12-22T00:00:00.000Z",
        updatedAt: "2026-12-22T00:00:00.000Z"
      }
    ];

    const t1 = makeTicket({
      ticketId: "tkt_1",
      title: "拉取竞品数据",
      state: "working",
      priority: "high",
      assigneeName: "研报助手"
    });
    const t2Old = makeTicket({
      ticketId: "tkt_2_old",
      title: "生成周报",
      state: "stopped",
      ended: { at: "2026-12-22T08:01:00.000Z", by: "human", outcome: "stopped" },
      createdAt: "2026-12-22T08:00:00.000Z",
      updatedAt: "2026-12-22T08:01:00.000Z"
    });
    const t2Latest = makeTicket({
      ticketId: "tkt_2_new",
      title: "生成周报",
      state: "person/blocked",
      canRetry: true,
      dependsOn: [{ ticketId: "tkt_1", title: "拉取竞品数据", state: "working" }],
      blockedReason: "等待第三方接口授权",
      createdAt: "2026-12-22T08:05:00.000Z",
      updatedAt: "2026-12-22T08:08:00.000Z"
    });

    useHarnessStore.setState({
      bots,
      sessionTickets: [t1, t2Old, t2Latest],
      stopBotTicket,
      retryBotTicket,
      openTicketDetail,
      showToast,
      client: { call: clientCall } as never
    });

    render(<BotTasksPanel />);

    // 1. 同一目标「生成周报」自动聚合为 1 张卡片，保留 2 次执行记录
    const groupedCard = screen.getByTestId("bot-ticket-card-tkt_2_new");
    expect(groupedCard.getAttribute("data-ticket-run-count")).toBe("2");
    expect(screen.queryByTestId("bot-ticket-card-tkt_2_old")).toBeNull();

    // 2. 展示负责人、优先级、依赖关系与阻塞原因
    expect(screen.getByTestId("bot-ticket-assignee-tkt_2_new").textContent).toContain("研报助手");
    expect(screen.getByTestId("bot-ticket-priority-tkt_2_new").textContent).toContain("高");
    expect(screen.getByTestId("bot-ticket-deps-tkt_2_new").textContent).toContain("拉取竞品数据");
    expect(screen.getByTestId("bot-ticket-blocked-tkt_2_new").textContent).toContain(
      "等待第三方接口授权"
    );

    // 3. 展开聚合历史记录并可点选历史执行
    fireEvent.click(screen.getByTestId("bot-ticket-runs-toggle-tkt_2_new"));
    expect(screen.getByTestId("bot-ticket-runs-list-tkt_2_new")).toBeTruthy();
    fireEvent.click(screen.getByTestId("bot-ticket-run-item-tkt_2_old"));
    expect(openTicketDetail).toHaveBeenCalledWith("bot_1", "tkt_2_old");

    // 4. 从检查点重试
    fireEvent.click(screen.getByTestId("bot-ticket-quick-retry-tkt_2_new"));
    await waitFor(() => {
      expect(retryBotTicket).toHaveBeenCalledWith("bot_1", "tkt_2_new");
    });

    // 5. 重新分配给其他 Bot
    fireEvent.click(screen.getByTestId("bot-ticket-quick-reassign-tkt_2_new"));
    fireEvent.click(screen.getByTestId("bot-ticket-reassign-opt-tkt_2_new-bot_2"));
    await waitFor(() => {
      expect(clientCall).toHaveBeenCalledWith(
        "session.send",
        expect.objectContaining({
          sessionId: "sess_bot_1",
          content: expect.stringContaining("@代码审查 Bot")
        })
      );
    });
    expect(screen.getByTestId("bot-ticket-assignee-tkt_2_new").textContent).toContain("代码审查 Bot");

    // 6. 批量管理并停止选中活跃任务
    fireEvent.click(screen.getByTestId("bot-tasks-batch-toggle-btn"));
    fireEvent.click(screen.getByTestId("bot-ticket-select-tkt_1"));
    fireEvent.click(screen.getByTestId("bot-ticket-select-tkt_2_new"));
    fireEvent.click(screen.getByTestId("bot-tasks-batch-stop-confirm-btn"));
    await waitFor(() => {
      expect(stopBotTicket).toHaveBeenCalledTimes(2);
    });
  });

  it("详情视图支持切换优先级与查看阻塞原因", async () => {
    const detail: BotTicketDetail = {
      ...makeTicket({
        ticketId: "tkt_detail_1",
        title: "核对合同条款",
        state: "person/failed",
        canRetry: true,
        priority: "medium"
      }),
      scope: "逐条核对风险点",
      requestedBy: "张敏",
      originTriggerId: "trg_1",
      threads: [],
      assignments: [
        {
          id: "asg_1",
          state: "ended",
          createdAt: "2026-12-22T08:00:00.000Z",
          report: {
            state: "failed",
            summary: "解析附件超时",
            at: "2026-12-22T08:02:00.000Z"
          }
        }
      ]
    };

    useHarnessStore.setState({
      selectedTicketDetail: detail,
      sessionTickets: [detail]
    });

    render(<BotTasksPanel />);
    expect(screen.getByTestId("bot-ticket-detail-blocked-reason").textContent).toContain(
      "解析附件超时"
    );
    const prioBtn = screen.getByTestId("bot-ticket-detail-priority-btn");
    expect(prioBtn.textContent).toContain("中优先级");
    await act(async () => {
      fireEvent.click(prioBtn);
    });
    expect(prioBtn.textContent).toContain("低优先级");
  });
});
