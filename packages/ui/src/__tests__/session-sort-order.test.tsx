// @vitest-environment happy-dom
import React from "react";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import {
  resolveConversationSortTimestamp,
  type HarnessSettings,
  type SessionSummary
} from "@tracking-harness/protocol";
import { LeftSidebar } from "../components/LeftSidebar.js";
import { ContextMenuProvider } from "../components/ContextMenu.js";
import {
  mergeUnifiedSessions,
  sortSessionsChronologically
} from "../store/helpers/unified-desktop.js";
import { useHarnessStore } from "../store/useHarnessStore.js";

function makeSession(
  overrides: Partial<SessionSummary> & { id: string; title: string }
): SessionSummary {
  return {
    status: "idle",
    permissionMode: "auto",
    modelId: "m-1",
    workspaceRoot: "",
    lastSeq: 1,
    createdAt: "2026-12-20T08:00:00.000Z",
    updatedAt: "2026-12-20T08:00:00.000Z",
    ...overrides
  };
}

function makeSettings(): HarnessSettings {
  return {
    activeModelId: "m-1",
    providers: [],
    models: [],
    systemInstructions: "",
    permissionMode: "auto",
    autocompactThresholdRatio: 0.82,
    autocompactBufferRatio: 0.15,
    mcpServers: [],
    plugins: [],
    disabledSkillIds: [],
    disabledMemoryPaths: [],
    activeGatewayId: "local-daemon",
    gateways: []
  };
}

/**
 * 验证前端统一排序口径、实时事件归约与左侧边栏日期分组/群聊二次排序行为。
 * @author ding.shichen
 */
describe("frontend session sorting & LeftSidebar grouping (#735)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-21T03:00:00.000Z"));
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it("sorts direct sessions by lastUserMessageAt || createdAt while keeping IM sessions sorted by updatedAt", () => {
    const directOldUserNewOutput = makeSession({
      id: "direct-old",
      title: "普通会话-旧发消息晚输出",
      createdAt: "2026-12-20T01:00:00.000Z",
      lastUserMessageAt: "2026-12-20T02:00:00.000Z",
      updatedAt: "2026-12-20T23:00:00.000Z"
    });
    const directEmptyFallback = makeSession({
      id: "direct-empty",
      title: "普通会话-空会话回退创建时间",
      createdAt: "2026-12-20T04:00:00.000Z",
      updatedAt: "2026-12-20T04:00:00.000Z"
    });
    const directNewUser = makeSession({
      id: "direct-new",
      title: "普通会话-新发消息",
      createdAt: "2026-12-20T01:30:00.000Z",
      lastUserMessageAt: "2026-12-20T05:00:00.000Z",
      updatedAt: "2026-12-20T05:00:00.000Z"
    });
    const imBotLatestReply = makeSession({
      id: "bot-dm-1",
      kind: "bot_dm",
      botId: "bot-1",
      title: "Bot 私聊-收到新回复",
      createdAt: "2026-12-20T01:00:00.000Z",
      lastUserMessageAt: "2026-12-20T01:10:00.000Z",
      updatedAt: "2026-12-20T22:00:00.000Z"
    });

    const sorted = sortSessionsChronologically([
      directOldUserNewOutput,
      directEmptyFallback,
      directNewUser,
      imBotLatestReply
    ]);

    expect(sorted.map((s) => s.id)).toEqual([
      "bot-dm-1",
      "direct-new",
      "direct-empty",
      "direct-old"
    ]);
    expect(resolveConversationSortTimestamp(directOldUserNewOutput)).toBe(
      Date.parse("2026-12-20T02:00:00.000Z")
    );

    const merged = mergeUnifiedSessions([directOldUserNewOutput], [directNewUser, imBotLatestReply]);
    expect(merged.sessions.map((s) => s.id)).toEqual(["bot-dm-1", "direct-new", "direct-old"]);
  });

  it("updates direct session lastUserMessageAt only on message.user and ignores assistant/status events", () => {
    const sessA = makeSession({
      id: "sess-a",
      title: "会话 A",
      createdAt: "2026-12-20T01:00:00.000Z",
      lastUserMessageAt: "2026-12-20T02:00:00.000Z",
      updatedAt: "2026-12-20T02:00:00.000Z"
    });
    const sessB = makeSession({
      id: "sess-b",
      title: "会话 B",
      createdAt: "2026-12-20T03:00:00.000Z",
      lastUserMessageAt: "2026-12-20T05:00:00.000Z",
      updatedAt: "2026-12-20T05:00:00.000Z"
    });

    useHarnessStore.setState({
      executionMode: "cloud",
      sessions: [sessB, sessA],
      activeSessionId: "sess-a",
      activeSessionStatus: "running",
      messages: [],
      activeEvents: [],
      lastSeenSeq: 0
    });

    // AI 输出和状态事件均不应让 sess-a 跳到 sess-b 前面
    useHarnessStore.getState().applyEventEnvelope({
      seq: 1,
      sessionId: "sess-a",
      runId: "r1",
      timestamp: "2026-12-20T10:00:00.000Z",
      event: { type: "message.completed", messageId: "a1", content: "输出完成" }
    });
    useHarnessStore.getState().applyEventEnvelope({
      seq: 2,
      sessionId: "sess-a",
      runId: "r1",
      timestamp: "2026-12-20T11:00:00.000Z",
      event: { type: "session.status", status: "idle", previousStatus: "running" }
    });

    expect(useHarnessStore.getState().sessions.map((s) => s.id)).toEqual(["sess-b", "sess-a"]);
    expect(
      useHarnessStore.getState().sessions.find((s) => s.id === "sess-a")?.lastUserMessageAt
    ).toBe("2026-12-20T02:00:00.000Z");

    // 用户在 sess-a 发送新消息后，lastUserMessageAt 更新且 sess-a 上浮到最前
    useHarnessStore.getState().applyEventEnvelope({
      seq: 3,
      sessionId: "sess-a",
      runId: "r2",
      timestamp: "2026-12-20T12:00:00.000Z",
      event: { type: "message.user", messageId: "u2", content: "继续", attachments: [] }
    });

    expect(useHarnessStore.getState().sessions.map((s) => s.id)).toEqual(["sess-a", "sess-b"]);
    expect(
      useHarnessStore.getState().sessions.find((s) => s.id === "sess-a")?.lastUserMessageAt
    ).toBe("2026-12-20T12:00:00.000Z");
  });

  it("groups direct sessions by lastUserMessageAt in LeftSidebar and sorts cloud groups by updatedAt after pin", () => {
    const oldUserTodayUpdated = makeSession({
      id: "direct-old-date",
      title: "十天前发消息今天更新",
      createdAt: "2026-12-10T01:00:00.000Z",
      lastUserMessageAt: "2026-12-10T02:00:00.000Z",
      updatedAt: "2026-12-21T02:30:00.000Z"
    });
    const todayUser = makeSession({
      id: "direct-today",
      title: "今天发消息会话",
      createdAt: "2026-12-21T01:00:00.000Z",
      lastUserMessageAt: "2026-12-21T02:00:00.000Z",
      updatedAt: "2026-12-21T02:00:00.000Z"
    });

    useHarnessStore.setState({
      executionMode: "local-daemon",
      settings: makeSettings(),
      sessions: [todayUser, oldUserTodayUpdated],
      sessionGroups: [],
      bots: [],
      activeSessionId: null
    });

    const { unmount } = render(
      <ContextMenuProvider>
        <LeftSidebar />
      </ContextMenuProvider>
    );

    const todayHeading = screen.getByText("今天");
    const todaySection = todayHeading.closest("div.mb-3")!;
    expect(todaySection.textContent).toContain("今天发消息会话");
    expect(todaySection.textContent).not.toContain("十天前发消息今天更新");
    unmount();

    // 云端群聊：置顶优先，其次按 updatedAt 降序
    const groupOlder = makeSession({
      id: "grp-old",
      kind: "group",
      title: "旧消息群聊",
      createdAt: "2026-12-20T01:00:00.000Z",
      updatedAt: "2026-12-20T05:00:00.000Z"
    });
    const groupNewer = makeSession({
      id: "grp-new",
      kind: "group",
      title: "新消息群聊",
      createdAt: "2026-12-20T01:00:00.000Z",
      updatedAt: "2026-12-21T02:00:00.000Z"
    });
    const groupPinnedOld = makeSession({
      id: "grp-pinned",
      kind: "group",
      isPinned: true,
      title: "置顶旧群聊",
      createdAt: "2026-12-19T01:00:00.000Z",
      updatedAt: "2026-12-19T02:00:00.000Z"
    });

    useHarnessStore.setState({
      executionMode: "cloud",
      sessions: [groupOlder, groupNewer, groupPinnedOld],
      sessionGroups: [],
      bots: []
    });

    render(
      <ContextMenuProvider>
        <LeftSidebar />
      </ContextMenuProvider>
    );

    const text = document.body.textContent ?? "";
    const pinnedIdx = text.indexOf("置顶旧群聊");
    const newerIdx = text.indexOf("新消息群聊");
    const olderIdx = text.indexOf("旧消息群聊");
    expect(pinnedIdx).toBeGreaterThan(-1);
    expect(newerIdx).toBeGreaterThan(pinnedIdx);
    expect(olderIdx).toBeGreaterThan(newerIdx);
  });
});
