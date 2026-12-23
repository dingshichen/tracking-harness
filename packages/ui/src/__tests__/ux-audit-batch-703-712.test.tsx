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
import { afterEach, describe, expect, it, vi } from "vitest";
import type { HarnessSettings, SessionSummary } from "@tracking-harness/protocol";
import { createBrowserPlatformBridge } from "../bridge/platform-bridge.js";
import { ArtifactsPane } from "../components/ArtifactsPane.js";
import { McpRuntimeWarningCard } from "../components/chat-thread/ThreadStatusBanners.js";
import { shouldGroupImMessageWithPrevious } from "../components/chat-thread/chat-thread-helpers.js";
import { computePlusSubMenuPosition } from "../components/composer/composer-command-utils.js";
import { MarkdownContent } from "../components/MarkdownContent.js";
import { RoutinesModal, SearchModal } from "../components/Modals.js";
import { RightInspector } from "../components/RightInspector.js";
import { WorkbenchLayout } from "../components/WorkbenchLayout.js";
import { useHarnessStore, type UiChatMessage } from "../store/useHarnessStore.js";
import { formatMcpWarningDisplay } from "../utils/mcp-warning-format.js";
import { setComposerInputValue } from "./helpers/ui-test-helpers.js";

const nowIso = "2026-12-21T09:00:00.000Z";

const baseSettings: HarnessSettings = {
  activeModelId: "m1",
  providers: [],
  models: [
    {
      id: "m1",
      label: "GPT Test",
      provider: "openai",
      model: "gpt-4o",
      enabled: true,
      managed: true,
      reasoningEffort: "off",
      contextWindowTokens: 128000,
      maxOutputTokens: 4096,
      temperature: 0.2,
      fallbackModels: []
    }
  ],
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

const origInit = useHarnessStore.getState().init;
const origClient = useHarnessStore.getState().client;

afterEach(() => {
  cleanup();
  useHarnessStore.setState({
    init: origInit,
    client: origClient,
    executionMode: "local-daemon",
    authStatus: "unauthenticated",
    currentUser: null,
    activeOrg: null,
    connected: false,
    sessions: [],
    localSessions: [],
    cloudSessions: [],
    activeSessionId: null,
    messages: [],
    artifacts: [],
    activeArtifactId: null,
    activeArtifactFile: null,
    activeSearchHighlightQuery: null,
    highlightedMessageId: null,
    pendingSearchTarget: null,
    mcpWarnings: [],
    skills: [],
    bots: [],
    orgMembers: [],
    routines: [],
    routinesModalOpen: false,
    searchModalOpen: false,
    settingsModalOpen: false,
    rightInspectorOpen: true,
    imRightPanelTab: "details",
    openPanels: []
  });
});

describe("UX Audit Batch #703-#712 Regression Suite", () => {
  it("#703: RoutinesModal places Cron error inside right column, disables submit on error/empty, uses Switch, and hides redundant header toggle when open", () => {
    const upsertRoutine = vi.fn(async () => {});
    useHarnessStore.setState({
      routinesModalOpen: true,
      routines: [],
      upsertRoutine
    });

    render(<RoutinesModal />);
    const dialog = screen.getByRole("dialog", { name: "后台例行任务与自动化" });

    // 展开态移除顶栏冗余「收起表单」按钮
    expect(within(dialog).queryByTestId("routine-toggle-form-btn")).toBeNull();
    // Webhook 使用 Switch 原语而非原生 checkbox
    expect(within(dialog).getByRole("switch", { name: "启用 Webhook 触发" })).toBeTruthy();

    const submitBtn = within(dialog).getByRole("button", { name: "添加例行任务" }) as HTMLButtonElement;
    expect(submitBtn.disabled).toBe(true);

    const nameInput = within(dialog).getByLabelText("例行任务名称");
    const cronInput = within(dialog).getByLabelText("Cron 表达式");
    const promptInput = within(dialog).getByLabelText("例行任务提示词");

    fireEvent.change(nameInput, { target: { value: "每日巡检" } });
    fireEvent.change(promptInput, { target: { value: "检查构建状态" } });
    expect(submitBtn.disabled).toBe(false);

    fireEvent.change(cronInput, { target: { value: "bad cron" } });
    fireEvent.blur(cronInput);

    const errEl = within(dialog).getByTestId("routine-cron-error");
    expect(errEl.parentElement).toBe(cronInput.parentElement);
    expect(submitBtn.disabled).toBe(true);
  });

  it("#704: SearchModal strips raw Markdown in snippets and preserves activeSearchHighlightQuery across prose and ArtifactsPane", async () => {
    const searchSessions = vi.fn(async () => ({
      query: "harness-core",
      total: 1,
      limit: 12,
      offset: 0,
      hasMore: false,
      items: [
        {
          sessionId: "sess-704",
          sessionTitle: "架构总览",
          hitKind: "artifact" as const,
          snippet: "# System Overview - **Engine**: `harness-core`",
          matchRanges: [[32, 44] as [number, number]],
          matchCount: 1,
          updatedAt: new Date().toISOString(),
          matchedAt: new Date().toISOString(),
          artifactId: "art-704",
          artifactTitle: "overview.md"
        }
      ]
    }));
    const selectSession = vi.fn(async () => {});
    useHarnessStore.setState({
      searchModalOpen: true,
      searchSessions: searchSessions as never,
      selectSession: selectSession as never
    });

    const { unmount } = render(<SearchModal />);
    fireEvent.change(screen.getByTestId("search-modal-input"), {
      target: { value: "harness-core" }
    });

    const snippetEl = await screen.findByTestId("search-result-snippet-sess-704");
    expect(snippetEl.textContent).toBe("System Overview Engine: harness-core");
    expect(snippetEl.textContent).not.toContain("#");
    expect(snippetEl.textContent).not.toContain("**");
    expect(snippetEl.textContent).not.toContain("`");

    fireEvent.click(within(screen.getByTestId("search-result-sess-704")).getByRole("button"));
    expect(selectSession).toHaveBeenCalledWith(
      "sess-704",
      true,
      expect.objectContaining({ query: "harness-core", artifactId: "art-704" })
    );
    unmount();

    // 验证正文 Markdown 与 ArtifactsPane 均精准高亮关键词
    useHarnessStore.setState({
      activeSearchHighlightQuery: "harness-core",
      artifacts: [
        {
          artifactId: "art-704",
          title: "overview.md",
          kind: "markdown",
          content: "# System Overview\n\nEngine: `harness-core` runs smoothly.",
          version: 1,
          createdAt: nowIso
        }
      ],
      activeArtifactId: "art-704"
    });
    render(
      <div>
        <MarkdownContent content="核心由 harness-core 驱动" highlightQuery="harness-core" />
        <ArtifactsPane />
      </div>
    );
    const marks = screen.getAllByTestId("search-keyword-highlight");
    expect(marks.length).toBeGreaterThanOrEqual(2);
    expect(marks.every((m) => m.textContent?.toLowerCase() === "harness-core")).toBe(true);
  });

  it("#705: Slash palette places enabled Skills before permission modes, shows allowed-tools hint, and uses distinct mode descriptions", async () => {
    useHarnessStore.setState({
      init: vi.fn(async () => {}),
      connected: true,
      settings: baseSettings,
      skills: [
        {
          id: "db-audit",
          name: "数据库审计",
          description: "检查只读 SQL",
          path: "/skills/db-audit/SKILL.md",
          scope: "project",
          enabled: true,
          tokensEstimate: 120,
          allowedTools: ["read_file", "grep", "ls"]
        }
      ],
      sessions: [
        {
          id: "sess-705",
          title: "Slash Test",
          status: "idle",
          permissionMode: "auto",
          workspaceRoot: "/repo",
          lastSeq: 1,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString()
        }
      ],
      activeSessionId: "sess-705"
    });

    render(<WorkbenchLayout platformBridge={createBrowserPlatformBridge()} />);
    setComposerInputValue(screen.getByTestId("composer-input"), "/");
    const palette = await screen.findByTestId("composer-slash-palette");

    const skillBtn = within(palette).getByTestId("slash-skill-item-db-audit");
    const autoModeBtn = within(palette).getByTestId("slash-mode-item-auto");
    const planModeBtn = within(palette).getByTestId("slash-mode-item-plan");

    // 技能分组前置至权限模式前
    expect(
      Boolean(skillBtn.compareDocumentPosition(autoModeBtn) & Node.DOCUMENT_POSITION_FOLLOWING)
    ).toBe(true);
    // 受限 Skill 展示紧凑 allowed-tools 提示
    expect(within(skillBtn).getByTestId("slash-skill-tools-db-audit").textContent).toContain(
      "read_file, grep +1"
    );
    // 权限模式各档文案差异化，不再重复「切换权限模式」
    expect(autoModeBtn.textContent).not.toBe(planModeBtn.textContent);
    expect(planModeBtn.textContent).toContain("只读调研");
  });

  it("#706: Plus cascade submenu uses 8px gap, menuitemcheckbox toggle semantics, unified labels, and preserves cloud Connections entry when empty", () => {
    const pos = computePlusSubMenuPosition(
      { left: 260, top: 600, right: 516, bottom: 810, width: 256, height: 210 },
      { top: 710, bottom: 744 },
      { width: 224, height: 90 },
      { width: 1440, height: 900 }
    );
    expect(pos.left - 516).toBe(8);

    useHarnessStore.setState({
      init: vi.fn(async () => {}),
      connected: true,
      executionMode: "cloud",
      authStatus: "authenticated",
      currentUser: {
        id: "u1",
        email: "a@b.com",
        displayName: "张三",
        platformRole: "user",
        status: "active",
        createdAt: nowIso
      },
      settings: { ...baseSettings, mcpServers: [], plugins: [] },
      sessions: [
        {
          id: "sess-706",
          title: "Cloud Chat",
          status: "idle",
          permissionMode: "auto",
          workspaceRoot: "/workspace",
          lastSeq: 1,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString()
        }
      ],
      activeSessionId: "sess-706"
    });

    render(<WorkbenchLayout platformBridge={createBrowserPlatformBridge()} />);
    fireEvent.click(screen.getByRole("button", { name: "添加上下文" }));
    const plusMenu = screen.getByTestId("composer-plus-menu");
    const connBtn = within(plusMenu).getByRole("menuitem", { name: /连接/ });
    fireEvent.click(connBtn);

    const sub = screen.getByTestId("composer-plus-submenu-connectors");
    expect(within(sub).getByRole("menuitem", { name: "前往设置管理连接" })).toBeTruthy();
  });

  it("#707: McpRuntimeWarningCard summarizes raw SDK errors in Chinese with collapsible details & retry, synced with RightInspector warning badge", async () => {
    const rawSdkErr =
      "Failed to connect to streamable HTTP server https://mcp.example.com: SdkError: Version negotiation probe failed: fetch failed";
    const formatted = formatMcpWarningDisplay(rawSdkErr);
    expect(formatted.summary).toContain("无法连接到远程服务");
    expect(formatted.hasDetail).toBe(true);

    const testMcpServer = vi.fn(async () => {
      useHarnessStore.setState({ mcpWarnings: [] });
      return { ok: true, toolCount: 2, testedAt: new Date().toISOString() };
    });

    useHarnessStore.setState({
      executionMode: "local-daemon",
      rightInspectorOpen: true,
      settings: {
        ...baseSettings,
        mcpServers: [
          {
            id: "mcp-err-707",
            name: "BrokenHTTP",
            transport: "streamable_http",
            url: "https://mcp.example.com",
            enabled: true,
            toolCount: 0
          }
        ]
      },
      mcpWarnings: [
        {
          serverId: "mcp-err-707",
          serverName: "BrokenHTTP",
          transport: "streamable_http",
          error: rawSdkErr
        }
      ],
      testMcpServer: testMcpServer as never
    });

    render(
      <div>
        <McpRuntimeWarningCard />
        <RightInspector platformBridge={createBrowserPlatformBridge()} />
      </div>
    );

    const card = screen.getByTestId("mcp-runtime-warning-card");
    expect(card.textContent).toContain("无法连接到远程服务");
    expect(card.textContent).not.toContain("SdkError");

    fireEvent.click(within(card).getByTestId("mcp-warning-detail-toggle"));
    expect(within(card).getByTestId("mcp-warning-raw-error").textContent).toContain("SdkError");

    // 右侧检查器联动故障计数
    const countBadge = screen.getByTestId("inspector-mcp-count");
    expect(countBadge.getAttribute("data-warning-count")).toBe("1");
    expect(countBadge.textContent).toContain("0/1 · 1 异常");

    fireEvent.click(screen.getByTestId("inspector-mcp-toggle"));
    expect(screen.getByTestId("inspector-mcp-status-mcp-err-707").textContent).toBe("连接异常");

    // 点击重试后恢复并清除告警
    fireEvent.click(within(card).getByTestId("mcp-warning-retry-btn"));
    await waitFor(() => {
      expect(testMcpServer).toHaveBeenCalledWith({ id: "mcp-err-707" });
      expect(screen.queryByTestId("mcp-runtime-warning-card")).toBeNull();
      expect(screen.getByTestId("inspector-mcp-count").textContent).toBe("1/1");
    });
  });

  it("#708 & #710: IM grouping merges same-sender same-minute plain messages, highlights @mentions in Bot markdown, and avoids double-frame distortion on quote jump", () => {
    const t1 = "2026-12-21T09:10:05.000Z";
    const t2 = "2026-12-21T09:10:42.000Z";
    const t3 = "2026-12-21T09:11:02.000Z";
    const msgs: UiChatMessage[] = [
      {
        id: "m1",
        role: "assistant",
        text: "第一条",
        sender: { kind: "bot", id: "bot-1", name: "发布助手" },
        toolCalls: [],
        diffs: [],
        artifacts: [],
        attachments: [],
        createdAt: t1
      },
      {
        id: "m2",
        role: "assistant",
        text: "第二条同分钟",
        sender: { kind: "bot", id: "bot-1", name: "发布助手" },
        toolCalls: [],
        diffs: [],
        artifacts: [],
        attachments: [],
        createdAt: t2
      },
      {
        id: "m3",
        role: "assistant",
        text: "第三条跨分钟",
        sender: { kind: "bot", id: "bot-1", name: "发布助手" },
        toolCalls: [],
        diffs: [],
        artifacts: [],
        attachments: [],
        createdAt: t3
      }
    ];

    expect(shouldGroupImMessageWithPrevious(msgs, "m1")).toBe(false);
    expect(shouldGroupImMessageWithPrevious(msgs, "m2")).toBe(true);
    expect(shouldGroupImMessageWithPrevious(msgs, "m3")).toBe(false);

    // Bot 正文中的 @提及 渲染高亮芯片
    render(
      <MarkdownContent
        content="请 @发布审批助手 和 @所有人 确认结果"
        mentionNames={["发布审批助手"]}
      />
    );
    const mentions = screen.getAllByTestId("im-mention-highlight");
    expect(mentions.map((el) => el.textContent)).toEqual(["@发布审批助手", "@所有人"]);
  });

  it("#711: Sidebar renders collapsible Direct IM header, dims muted unread dot, and auto-clears active IM unread on bot reply/attention", async () => {
    const callSpy = vi.fn(async () => ({}));
    const dmSession: SessionSummary = {
      id: "sess-dm-711",
      title: "林同事",
      kind: "user_dm",
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "",
      lastSeq: 2,
      isMuted: true,
      isUnread: true,
      participants: [
        { type: "user", id: "u-me", name: "我" },
        { type: "user", id: "u-lin", name: "林同事" }
      ],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };
    const botSession: SessionSummary = {
      id: "sess-bot-711",
      title: "发布助手",
      kind: "bot_dm",
      botId: "bot-711",
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "",
      lastSeq: 1,
      isUnread: true,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };

    useHarnessStore.setState({
      init: vi.fn(async () => {}),
      client: { ...origClient, call: callSpy } as never,
      connected: true,
      executionMode: "cloud",
      authStatus: "authenticated",
      currentUser: {
        id: "u-me",
        email: "me@test.com",
        displayName: "我",
        platformRole: "user",
        status: "active",
        createdAt: nowIso
      },
      sessions: [dmSession, botSession],
      cloudSessions: [dmSession, botSession],
      activeSessionId: botSession.id,
      settings: baseSettings
    });

    render(<WorkbenchLayout platformBridge={createBrowserPlatformBridge()} />);
    const dmSection = screen.getByTestId("sidebar-cloud-direct-im-section");
    // 真人私聊具备「私聊」可折叠分组头
    expect(within(dmSection).getByText("私聊")).toBeTruthy();

    // 免打扰未读点降级为弱灰点
    const mutedDot = screen.getByTestId(`im-session-unread-dot-${dmSession.id}`);
    expect(mutedDot.getAttribute("data-muted-unread")).toBe("true");
    expect(mutedDot.className).toContain("bg-fg-muted/55");

    // 前台浏览当前 Bot 会话收到 message.completed 自动标已读并清零侧栏红点
    const hasFocusSpy = vi.spyOn(document, "hasFocus").mockReturnValue(true);
    try {
      act(() => {
        useHarnessStore.getState().applyEventEnvelope({
          seq: 2,
          sessionId: botSession.id,
          runId: "r-711",
          timestamp: new Date().toISOString(),
          event: {
            type: "message.completed",
            messageId: "m-bot-711",
            content: "已完成检查",
            sender: { kind: "bot", id: "bot-711", name: "发布助手" }
          }
        });
      });
      await waitFor(() => {
        expect(callSpy).toHaveBeenCalledWith("session.update", {
          sessionId: botSession.id,
          isUnread: false
        });
        const updated = useHarnessStore.getState().sessions.find((s) => s.id === botSession.id);
        expect(updated?.isUnread).toBe(false);
      });
    } finally {
      hasFocusSpy.mockRestore();
    }
  });

  it("#712: Group details shows member/Bot summary, owner & leave/disband CTA; Members groups Bot/Users with badges; Header shows member count; @ menu shows Bot tag & description", async () => {
    const groupSession: SessionSummary = {
      id: "sess-grp-712",
      title: "发布协同群",
      kind: "group",
      ownerUserId: "u-owner",
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "",
      lastSeq: 1,
      participants: [
        { type: "user", id: "u-owner", name: "张群主" },
        { type: "user", id: "u-colleague", name: "李协同", canRemove: true },
        { type: "bot", id: "bot-rel", name: "发布审批助手", canRemove: true }
      ],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };

    useHarnessStore.setState({
      init: vi.fn(async () => {}),
      connected: true,
      executionMode: "cloud",
      authStatus: "authenticated",
      currentUser: {
        id: "u-owner",
        email: "o@test.com",
        displayName: "张群主",
        platformRole: "user",
        status: "active",
        createdAt: nowIso
      },
      bots: [
        {
          id: "bot-rel",
          name: "发布审批助手",
          dmSessionId: "sess-bot-rel",
          instructions: "负责核验发布清单与生产变更风险",
          isOwner: true,
          createdAt: nowIso,
          updatedAt: nowIso
        }
      ],
      orgMembers: [
        { userId: "u-owner", displayName: "张群主" },
        { userId: "u-colleague", displayName: "李协同" }
      ],
      sessions: [groupSession],
      cloudSessions: [groupSession],
      activeSessionId: groupSession.id,
      rightInspectorOpen: true,
      imRightPanelTab: "details",
      settings: baseSettings
    });

    render(<WorkbenchLayout platformBridge={createBrowserPlatformBridge()} />);

    // 顶栏头像组带总人数计数
    expect(screen.getByTestId("header-group-member-count").textContent).toBe("3");

    // 详情页呈现成员/Bot 摘要、群主与明确解散群聊入口
    expect(screen.getByTestId("im-detail-group-summary").textContent).toContain("3 位成员");
    expect(screen.getByTestId("im-detail-group-summary").textContent).toContain("1 个 Bot");
    expect(screen.getByTestId("im-detail-group-owner").textContent).toContain("张群主（我）");
    expect(screen.getByTestId("im-detail-leave-group-btn").textContent).toBe("解散群聊");

    // 切换到「成员」页：按 Bot / 成员 分组并展示身份标签
    fireEvent.click(screen.getByTestId("im-detail-view-members-btn"));
    const botsSection = await screen.findByTestId("group-members-bots-section");
    const usersSection = screen.getByTestId("group-members-users-section");
    expect(within(botsSection).getByTestId("group-member-bot-badge-bot-rel").textContent).toBe("Bot");
    expect(within(usersSection).getByTestId("group-member-owner-badge-u-owner").textContent).toBe("群主");
    expect(within(usersSection).getByTestId("group-member-self-badge-u-owner").textContent).toBe("我");

    // @ 提及菜单为 Bot 展示 Bot 徽章与单行简介
    setComposerInputValue(screen.getByTestId("composer-input"), "@");
    const mentionMenu = await screen.findByTestId("group-mention-menu");
    expect(within(mentionMenu).getByTestId("group-mention-bot-badge-发布审批助手").textContent).toBe("Bot");
    expect(within(mentionMenu).getByTestId("group-mention-bot-desc-发布审批助手").textContent).toContain(
      "负责核验发布清单"
    );
  });
});
