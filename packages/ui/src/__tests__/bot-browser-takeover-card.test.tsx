// @vitest-environment happy-dom
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { BotTicketAttention, HarnessEventEnvelope } from "@tracking-harness/protocol";
import { BotAttentionCards } from "../components/AttentionCard.js";
import { CustomizeBotsSection } from "../components/CustomizeSections.js";
import { reduceSuperagentEvent } from "../store/helpers/message-segment-reducers.js";
import { useHarnessStore } from "../store/useHarnessStore.js";
import { registerCloudBotWorkbenchHooks } from "./helpers/cloud-bot-workbench-helpers.js";

registerCloudBotWorkbenchHooks();

describe("Bot browser takeover attention card & modal UI", () => {
  it("fetches RBAC-protected takeover preview on demand when hasScreenshot is true and resolves takeover", async () => {
    const resolveMock = vi.fn(async () => true);
    const ticketMock = vi.fn(async () => null);
    const previewMock = vi.fn(async () => "data:image/jpeg;base64,U0VDUkVU");

    const takeoverAttention: BotTicketAttention = {
      id: "att_bt_1",
      kind: "browser_takeover",
      ticketId: "tkt_1",
      ticketTitle: "检查后台数据看板",
      botId: "bot_1",
      botName: "视觉巡检助手",
      sessionId: "sess_dm_1",
      recipientUserId: "user_alice",
      question: "检测到扫码登录页面，请接管浏览器完成扫码。",
      takeover: {
        leaseId: "blease_123",
        reason: "login",
        url: "https://example.com/qr-login",
        channel: "vnc",
        hasScreenshot: true
      },
      createdAt: "2026-12-12T10:00:00.000Z"
    };

    useHarnessStore.setState({
      executionMode: "cloud",
      activeSessionId: "sess_dm_1",
      currentUser: {
        id: "user_alice",
        email: "alice@test.local",
        displayName: "Alice",
        platformRole: "user",
        status: "active",
        createdAt: "2026-12-12T00:00:00.000Z"
      },
      sessions: [
        {
          id: "sess_dm_1",
          title: "视觉巡检助手",
          kind: "bot_dm",
          botId: "bot_1",
          status: "idle",
          permissionMode: "auto",
          workspaceRoot: "",
          lastSeq: 1,
          createdAt: "2026-12-12T00:00:00.000Z",
          updatedAt: "2026-12-12T00:00:00.000Z"
        }
      ],
      pendingBotAttentions: [takeoverAttention],
      sessionTickets: [],
      dismissedAttentionIds: {},
      resolveBotBrowserTakeover: resolveMock,
      requestBrowserLeaseVncTicket: ticketMock,
      fetchBrowserTakeoverPreview: previewMock
    });

    render(<BotAttentionCards />);

    expect(screen.getByTestId("bot-attention-card-att_bt_1")).toBeTruthy();
    expect(screen.getByText(/待人工接管/)).toBeTruthy();
    expect(screen.getByText("https://example.com/qr-login")).toBeTruthy();

    // 验证前端按需调用受保护接口拉取加密暂存的截图预览
    await waitFor(() => {
      expect(previewMock).toHaveBeenCalledWith("blease_123");
    });
    const img = (await screen.findByAltText("当前浏览器页面截图")) as HTMLImageElement;
    expect(img.src).toBe("data:image/jpeg;base64,U0VDUkVU");

    // 点击「接管浏览器」弹出远程接管窗口
    fireEvent.click(screen.getByTestId("bot-takeover-card-open-att_bt_1"));
    expect(await screen.findByTestId("bot-browser-takeover-modal")).toBeTruthy();
    await waitFor(() => {
      expect(ticketMock).toHaveBeenCalledWith("blease_123");
    });

    // 在弹窗中点击「已完成，继续任务」
    fireEvent.click(screen.getByTestId("bot-takeover-resume-btn"));
    await waitFor(() => {
      expect(resolveMock).toHaveBeenCalledWith(takeoverAttention, "resumed");
    });
  });

  it("displays saved Bot browser profile summary and clears it in CustomizeBotsSection", async () => {
    const getProfileMock = vi.fn(async () => ({
      scopeKind: "bot" as const,
      scopeId: "bot_1",
      hasProfile: true,
      cookieCount: 4,
      originCount: 2,
      lastTakeoverAt: "2026-12-12T10:00:00.000Z",
      updatedAt: "2026-12-12T10:00:00.000Z"
    }));
    const clearProfileMock = vi.fn(async () => true);

    useHarnessStore.setState({
      executionMode: "cloud",
      customizeTargetBotId: "bot_1",
      bots: [
        {
          id: "bot_1",
          name: "视觉巡检助手",
          dmSessionId: "sess_dm_1",
          instructions: "检查界面",
          isOwner: true,
          createdAt: "2026-12-12T00:00:00.000Z",
          updatedAt: "2026-12-12T00:00:00.000Z"
        }
      ],
      cloudConnections: [],
      refreshCloudBotsAndMembers: vi.fn(async () => {}),
      loadCloudConnections: vi.fn(async () => {}),
      getCloudBotDetail: vi.fn(async () => ({
        id: "bot_1",
        name: "视觉巡检助手",
        dmSessionId: "sess_dm_1",
        instructions: "检查界面",
        memoryContent: "",
        isOwner: true,
        allowOwnerConnections: true,
        createdAt: "2026-12-12T00:00:00.000Z",
        updatedAt: "2026-12-12T00:00:00.000Z"
      })),
      getCloudBotBrowserProfile: getProfileMock,
      clearCloudBotBrowserProfile: clearProfileMock
    });

    render(<CustomizeBotsSection modalOpen={true} />);

    await waitFor(() => {
      expect(getProfileMock).toHaveBeenCalledWith("bot_1");
    });
    expect(
      (await screen.findByTestId("customize-bot-browser-profile-status")).textContent
    ).toContain("已保存 4 项 Cookie · 2 个站点");

    // 点击「清除登录态」进入二次确认，确认后才执行清除（P2-14）
    fireEvent.click(screen.getByTestId("customize-bot-clear-browser-profile-btn"));
    expect(clearProfileMock).not.toHaveBeenCalled();
    expect(await screen.findByTestId("customize-bot-clear-browser-profile-confirm")).toBeTruthy();

    fireEvent.click(screen.getByTestId("customize-bot-clear-browser-profile-confirm-btn"));
    await waitFor(() => {
      expect(clearProfileMock).toHaveBeenCalledWith("bot_1");
    });
    await waitFor(() => {
      expect(screen.getByTestId("customize-bot-browser-profile-status").textContent).toContain(
        "暂无保存的网站登录态"
      );
    });
  });

  it("keeps takeover modal open on resolve failure, auto-closes when card disappears, and preserves browser_takeover card across non-ended ticket updates", async () => {
    const resolveMock = vi.fn(async () => false);
    const takeoverAttention: BotTicketAttention = {
      id: "att_bt_fail_1",
      kind: "browser_takeover",
      ticketId: "tkt_fail_1",
      ticketTitle: "校验登录态",
      botId: "bot_1",
      botName: "视觉巡检助手",
      sessionId: "sess_dm_1",
      recipientUserId: "user_alice",
      question: "请完成验证",
      takeover: {
        leaseId: "blease_fail_1",
        reason: "mfa",
        url: "https://example.com/mfa",
        channel: "vnc"
      },
      createdAt: "2026-12-12T10:00:00.000Z"
    };

    // 1. P0-5 前端归约：非终态且无文本 attention 的 bot.ticket.updated 不得删除活跃 browser_takeover 卡片；工单结束时才移除
    const kept = reduceSuperagentEvent(
      { tickets: [], pendingAttentions: [takeoverAttention], routerStates: [] },
      {
        seq: 2,
        sessionId: "sess_dm_1",
        runId: "run_1",
        timestamp: "2026-12-12T10:01:00.000Z",
        event: {
          type: "bot.ticket.updated",
          ticket: {
            ticketId: "tkt_fail_1",
            botId: "bot_1",
            botName: "视觉巡检助手",
            title: "校验登录态",
            shortName: "check-login",
            state: "working",
            strength: "explicit",
            canRetry: false,
            preview: "等待人工接管",
            createdAt: "2026-12-12T10:00:00.000Z",
            updatedAt: "2026-12-12T10:01:00.000Z"
          }
        }
      } satisfies HarnessEventEnvelope
    );
    expect(kept.pendingAttentions).toHaveLength(1);

    const clearedOnEnd = reduceSuperagentEvent(kept, {
      seq: 3,
      sessionId: "sess_dm_1",
      runId: "run_1",
      timestamp: "2026-12-12T10:02:00.000Z",
      event: {
        type: "bot.ticket.updated",
        ticket: {
          ticketId: "tkt_fail_1",
          botId: "bot_1",
          botName: "视觉巡检助手",
          title: "校验登录态",
          shortName: "check-login",
          state: "completed",
          strength: "explicit",
          canRetry: false,
          preview: "已完成",
          ended: { at: "2026-12-12T10:02:00.000Z", by: "executor", outcome: "completed" },
          createdAt: "2026-12-12T10:00:00.000Z",
          updatedAt: "2026-12-12T10:02:00.000Z"
        }
      }
    } satisfies HarnessEventEnvelope);
    expect(clearedOnEnd.pendingAttentions).toHaveLength(0);

    // 2. 提交失败时保持弹窗打开并展示告警；当该卡片从 store 移除后自动关闭弹窗（P2-9 & P2-10）
    useHarnessStore.setState({
      executionMode: "cloud",
      activeSessionId: "sess_dm_1",
      currentUser: {
        id: "user_alice",
        email: "alice@test.local",
        displayName: "Alice",
        platformRole: "user",
        status: "active",
        createdAt: "2026-12-12T00:00:00.000Z"
      },
      sessions: [
        {
          id: "sess_dm_1",
          title: "视觉巡检助手",
          kind: "bot_dm",
          botId: "bot_1",
          status: "idle",
          permissionMode: "auto",
          workspaceRoot: "",
          lastSeq: 1,
          createdAt: "2026-12-12T00:00:00.000Z",
          updatedAt: "2026-12-12T00:00:00.000Z"
        }
      ],
      pendingBotAttentions: [takeoverAttention],
      sessionTickets: [],
      dismissedAttentionIds: {},
      resolveBotBrowserTakeover: resolveMock,
      requestBrowserLeaseVncTicket: vi.fn(async () => null)
    });

    render(<BotAttentionCards />);
    fireEvent.click(screen.getByTestId("bot-takeover-card-open-att_bt_fail_1"));
    expect(await screen.findByTestId("bot-browser-takeover-modal")).toBeTruthy();

    fireEvent.click(screen.getByTestId("bot-takeover-resume-btn"));
    await waitFor(() => {
      expect(resolveMock).toHaveBeenCalledTimes(1);
    });
    expect(screen.getByTestId("bot-browser-takeover-modal")).toBeTruthy();
    expect(screen.getByRole("alert").textContent).toContain("失败");

    useHarnessStore.setState({ pendingBotAttentions: [] });
    await waitFor(() => {
      expect(screen.queryByTestId("bot-browser-takeover-modal")).toBeNull();
    });
  });
});
