// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionSearchParams, SessionSearchResponse } from "@tracking-harness/protocol";
import { SearchModal } from "../components/Modals.js";
import { useHarnessStore } from "../store/useHarnessStore.js";
import { REAL_INIT, registerUiWorkbenchHooks } from "./helpers/ui-test-helpers.js";

registerUiWorkbenchHooks();

describe("搜索弹窗：任务、决策与项目级多维检索及保存条件 (#755)", () => {
  beforeEach(() => {
    window.localStorage.clear();
    useHarnessStore.setState({
      init: vi.fn(async () => {}),
      searchModalOpen: true,
      sessions: [],
      projects: [
        {
          id: "proj_alpha",
          name: "核心支付项目",
          directories: [],
          createdAt: "2026-12-20T00:00:00.000Z",
          updatedAt: "2026-12-22T00:00:00.000Z"
        }
      ],
      bots: [
        {
          id: "bot_qa",
          name: "巡检助手",
          instructions: "",
          dmSessionId: "sess_bot_qa",
          createdAt: "2026-12-20T00:00:00.000Z",
          updatedAt: "2026-12-22T00:00:00.000Z"
        }
      ]
    });
  });

  afterEach(() => {
    cleanup();
    useHarnessStore.setState({
      init: REAL_INIT,
      searchModalOpen: false,
      projects: [],
      bots: []
    });
  });

  it("支持切换计划/任务/Diff范围、按项目/Bot/日期/结果筛选、展示任务结论并精准跳转上下文，且可保存复用搜索条件", async () => {
    const receivedParams: SessionSearchParams[] = [];
    const selectSession = vi.fn(async () => {});
    const openTicketDetail = vi.fn(async () => {});
    const showToast = vi.fn();

    const searchSessions = vi.fn(
      async (params: SessionSearchParams): Promise<SessionSearchResponse> => {
        receivedParams.push(params);
        return {
          query: params.query,
          total: 1,
          limit: 20,
          offset: 0,
          hasMore: false,
          items: [
            {
              sessionId: "sess_pay_task",
              sessionTitle: "支付回调压测",
              sessionStatus: "idle",
              projectId: "proj_alpha",
              botId: "bot_qa",
              botName: "巡检助手",
              updatedAt: "2026-12-22T09:00:00.000Z",
              hitKind: "task",
              seq: 12,
              ticketId: "tkt_pay_99",
              ticketState: "completed",
              taskOutcome: "completed",
              decisionSummary: "压测通过，P99 为 42ms，建议直接上线",
              snippet: "压测支付回调接口完成",
              matchRanges: [[0, 2]],
              matchedAt: "2026-12-22T09:00:00.000Z",
              matchCount: 1
            }
          ]
        };
      }
    );

    useHarnessStore.setState({
      searchSessions,
      selectSession,
      openTicketDetail,
      showToast
    });

    render(<SearchModal />);

    // 1. 输入搜索词后展示扩展后的范围（含计划/任务/Diff）
    const input = screen.getByTestId("search-modal-input");
    fireEvent.change(input, { target: { value: "压测" } });

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "计划" })).toBeTruthy();
      expect(screen.getByRole("button", { name: "任务" })).toBeTruthy();
      expect(screen.getByRole("button", { name: "Diff" })).toBeTruthy();
    });

    // 2. 切换范围为「任务」并打开多维筛选（项目 + Bot + 日期 + 结果）
    fireEvent.click(screen.getByRole("button", { name: "任务" }));
    fireEvent.click(screen.getByTestId("search-filters-toggle-btn"));
    fireEvent.change(screen.getByTestId("search-filter-project"), {
      target: { value: "proj_alpha" }
    });
    fireEvent.change(screen.getByTestId("search-filter-bot"), {
      target: { value: "bot_qa" }
    });
    fireEvent.change(screen.getByTestId("search-filter-date"), {
      target: { value: "7d" }
    });
    fireEvent.change(screen.getByTestId("search-filter-outcome"), {
      target: { value: "completed" }
    });

    await waitFor(() => {
      const last = receivedParams[receivedParams.length - 1];
      expect(last).toMatchObject({
        query: "压测",
        scope: "tasks",
        projectId: "proj_alpha",
        botId: "bot_qa",
        dateRange: "7d",
        outcome: "completed"
      });
    });

    // 3. 验证结果卡片展示任务结论与项目/Bot 标签
    expect(screen.getByTestId("search-result-decision-sess_pay_task").textContent).toContain(
      "压测通过，P99 为 42ms"
    );

    // 4. 保存当前搜索条件，清空后再点击已保存胶囊复用
    fireEvent.click(screen.getByTestId("search-save-preset-btn"));
    expect(screen.getByTestId("search-saved-presets")).toBeTruthy();
    fireEvent.change(input, { target: { value: "" } });
    fireEvent.change(screen.getByTestId("search-filter-project"), {
      target: { value: "all" }
    });

    const savedContainer = screen.getByTestId("search-saved-presets");
    const savedBtn = savedContainer.querySelector("button");
    expect(savedBtn).toBeTruthy();
    fireEvent.click(savedBtn!);

    await waitFor(() => {
      expect((screen.getByTestId("search-modal-input") as HTMLInputElement).value).toBe("压测");
      expect((screen.getByTestId("search-filter-project") as HTMLSelectElement).value).toBe(
        "proj_alpha"
      );
    });

    // 5. 点击结果跳转到准确任务上下文
    const resultCard = await screen.findByTestId("search-result-sess_pay_task");
    const mainBtn = resultCard.querySelector("button");
    expect(mainBtn).toBeTruthy();
    fireEvent.click(mainBtn!);

    await waitFor(() => {
      expect(selectSession).toHaveBeenCalledWith(
        "sess_pay_task",
        true,
        expect.objectContaining({
          hitKind: "task",
          ticketId: "tkt_pay_99",
          botId: "bot_qa"
        })
      );
      expect(openTicketDetail).toHaveBeenCalledWith("bot_qa", "tkt_pay_99");
    });
  });
});
