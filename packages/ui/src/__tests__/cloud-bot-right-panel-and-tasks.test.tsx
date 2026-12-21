// @vitest-environment happy-dom
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within
} from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import {
  type BotDetail,
  type BotTicketCard,
  type BotTicketDetail,
  type HarnessEventEnvelope,
  type SessionDetail,
  type SessionSummary
} from "@tracking-harness/protocol";
import { createBrowserPlatformBridge } from "../bridge/platform-bridge.js";
import { ContextMenuProvider } from "../components/ContextMenu.js";
import { WorkbenchLayout } from "../components/WorkbenchLayout.js";
import { BotGroupRightPanel } from "../components/BotGroupRightPanel.js";
import { BotTasksPanel } from "../components/BotTasksPanel.js";
import { ThreadPanel } from "../components/ThreadPanel.js";
import { useHarnessStore } from "../store/useHarnessStore.js";
import { defaultBridge, baseSettings, registerCloudBotWorkbenchHooks } from "./helpers/cloud-bot-workbench-helpers.js";

registerCloudBotWorkbenchHooks();

describe("cloud bot right panel, library & Super-agent tasks panel UI", () => {
  it("replaces RightInspector with Bot/group right panel while blocking workbench toggles/shortcuts, keeping desktop window controls, and restoring direct sessions (#264/#287)", async () => {
    const directSession: SessionSummary = {
      id: "sess_direct_insp",
      title: "普通工作台会话",
      kind: "direct",
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "",
      lastSeq: 1,
      createdAt: "2026-12-03T02:00:00.000Z",
      updatedAt: "2026-12-03T02:00:00.000Z"
    };
    const dmSession: SessionSummary = {
      id: "sess_dm_insp",
      title: "周报助手",
      kind: "bot_dm",
      botId: "bot_1",
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "",
      lastSeq: 1,
      createdAt: "2026-12-03T02:01:00.000Z",
      updatedAt: "2026-12-03T02:01:00.000Z"
    };
    const grpSession: SessionSummary = {
      id: "sess_grp_insp",
      title: "研发协同群",
      kind: "group",
      participants: [
        { type: "user", id: "u1", name: "张三" },
        { type: "bot", id: "bot_1", name: "周报助手" }
      ],
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "",
      lastSeq: 1,
      createdAt: "2026-12-03T02:02:00.000Z",
      updatedAt: "2026-12-03T02:02:00.000Z"
    };

    const origInnerWidth = window.innerWidth;
    const origBootstrap = useHarnessStore.getState().bootstrapControlCenter;
    const desktopBridge = {
      ...defaultBridge,
      platform: "windows" as const,
      isDesktop: true,
      minimizeWindow: vi.fn(async () => {}),
      toggleMaximizeWindow: vi.fn(async () => {}),
      closeWindow: vi.fn(async () => {})
    };

    useHarnessStore.setState({
      executionMode: "cloud",
      authStatus: "authenticated",
      bootstrapControlCenter: vi.fn(async () => {}),
      settings: baseSettings,
      sessions: [directSession, dmSession, grpSession],
      bots: [
        {
          id: "bot_1",
          name: "周报助手",
          instructions: "汇总每周重点进展",
          dmSessionId: dmSession.id,
          createdAt: "2026-12-03T02:01:00.000Z",
          updatedAt: "2026-12-03T02:01:00.000Z"
        }
      ],
      activeSessionId: directSession.id,
      rightInspectorOpen: true,
      imRightPanelTab: "details",
      openPanels: []
    });

    try {
      Object.defineProperty(window, "innerWidth", {
        configurable: true,
        writable: true,
        value: 1440
      });

      const { rerender } = render(<WorkbenchLayout platformBridge={desktopBridge} />);

      // 普通 direct 会话保留右侧检查器与 5 个工作台入口
      const directInspector = screen.getByLabelText("右侧检查器");
      expect(within(directInspector).getByTitle("打开/关闭终端 (Ctrl+`)")).toBeTruthy();
      expect(within(directInspector).getByTitle("打开/关闭 Diff 审查")).toBeTruthy();
      expect(within(directInspector).getByTitle("打开/关闭内置浏览器 / noVNC")).toBeTruthy();
      expect(within(directInspector).getByTitle("打开/关闭文件浏览")).toBeTruthy();
      expect(within(directInspector).getByTestId("inspector-more-panels-btn")).toBeTruthy();
      expect(screen.queryByTestId("im-right-panel")).toBeNull();

      // 切换到 bot_dm（即使预设了 openPanels）：右侧替换为对话右侧栏（详情 / 资料库），无工作台检查器与任何工作台面板，且桌面窗口控件唯一
      act(() => {
        useHarnessStore.setState({
          activeSessionId: dmSession.id,
          openPanels: ["terminal", "files", "diff"]
        });
      });
      rerender(<WorkbenchLayout platformBridge={desktopBridge} />);

      expect(screen.queryByLabelText("右侧检查器")).toBeNull();
      expect(screen.queryByRole("button", { name: "展开右侧检查器" })).toBeNull();
      const dmRightPanel = screen.getByTestId("im-right-panel");
      expect(within(dmRightPanel).getByTestId("im-right-tab-details").getAttribute("aria-selected")).toBe("true");
      expect(within(dmRightPanel).getByTestId("im-right-tab-library")).toBeTruthy();
      expect(within(dmRightPanel).queryByTestId("im-right-tab-members")).toBeNull();
      expect(screen.queryByTitle("打开/关闭终端 (Ctrl+`)")).toBeNull();
      expect(screen.queryByTitle("打开/关闭 Diff 审查")).toBeNull();
      expect(screen.queryByTitle("打开/关闭文件浏览")).toBeNull();
      expect(screen.queryByTestId("inspector-toggle-trace-btn")).toBeNull();
      expect(screen.queryByTitle("打开/关闭内置浏览器 / noVNC")).toBeNull();
      expect(screen.queryByRole("region", { name: "终端" })).toBeNull();
      expect(screen.getAllByTestId("desktop-window-controls")).toHaveLength(1);

      // 尝试通过 store action 或 Ctrl+` 打开工作台面板均被拦截
      act(() => {
        useHarnessStore.getState().togglePanel("trace");
        useHarnessStore.getState().openBrowserPanel("browser");
        useHarnessStore.getState().openDiff("diff_1");
        void useHarnessStore.getState().openTracePanel("run_1");
      });
      fireEvent.keyDown(window, { key: "`", ctrlKey: true });
      expect(screen.queryByRole("region", { name: "终端" })).toBeNull();

      // 切换到 group 并在紧凑屏（1024px）下验证：不渲染工作台检查器与「关闭紧凑检查器」，按需可展开对话右侧栏抽屉且桌面窗口控件唯一
      Object.defineProperty(window, "innerWidth", {
        configurable: true,
        writable: true,
        value: 1024
      });
      fireEvent(window, new Event("resize"));
      act(() => {
        useHarnessStore.setState({ activeSessionId: grpSession.id, rightInspectorOpen: false });
      });
      rerender(<WorkbenchLayout platformBridge={desktopBridge} />);

      expect(screen.queryByLabelText("右侧检查器")).toBeNull();
      expect(screen.queryByLabelText("关闭紧凑检查器")).toBeNull();
      expect(screen.queryByRole("button", { name: "展开右侧检查器" })).toBeNull();
      expect(screen.getByTestId("im-right-panel-expand-btn")).toBeTruthy();
      expect(screen.getAllByTestId("desktop-window-controls")).toHaveLength(1);

      fireEvent.click(screen.getByTestId("im-right-panel-expand-btn"));
      expect(screen.getByTestId("im-right-panel")).toBeTruthy();
      expect(screen.getByTestId("im-right-tab-members")).toBeTruthy();
      expect(screen.getByLabelText("关闭右侧栏")).toBeTruthy();
      expect(screen.getAllByTestId("desktop-window-controls")).toHaveLength(1);

      // 恢复宽屏并切回 direct 会话：右侧检查器与工作台入口完好恢复
      Object.defineProperty(window, "innerWidth", {
        configurable: true,
        writable: true,
        value: 1440
      });
      fireEvent(window, new Event("resize"));
      act(() => {
        useHarnessStore.setState({ activeSessionId: directSession.id, openPanels: [], rightInspectorOpen: true });
      });
      rerender(<WorkbenchLayout platformBridge={desktopBridge} />);

      const restoredInspector = screen.getByLabelText("右侧检查器");
      expect(within(restoredInspector).getByTitle("打开/关闭终端 (Ctrl+`)")).toBeTruthy();
      expect(within(restoredInspector).getByTestId("inspector-more-panels-btn")).toBeTruthy();
      expect(screen.queryByTestId("im-right-panel")).toBeNull();
    } finally {
      Object.defineProperty(window, "innerWidth", {
        configurable: true,
        writable: true,
        value: origInnerWidth
      });
      useHarnessStore.setState({ bootstrapControlCenter: origBootstrap });
    }
  });

  it("renders Bot DM details/library and Group details/library/members with strict session isolation and zero memory/status leakage (#287)", async () => {
    const origClient = useHarnessStore.getState().client;
    const origBootstrap = useHarnessStore.getState().bootstrapControlCenter;
    const origRefresh = useHarnessStore.getState().refreshCloudBotsAndMembers;

    const dmSessionA: SessionSummary = {
      id: "sess_dm_a_287",
      title: "研发助理",
      kind: "bot_dm",
      botId: "bot_a_287",
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "",
      lastSeq: 2,
      createdAt: "2026-12-03T09:00:00.000Z",
      updatedAt: "2026-12-03T09:05:00.000Z"
    };
    const dmSessionB: SessionSummary = {
      id: "sess_dm_b_287",
      title: "法务顾问",
      kind: "bot_dm",
      botId: "bot_b_287",
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "",
      lastSeq: 1,
      createdAt: "2026-12-03T09:00:00.000Z",
      updatedAt: "2026-12-03T09:02:00.000Z"
    };
    const grpSession1: SessionSummary = {
      id: "sess_grp_1_287",
      title: "版本发布群",
      kind: "group",
      participants: [
        { type: "user", id: "usr_me", name: "张三" },
        { type: "bot", id: "bot_a_287", name: "研发助理", canRemove: true }
      ],
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "",
      lastSeq: 2,
      createdAt: "2026-12-03T09:00:00.000Z",
      updatedAt: "2026-12-03T09:06:00.000Z"
    };
    const grpSession2: SessionSummary = {
      id: "sess_grp_2_287",
      title: "合同评审群",
      kind: "group",
      participants: [
        { type: "user", id: "usr_me", name: "张三" },
        { type: "bot", id: "bot_b_287", name: "法务顾问", canRemove: true }
      ],
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "",
      lastSeq: 1,
      createdAt: "2026-12-03T09:00:00.000Z",
      updatedAt: "2026-12-03T09:04:00.000Z"
    };

    const detailsMap: Record<string, SessionDetail> = {
      [dmSessionA.id]: {
        session: dmSessionA,
        events: [
          {
            seq: 1,
            sessionId: dmSessionA.id,
            runId: "run_a1",
            timestamp: "2026-12-03T09:01:00.000Z",
            event: {
              type: "message.completed",
              messageId: "msg_a1",
              content: "已生成研发发布看板。"
            }
          },
          {
            seq: 2,
            sessionId: dmSessionA.id,
            runId: "run_a1",
            timestamp: "2026-12-03T09:01:05.000Z",
            event: {
              type: "artifact.emitted",
              artifact: {
                artifactId: "art_dm_a",
                title: "研发发布看板",
                kind: "html",
                content: "<h1>发布看板</h1>",
                version: 1,
                createdAt: "2026-12-03T09:01:05.000Z"
              }
            }
          }
        ],
        todos: [],
        diffs: [],
        artifacts: [
          {
            artifactId: "art_dm_a",
            title: "研发发布看板",
            kind: "html",
            content: "<h1>发布看板</h1>",
            version: 1,
            createdAt: "2026-12-03T09:01:05.000Z"
          }
        ],
        botProfile: {
          id: "bot_a_287",
          name: "研发助理",
          instructions: "负责梳理研发进度与版本风险。"
        },
        libraryFiles: [
          {
            fileId: "file_dm_a",
            path: "/dm-weekly.md",
            name: "dm-weekly.md",
            category: "page",
            botId: "bot_a_287",
            mimeType: "text/markdown",
            sizeBytes: 128,
            createdAt: "2026-12-03T09:02:00.000Z"
          },
          {
            fileId: "file_leaked_mem",
            path: "/.tracking-harness/bots/bot_a_287/MEMORY.md",
            name: "MEMORY.md",
            category: "file",
            botId: "bot_a_287",
            createdAt: "2026-12-03T09:02:00.000Z"
          }
        ]
      },
      [dmSessionB.id]: {
        session: dmSessionB,
        events: [],
        todos: [],
        diffs: [],
        artifacts: [],
        botProfile: {
          id: "bot_b_287",
          name: "法务顾问",
          instructions: "负责审核合作协议与隐私合规条款。"
        },
        libraryFiles: []
      },
      [grpSession1.id]: {
        session: grpSession1,
        events: [],
        todos: [],
        diffs: [],
        artifacts: [],
        libraryFiles: [
          {
            fileId: "file_grp_1",
            path: "/release-checklist.json",
            name: "release-checklist.json",
            category: "file",
            botId: "bot_a_287",
            mimeType: "application/json",
            sizeBytes: 96,
            createdAt: "2026-12-03T09:03:00.000Z"
          }
        ]
      },
      [grpSession2.id]: {
        session: grpSession2,
        events: [],
        todos: [],
        diffs: [],
        artifacts: [],
        libraryFiles: []
      }
    };

    const callSpy = vi.fn(async (method: string, params?: Record<string, unknown>) => {
      if (method === "session.get") {
        return detailsMap[String(params?.sessionId ?? "")] ?? detailsMap[dmSessionA.id];
      }
      if (method === "workspace.previewFile") {
        return {
          path: String(params?.path ?? "/dm-weekly.md"),
          name: "dm-weekly.md",
          kind: "text",
          mimeType: "text/markdown",
          sizeBytes: 128,
          textContent: "# 周报正文"
        };
      }
      return {};
    });

    useHarnessStore.setState({
      executionMode: "cloud",
      authStatus: "authenticated",
      bootstrapControlCenter: vi.fn(async () => {}),
      refreshCloudBotsAndMembers: vi.fn(async () => {}),
      customizeModalOpen: false,
      rightInspectorOpen: true,
      imRightPanelTab: "details",
      currentUser: {
        id: "usr_me",
        email: "zhangsan@test.dev",
        displayName: "张三",
        platformRole: "user",
        status: "active",
        createdAt: "2026-12-01T00:00:00.000Z"
      },
      bots: [
        {
          id: "bot_a_287",
          name: "研发助理",
          instructions: "负责梳理研发进度与版本风险。",
          dmSessionId: dmSessionA.id,
          createdAt: "2026-12-03T09:00:00.000Z",
          updatedAt: "2026-12-03T09:05:00.000Z"
        },
        {
          id: "bot_b_287",
          name: "法务顾问",
          instructions: "负责审核合作协议与隐私合规条款。",
          dmSessionId: dmSessionB.id,
          createdAt: "2026-12-03T09:00:00.000Z",
          updatedAt: "2026-12-03T09:02:00.000Z"
        }
      ],
      orgMembers: [{ userId: "usr_lisi", displayName: "李四" }],
      sessions: [dmSessionA, dmSessionB, grpSession1, grpSession2],
      activeSessionId: null,
      client: {
        call: callSpy,
        subscribe: () => () => {},
        getBaseUrl: () => "http://127.0.0.1:17721"
      } as unknown as ReturnType<typeof useHarnessStore.getState>["client"]
    });

    const origInnerWidth = window.innerWidth;
    Object.defineProperty(window, "innerWidth", {
      configurable: true,
      writable: true,
      value: 1440
    });

    try {
      await act(async () => {
        await useHarnessStore.getState().selectSession(dmSessionA.id, true);
      });
      render(<WorkbenchLayout platformBridge={defaultBridge} />);

      // 1) Bot A 私聊：默认选中「详情」，不自动强弹产物分屏；仅显示头像/名字/职责，无状态/动态/例行任务；点击详情头像不进自定义
      expect(useHarnessStore.getState().activeArtifactId).toBeNull();
      const panelA = screen.getByTestId("im-right-panel");
      expect(within(panelA).getByTestId("im-right-tab-details").getAttribute("aria-selected")).toBe("true");
      expect(within(panelA).queryByTestId("im-right-tab-members")).toBeNull();
      expect(within(panelA).getByTestId("im-detail-name").textContent).toBe("研发助理");
      expect(within(panelA).getByTestId("im-detail-instructions").textContent).toBe("负责梳理研发进度与版本风险。");
      expect(panelA.textContent).not.toMatch(/在线|运行中|记忆|收件箱|动态|例行任务/);
      fireEvent.click(within(panelA).getByTestId("im-detail-bot-avatar"));
      expect(useHarnessStore.getState().customizeModalOpen).toBe(false);

      // 2) 切换到 Bot A「资料库」：包含产物和产出文件，严格剔除 MEMORY.md；点击产物在右侧栏内联预览（不拉起工作台分屏），点击文件打开文件预览弹窗
      fireEvent.click(within(panelA).getByTestId("im-right-tab-library"));
      const libA = within(panelA).getByTestId("im-library-list");
      expect(libA.textContent).toContain("研发发布看板");
      expect(libA.textContent).toContain("dm-weekly.md");
      expect(within(libA).getByText("dm-weekly.md").closest("button")?.querySelector('[data-file-kind="markdown"]')).toBeTruthy();
      expect(libA.textContent).not.toContain("MEMORY.md");

      fireEvent.click(within(libA).getByText("研发发布看板"));
      expect(useHarnessStore.getState().activeArtifactId).toBeNull();
      expect(screen.queryByTestId("artifact-pane-header")).toBeNull();
      expect(within(panelA).getByTestId("im-library-artifact-preview")).toBeTruthy();
      expect(within(panelA).getByTestId("im-library-preview-title").textContent).toBe("研发发布看板");

      fireEvent.click(within(panelA).getByTestId("im-library-preview-back-btn"));
      expect(within(panelA).queryByTestId("im-library-artifact-preview")).toBeNull();

      const libAAfterBack = within(panelA).getByTestId("im-library-list");
      fireEvent.click(within(libAAfterBack).getByText("dm-weekly.md"));
      expect(await within(panelA).findByTestId("im-library-file-preview")).toBeTruthy();
      expect(screen.queryByTestId("file-preview-modal")).toBeNull();
      expect(within(panelA).getByTestId("im-library-preview-title").textContent).toBe("dm-weekly.md");
      fireEvent.click(within(panelA).getByTestId("im-library-preview-back-btn"));
      expect(within(panelA).queryByTestId("im-library-file-preview")).toBeNull();

      const dmDetail = detailsMap[dmSessionA.id]!;
      dmDetail.events.push({
        seq: 3,
        sessionId: dmSessionA.id,
        runId: "run_a1",
        timestamp: "2026-12-03T09:02:00.000Z",
        event: { type: "bot.file.produced", file: dmDetail.libraryFiles![0]! }
      });
      dmDetail.libraryFiles = [];
      fireEvent(window, new Event("focus"));
      await waitFor(() => expect(within(panelA).queryByText("dm-weekly.md")).toBeNull());
      expect(within(panelA).getByText("研发发布看板")).toBeTruthy();

      // 3) 切换到 Bot B 私聊：详情与资料库立即切换且重置回「详情」，不串用 Bot A，且空资料库不出现说明文案
      await act(async () => {
        await useHarnessStore.getState().selectSession(dmSessionB.id, true);
      });
      const panelB = screen.getByTestId("im-right-panel");
      expect(within(panelB).getByTestId("im-right-tab-details").getAttribute("aria-selected")).toBe("true");
      expect(within(panelB).getByTestId("im-detail-name").textContent).toBe("法务顾问");
      expect(within(panelB).getByTestId("im-detail-instructions").textContent).toBe("负责审核合作协议与隐私合规条款。");
      expect(screen.queryByTestId("file-preview-modal")).toBeNull();

      fireEvent.click(within(panelB).getByTestId("im-right-tab-library"));
      const libB = within(panelB).getByTestId("im-library-list");
      expect(within(libB).getByTestId("im-library-empty").textContent).toBe("暂无文件");
      expect(panelB.textContent).not.toContain("显示在这里");

      // 4) 切换到群聊 1：详情仅显示群头像和群名称，绝不把 Bot 职责贴到群上；资料库只显示群文件；切到群聊 2 立即切换不串台
      await act(async () => {
        await useHarnessStore.getState().selectSession(grpSession1.id, true);
      });
      const panelG1 = screen.getByTestId("im-right-panel");
      expect(within(panelG1).getByTestId("im-right-tab-details").getAttribute("aria-selected")).toBe("true");
      expect(within(panelG1).getByTestId("im-right-tab-members")).toBeTruthy();
      expect(within(panelG1).getByTestId("im-detail-group-avatar")).toBeTruthy();
      expect(within(panelG1).getByTestId("im-detail-name").textContent).toBe("版本发布群");
      expect(within(panelG1).queryByTestId("im-detail-instructions")).toBeNull();
      expect(panelG1.textContent).not.toContain("负责梳理研发进度");

      fireEvent.click(within(panelG1).getByTestId("im-right-tab-library"));
      expect(within(panelG1).getByTestId("im-library-list").textContent).toContain("release-checklist.json");
      expect(within(panelG1).getByTestId("im-library-list").textContent).not.toContain("dm-weekly.md");

      fireEvent.click(within(panelG1).getByTestId("im-right-tab-members"));
      const membersG1 = within(panelG1).getByTestId("im-right-panel-members");
      expect(within(membersG1).getByTestId("group-member-row-bot-bot_a_287")).toBeTruthy();
      expect(within(membersG1).getByTestId("group-members-add-toggle-btn")).toBeTruthy();

      await act(async () => {
        await useHarnessStore.getState().selectSession(grpSession2.id, true);
      });
      const panelG2 = screen.getByTestId("im-right-panel");
      expect(within(panelG2).getByTestId("im-right-tab-details").getAttribute("aria-selected")).toBe("true");
      expect(within(panelG2).getByTestId("im-detail-name").textContent).toBe("合同评审群");
      expect(within(panelG2).queryByTestId("im-detail-instructions")).toBeNull();
      fireEvent.click(within(panelG2).getByTestId("im-right-tab-library"));
      expect(within(panelG2).getByTestId("im-library-empty").textContent).toBe("暂无文件");
    } finally {
      Object.defineProperty(window, "innerWidth", {
        configurable: true,
        writable: true,
        value: origInnerWidth
      });
      useHarnessStore.setState({
        client: origClient,
        bootstrapControlCenter: origBootstrap,
        refreshCloudBotsAndMembers: origRefresh,
        filePreviewTarget: null,
        imLibraryPreviewArtifactId: null
      });
    }
  });

  it("renders Super-agent Tasks panel with Chinese state labels, ticket detail drawer, stop/retry actions, and Thread panel replies", async () => {
    const runningCard: BotTicketCard = {
      ticketId: "tkt_run_1",
      botId: "bot_sa",
      botName: "研发助手",
      sessionId: "sess_sa_dm",
      threadRootId: "msg_root_sa",
      title: "排查支付接口超时",
      shortName: "pay-timeout",
      state: "working",
      strength: "explicit",
      canRetry: false,
      preview: "正在拉取慢查询日志",
      createdAt: "2026-12-04T08:00:00.000Z",
      updatedAt: "2026-12-04T08:01:00.000Z"
    };
    const failedCard: BotTicketCard = {
      ticketId: "tkt_fail_2",
      botId: "bot_sa",
      botName: "研发助手",
      sessionId: "sess_sa_dm",
      threadRootId: "msg_root_sa_2",
      title: "同步构建产物",
      shortName: "sync-build",
      state: "person/failed",
      strength: "explicit",
      canRetry: true,
      preview: "网络超时",
      createdAt: "2026-12-04T07:50:00.000Z",
      updatedAt: "2026-12-04T07:55:00.000Z"
    };
    const detailResp: BotTicketDetail = {
      ...runningCard,
      scope: "定位支付接口 99 线延迟抖动根因",
      requestedBy: "张三",
      originTriggerId: "trg_1",
      threads: [{ thread: "chat:sess_sa_dm:msg_root_sa", bound: true }],
      assignments: [
        {
          id: "asg_1",
          state: "running",
          createdAt: "2026-12-04T08:00:05.000Z",
          startedAt: "2026-12-04T08:00:06.000Z",
          report: {
            state: "progress",
            summary: "已收集链路追踪样本",
            at: "2026-12-04T08:01:00.000Z"
          }
        }
      ]
    };
    const rootEnv: HarnessEventEnvelope = {
      seq: 1,
      sessionId: "sess_sa_dm",
      runId: "run_1",
      timestamp: "2026-12-04T08:00:00.000Z",
      event: {
        type: "message.user",
        messageId: "msg_root_sa",
        content: "帮我排查支付接口超时",
        attachments: [],
        sender: { kind: "user", id: "usr_1", name: "张三" },
        threadRootId: "msg_root_sa"
      }
    };
    const replyEnv: HarnessEventEnvelope = {
      seq: 2,
      sessionId: "sess_sa_dm",
      runId: "run_2",
      timestamp: "2026-12-04T08:00:10.000Z",
      event: {
        type: "message.completed",
        messageId: "msg_ack_1",
        content: "收到，我马上排查支付接口超时。",
        sender: { kind: "bot", id: "bot_sa", name: "研发助手" },
        threadRootId: "msg_root_sa",
        ticketId: "tkt_run_1"
      }
    };

    const callSpy = vi.fn(async (method: string) => {
      if (method === "bot.ticket.get") return detailResp;
      if (method === "bot.ticket.stop") {
        return {
          ...runningCard,
          state: "stopped" as const,
          ended: { at: "2026-12-04T08:02:00.000Z", by: "human" as const, outcome: "stopped" as const }
        };
      }
      if (method === "bot.ticket.retry") {
        return { ...failedCard, state: "working/queued" as const, canRetry: false };
      }
      if (method === "session.thread.get") {
        return { rootEvent: rootEnv, events: [rootEnv, replyEnv], tickets: [runningCard] };
      }
      if (method === "session.send") {
        return { runId: "run_reply", accepted: true };
      }
      return {};
    });

    useHarnessStore.setState({
      executionMode: "cloud",
      activeSessionId: "sess_sa_dm",
      sessionTickets: [runningCard, failedCard],
      client: {
        call: callSpy,
        subscribe: () => () => {},
        getBaseUrl: () => "http://127.0.0.1:17721"
      } as unknown as ReturnType<typeof useHarnessStore.getState>["client"]
    });

    render(
      <>
        <BotTasksPanel />
        <ThreadPanel />
      </>
    );

    // 验证中文状态分组与标签（绝不裸露 working/running 或 person/failed）
    const tasksPanel = screen.getByTestId("im-right-panel-tasks");
    expect(within(tasksPanel).getByText("执行中")).toBeTruthy();
    expect(within(tasksPanel).getByText("失败")).toBeTruthy();
    expect(tasksPanel.textContent).not.toContain("working/running");
    expect(tasksPanel.textContent).not.toContain("person/failed");

    // 快捷重试失败工单
    fireEvent.click(screen.getByTestId("bot-ticket-quick-retry-tkt_fail_2"));
    await waitFor(() => {
      expect(callSpy).toHaveBeenCalledWith("bot.ticket.retry", {
        botId: "bot_sa",
        ticketId: "tkt_fail_2"
      });
    });

    // 点开任务详情抽屉并点击「打开话题」
    fireEvent.click(within(screen.getByTestId("bot-ticket-card-tkt_run_1")).getByText("排查支付接口超时"));
    const detailView = await screen.findByTestId("bot-ticket-detail-view");
    expect(detailView.textContent).toContain("定位支付接口 99 线延迟抖动根因");
    expect(detailView.textContent).toContain("已收集链路追踪样本");

    // 停止任务
    fireEvent.click(screen.getByTestId("bot-ticket-stop-btn"));
    await waitFor(() => {
      expect(callSpy).toHaveBeenCalledWith("bot.ticket.stop", {
        botId: "bot_sa",
        ticketId: "tkt_run_1"
      });
    });

    // 打开话题抽屉并发送带 replyToMessageId 的话题回复
    fireEvent.click(screen.getByTestId("bot-ticket-open-thread-btn"));
    const threadPanel = await screen.findByTestId("im-thread-panel");
    expect(within(threadPanel).getByTestId("im-thread-root-message").textContent).toContain(
      "帮我排查支付接口超时"
    );
    expect(within(threadPanel).getByTestId("im-thread-replies").textContent).toContain(
      "收到，我马上排查支付接口超时。"
    );

    const replyInput = screen.getByTestId("im-thread-reply-input") as HTMLTextAreaElement;
    fireEvent.change(replyInput, { target: { value: "重点看一下华东机房节点" } });
    fireEvent.click(screen.getByTestId("im-thread-reply-send-btn"));
    await waitFor(() => {
      expect(callSpy).toHaveBeenCalledWith("session.send", {
        sessionId: "sess_sa_dm",
        content: "重点看一下华东机房节点",
        attachments: [],
        replyToMessageId: "msg_root_sa"
      });
    });
  });

  it("prevents stale bot.ticket.retry HTTP response from overwriting newer SSE completed state", async () => {
    const failedAt = "2026-12-05T08:00:00.000Z";
    const retriedWorkingAt = "2026-12-05T08:01:00.000Z";
    const completedAt = "2026-12-05T08:01:00.000Z";
    const baseTicket: BotTicketCard = {
      ticketId: "tkt_race_1",
      botId: "bot_sa",
      botName: "运维排障助手",
      sessionId: "sess_sa_dm",
      title: "核验发布镜像摘要",
      shortName: "img-digest",
      state: "person/failed",
      strength: "explicit",
      canRetry: true,
      preview: "上次执行失败",
      createdAt: failedAt,
      updatedAt: failedAt
    };

    let resolveRetryRpc!: (card: BotTicketCard) => void;
    const callSpy = vi.fn(async (method: string) => {
      if (method === "bot.ticket.retry") {
        return await new Promise<BotTicketCard>((resolve) => {
          resolveRetryRpc = resolve;
        });
      }
      return {};
    });

    useHarnessStore.setState({
      executionMode: "cloud",
      activeSessionId: "sess_sa_dm",
      lastSeenSeq: 1,
      sessionTickets: [baseTicket],
      selectedTicketDetail: {
        ...baseTicket,
        scope: "核验发布镜像摘要",
        requestedBy: "张三",
        originTriggerId: "trg_race_1",
        assignments: [],
        threads: []
      },
      client: {
        call: callSpy,
        subscribe: () => () => {},
        getBaseUrl: () => "http://127.0.0.1:17721"
      } as unknown as ReturnType<typeof useHarnessStore.getState>["client"]
    });

    const retryPromise = useHarnessStore.getState().retryBotTicket("bot_sa", "tkt_race_1");

    // 模拟 SSE `completed` 事件在同毫秒内先于 HTTP RPC 返回抵达
    useHarnessStore.getState().applyEventEnvelope({
      sessionId: "sess_sa_dm",
      seq: 2,
      runId: "run_sa_race",
      timestamp: completedAt,
      event: {
        type: "bot.ticket.updated",
        ticket: {
          ...baseTicket,
          state: "completed",
          canRetry: false,
          ended: { at: completedAt, by: "executor", outcome: "completed" },
          updatedAt: completedAt
        }
      }
    });

    // 迟到的 RPC 响应携带较早的 working 状态
    resolveRetryRpc({
      ...baseTicket,
      state: "working",
      canRetry: false,
      updatedAt: retriedWorkingAt
    });
    await retryPromise;

    const state = useHarnessStore.getState();
    expect(state.sessionTickets.find((t) => t.ticketId === "tkt_race_1")?.state).toBe("completed");
    expect(state.selectedTicketDetail?.state).toBe("completed");
  });

  it("keeps BotGroupRightPanel 4 tabs single-line with clamped count in both Web and Desktop (#331)", () => {
    const now = "2026-12-03T10:00:00.000Z";
    const groupSession = {
      id: "sess_grp_331",
      title: "发布指挥群",
      kind: "group" as const,
      status: "idle" as const,
      workspaceRoot: "/workspace",
      permissionMode: "auto" as const,
      createdAt: now,
      updatedAt: now,
      lastSeq: 2,
      participants: [
        { type: "bot" as const, id: "bot_1", name: "发布管家" },
        { type: "user" as const, id: "usr_1", name: "张三" }
      ]
    };

    const manyTickets = Array.from({ length: 120 }, (_, i) => ({
      ticketId: `tkt_${i}`,
      botId: "bot_1",
      botName: "发布管家",
      title: `工单 ${i}`,
      shortName: `t-${i}`,
      state: "working" as const,
      createdAt: now,
      updatedAt: now,
      strength: "explicit" as const,
      preview: "处理中",
      canRetry: false
    }));

    useHarnessStore.setState({
      executionMode: "cloud",
      rightInspectorOpen: true,
      activeSessionId: groupSession.id,
      sessions: [groupSession],
      sessionTickets: manyTickets,
      imRightPanelTab: "details"
    });

    const webBridge = createBrowserPlatformBridge({ isDesktop: false });
    const { rerender } = render(
      <ContextMenuProvider>
        <BotGroupRightPanel platformBridge={webBridge} />
      </ContextMenuProvider>
    );

    const webHeader = screen.getByTestId("im-right-panel-header");
    const webTablist = within(webHeader).getByRole("tablist");
    expect(webTablist.className).not.toContain("auto-cols-fr");
    expect(within(webTablist).getByTestId("im-right-tab-tasks-count").textContent).toBe("99+");
    for (const tabId of ["details", "tasks", "library", "members"]) {
      const btn = within(webTablist).getByTestId(`im-right-tab-${tabId}`);
      expect(btn.className).toContain("whitespace-nowrap");
      expect(btn.className).toContain("flex-auto");
    }

    const desktopBridge = createBrowserPlatformBridge({ isDesktop: true });
    rerender(
      <ContextMenuProvider>
        <BotGroupRightPanel platformBridge={desktopBridge} />
      </ContextMenuProvider>
    );
    const desktopHeader = screen.getByTestId("im-right-panel-header");
    // Desktop 端窗口控制区与页签栏分层排布，页签栏独占满宽不被挤压
    expect(desktopHeader.firstElementChild?.querySelector('[data-testid="desktop-window-controls"]')).toBeTruthy();
    expect(within(desktopHeader).getByRole("tablist").className).toContain("w-full");
  });

  it("keeps BotGroupRightPanel mounted alongside ThreadPanel, preserves thread on ticket pill click, and uses IM bubble hierarchy (#330)", async () => {
    const now = "2026-12-03T10:00:00.000Z";
    const groupSession = {
      id: "sess_grp_330",
      title: "值班调度群",
      kind: "group" as const,
      status: "idle" as const,
      workspaceRoot: "/workspace",
      permissionMode: "auto" as const,
      createdAt: now,
      updatedAt: now,
      lastSeq: 5,
      participants: [
        { type: "bot" as const, id: "bot_sa", name: "发布管家" },
        { type: "user" as const, id: "usr_self", name: "张三" }
      ]
    };

    const ticket = {
      ticketId: "tkt_330",
      botId: "bot_sa",
      botName: "发布管家",
      title: "检查线上日志",
      shortName: "check-logs",
      state: "working" as const,
      createdAt: now,
      updatedAt: now,
      threadRootId: "msg_root_330",
      strength: "explicit" as const,
      preview: "排查中",
      canRetry: false
    };

    const rootEnv = {
      seq: 1,
      sessionId: groupSession.id,
      runId: "run_root_330",
      timestamp: now,
      event: {
        type: "message.user" as const,
        messageId: "msg_root_330",
        content: "请查一下发布节点状态",
        attachments: [],
        sender: { kind: "user" as const, id: "usr_self", name: "张三" }
      }
    };
    const botReplyEnv = {
      seq: 2,
      sessionId: groupSession.id,
      runId: "run_bot_330",
      timestamp: now,
      event: {
        type: "message.completed" as const,
        messageId: "msg_bot_330",
        content: "已进入排查队列",
        sender: { kind: "bot" as const, id: "bot_sa", name: "发布管家" },
        threadRootId: "msg_root_330"
      }
    };

    const userFollowUpEnv = {
      seq: 3,
      sessionId: groupSession.id,
      runId: "run_user_330",
      timestamp: now,
      event: {
        type: "message.user" as const,
        messageId: "msg_user_330",
        content: "重点看 502 错误率",
        attachments: [],
        sender: { kind: "user" as const, id: "usr_self", name: "张三" },
        threadRootId: "msg_root_330"
      }
    };

    const callSpy = vi.fn(async (method: string) => {
      if (method === "bot.ticket.get") {
        return {
          ...ticket,
          scope: "排查线上日志",
          requestedBy: "张三",
          originTriggerId: "trg_330",
          threads: [{ thread: `chat:${groupSession.id}:msg_root_330`, bound: true }],
          assignments: [
            {
              id: "asg_330",
              state: "running" as const,
              createdAt: now,
              startedAt: now
            }
          ]
        };
      }
      if (method === "workspace.tree" || method === "session.library") {
        return { files: [], artifacts: [] };
      }
      return {};
    });

    Object.defineProperty(window, "innerWidth", { configurable: true, value: 1440 });
    useHarnessStore.setState({
      client: {
        call: callSpy,
        subscribe: () => () => {},
        getBaseUrl: () => "http://127.0.0.1:17721"
      } as unknown as ReturnType<typeof useHarnessStore.getState>["client"],
      init: vi.fn(async () => {}),
      connected: true,
      executionMode: "cloud",
      authStatus: "authenticated",
      currentUser: {
        id: "usr_self",
        email: "self@example.com",
        displayName: "张三",
        platformRole: "user",
        status: "active",
        createdAt: now
      },
      bots: [
        {
          id: "bot_sa",
          name: "发布管家",
          dmSessionId: "sess_bot_sa_dm",
          avatar: { kind: "preset", presetId: "bot", color: "ocean" },
          createdAt: now,
          updatedAt: now
        }
      ],
      orgMembers: [],
      sessions: [groupSession],
      activeSessionId: groupSession.id,
      messages: [],
      sessionTickets: [ticket],
      rightInspectorOpen: true,
      leftSidebarOpen: true,
      activeThreadRootId: "msg_root_330",
      activeThreadRootEvent: rootEnv,
      activeThreadEvents: [rootEnv, botReplyEnv, userFollowUpEnv],
      activeThreadTickets: [ticket],
      activeThreadLoading: false
    });

    const webBridge = createBrowserPlatformBridge({ isDesktop: false });
    render(<WorkbenchLayout platformBridge={webBridge} />);

    // 1. 打开话题抽屉时，右侧栏保持挂载且同时可见
    const threadPanel = screen.getByTestId("im-thread-panel");
    const rightPanel = screen.getByTestId("im-right-panel");
    expect(threadPanel).toBeTruthy();
    expect(rightPanel).toBeTruthy();

    // 2. 消息展示真实 Bot 头像、真实名称（严禁「助手」兜底）、左右气泡层级及运行中状态
    const repliesEl = within(threadPanel).getByTestId("im-thread-replies");
    expect(repliesEl.textContent).toContain("发布管家");
    expect(repliesEl.textContent).not.toContain("助手");
    expect(repliesEl.querySelector('[data-bot-avatar-preset="bot"]')).toBeTruthy();
    const botBubbleWrapper = repliesEl.querySelector('[data-sender-kind="bot"]');
    const userBubbleWrapper = repliesEl.querySelector('[data-sender-kind="user"]');
    expect(botBubbleWrapper?.className).toContain("items-start");
    expect(userBubbleWrapper?.className).toContain("items-end");
    expect(within(threadPanel).getByTestId("im-thread-running-status").textContent).toContain("发布管家");

    // 3. 输入框设置 fullWidth，不渲染占位引导语
    const threadInput = within(threadPanel).getByTestId("im-thread-reply-input") as HTMLTextAreaElement;
    expect(threadInput.className).toContain("w-full");
    expect(threadInput.getAttribute("placeholder")).toBe("在话题中回复…");

    // 4. 点击任务状态胶囊：右侧栏切到「任务」并请求工单详情，话题抽屉保持打开
    fireEvent.click(within(threadPanel).getByTestId("thread-ticket-pill-tkt_330"));
    await waitFor(() => {
      expect(callSpy).toHaveBeenCalledWith("bot.ticket.get", {
        botId: "bot_sa",
        ticketId: "tkt_330"
      });
    });
    expect(screen.getByTestId("im-thread-panel")).toBeTruthy();
    expect(useHarnessStore.getState().activeThreadRootId).toBe("msg_root_330");
    expect(useHarnessStore.getState().imRightPanelTab).toBe("tasks");
  });

  it("keeps empty BotTasksPanel quiet without count header or empty box (#333)", () => {
    const prevState = useHarnessStore.getState();
    useHarnessStore.setState({
      executionMode: "cloud",
      sessionTickets: [],
      selectedTicketDetail: null,
      refreshSessionTickets: vi.fn(async () => {})
    });

    try {
      const { container } = render(<BotTasksPanel />);
      expect(screen.getByTestId("im-right-panel-tasks")).toBeTruthy();
      expect(container.textContent).not.toContain("暂无任务记录");
      expect(container.textContent).not.toContain("共 0 项任务");
      expect(screen.getByRole("button", { name: "刷新任务" })).toBeTruthy();
    } finally {
      useHarnessStore.setState({ refreshSessionTickets: prevState.refreshSessionTickets });
    }
  });

  it("hides engine keys, raw IDs, empty assignments, and unknown reasons in BotTasksPanel detail (#333, #334)", async () => {
    const prevState = useHarnessStore.getState();
    const openThreadSpy = vi.fn(async () => {});
    const detail: BotTicketDetail = {
      botId: "bot_1",
      botName: "运维助理",
      ticketId: "tick_334",
      shortName: "check-timeout",
      title: "排查线上接口超时",
      scope: "检查网关超时指标并给出结论",
      strength: "explicit",
      preview: "请检查网关指标",
      originTriggerId: "trg_334",
      state: "person/delivery",
      requestedBy: "usr_raw_123456",
      canRetry: true,
      threadRootId: "msg_root_99",
      deliveryError: {
        error: "CHAT_MESSAGE_FAILED: gateway timeout",
        at: "2026-12-04T10:00:00.000Z"
      },
      threads: [
        {
          thread: "chat:sess_1:msg_root_99",
          label: "网关超时排查",
          threadRootId: "msg_root_99"
        },
        {
          thread: "routine:rt_nightly"
        }
      ],
      assignments: [],
      createdAt: "2026-12-04T09:50:00.000Z",
      updatedAt: "2026-12-04T10:00:00.000Z"
    };

    useHarnessStore.setState({
      executionMode: "cloud",
      selectedTicketDetail: detail,
      openThread: openThreadSpy,
      closeTicketDetail: vi.fn(),
      stopBotTicket: vi.fn(async () => {}),
      retryBotTicket: vi.fn(async () => {}),
      unsubscribeBotThread: vi.fn(async () => {})
    });

    try {
      const { container, rerender } = render(<BotTasksPanel />);
      const detailEl = screen.getByTestId("bot-ticket-detail-view");
      expect(detailEl.textContent).toContain("排查线上接口超时");
      expect(detailEl.textContent).toContain("网关超时排查");
      expect(detailEl.textContent).toContain("定时任务");
      expect(detailEl.textContent).not.toContain("chat:sess_1:msg_root_99");
      expect(detailEl.textContent).not.toContain("routine:rt_nightly");
      expect(detailEl.textContent).not.toContain("usr_raw_123456");
      expect(detailEl.textContent).not.toContain("发起人");
      expect(detailEl.textContent).not.toContain("执行记录");
      expect(detailEl.querySelector(".font-code")).toBeNull();

      const openButtons = screen.getAllByRole("button", { name: "打开话题" });
      expect(openButtons.length).toBeGreaterThanOrEqual(2);
      fireEvent.click(openButtons[openButtons.length - 1]!);
      expect(openThreadSpy).toHaveBeenCalledWith("msg_root_99");

      // 验证有姓名和已知/未知结束原因时的呈现
      useHarnessStore.setState({
        selectedTicketDetail: {
          ...detail,
          requestedBy: "张工",
          deliveryError: undefined,
          assignments: [
            {
              id: "asg_1",
              state: "ended",
              endedReason: "humanStop",
              createdAt: "2026-12-04T09:51:00.000Z"
            },
            {
              id: "asg_2",
              state: "ended",
              endedReason: "internalUnknownEngineCode",
              createdAt: "2026-12-04T09:55:00.000Z"
            }
          ]
        }
      });
      rerender(<BotTasksPanel />);
      expect(container.textContent).toContain("发起人：张工");
      expect(container.textContent).toContain("执行记录（2）");
      expect(container.textContent).toContain("结束原因：已由用户停止");
      expect(container.textContent).not.toContain("internalUnknownEngineCode");
    } finally {
      useHarnessStore.setState({
        openThread: prevState.openThread,
        closeTicketDetail: prevState.closeTicketDetail,
        stopBotTicket: prevState.stopBotTicket,
        retryBotTicket: prevState.retryBotTicket,
        unsubscribeBotThread: prevState.unsubscribeBotThread
      });
    }
  });

  it("omits redundant shared isolation explanation in BotGroupRightPanel (#335)", () => {
    const prevState = useHarnessStore.getState();
    const dmSession: SessionSummary = {
      id: "sess_dm_shared",
      title: "团队研发助理",
      kind: "bot_dm",
      botId: "bot_shared_1",
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "",
      lastSeq: 1,
      createdAt: "2026-12-04T09:00:00.000Z",
      updatedAt: "2026-12-04T09:00:00.000Z"
    };
    const sharedDetail: BotDetail = {
      id: "bot_shared_1",
      name: "团队研发助理",
      dmSessionId: dmSession.id,
      instructions: "简明回答问题",
      memoryContent: "",
      isOwner: false,
      avatar: { kind: "preset", presetId: "spark", color: "ocean" },
      createdAt: "2026-12-04T09:00:00.000Z",
      updatedAt: "2026-12-04T09:00:00.000Z"
    };

    useHarnessStore.setState({
      executionMode: "cloud",
      authStatus: "authenticated",
      rightInspectorOpen: true,
      imRightPanelTab: "details",
      sessions: [dmSession],
      activeSessionId: dmSession.id,
      bots: [sharedDetail],
      activeSessionBotProfile: { ...sharedDetail, sessionId: dmSession.id },
      refreshSessionTickets: vi.fn(async () => {})
    });

    try {
      const { container } = render(<BotGroupRightPanel platformBridge={defaultBridge} />);
      expect(screen.getByTestId("im-right-panel")).toBeTruthy();
      expect(screen.queryByTestId("im-detail-shared-privacy-note")).toBeNull();
      expect(container.textContent).not.toContain("此 Bot 已共享给团队成员");
      expect(container.textContent).not.toContain("各对话历史彼此隔离");
    } finally {
      useHarnessStore.setState({
        refreshSessionTickets: prevState.refreshSessionTickets
      });
    }
  });

  it("shows empty state in Bot library and syncs newly produced bot.txt from session.get when opening library (#473)", async () => {
    const prevState = useHarnessStore.getState();
    const dmSession: SessionSummary = {
      id: "sess_bot_473",
      title: "测试助手",
      kind: "bot_dm",
      botId: "bot_473",
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "",
      lastSeq: 2,
      createdAt: "2026-12-08T11:00:00.000Z",
      updatedAt: "2026-12-08T11:05:00.000Z"
    };
    const botDetail: BotDetail = {
      id: "bot_473",
      name: "测试助手",
      dmSessionId: dmSession.id,
      instructions: "负责测试文件写入",
      memoryContent: "",
      isOwner: true,
      avatar: { kind: "preset", presetId: "spark", color: "ocean" },
      createdAt: "2026-12-08T11:00:00.000Z",
      updatedAt: "2026-12-08T11:05:00.000Z"
    };
    let serverLibraryFiles: SessionDetail["libraryFiles"] = [];

    const callSpy = vi.fn(async (method: string, params?: Record<string, unknown>) => {
      if (method === "session.get") {
        return {
          session: dmSession,
          events: [],
          todos: [],
          diffs: [],
          artifacts: [],
          botProfile: {
            id: botDetail.id,
            name: botDetail.name,
            instructions: botDetail.instructions
          },
          libraryFiles: serverLibraryFiles
        };
      }
      if (method === "workspace.previewFile") {
        return {
          path: String(params?.path ?? "/work/write-bot-txt/bot.txt"),
          name: "bot.txt",
          kind: "text",
          mimeType: "text/plain",
          sizeBytes: 7,
          textContent: "bot-ok\n"
        };
      }
      return {};
    });

    useHarnessStore.setState({
      executionMode: "cloud",
      authStatus: "authenticated",
      rightInspectorOpen: true,
      imRightPanelTab: "library",
      sessions: [dmSession],
      activeSessionId: dmSession.id,
      bots: [botDetail],
      activeSessionBotProfile: { ...botDetail, sessionId: dmSession.id },
      artifacts: [],
      sessionLibraryFiles: [],
      sessionLibrarySessionId: dmSession.id,
      imLibraryPreviewArtifactId: null,
      imLibraryPreviewFile: null,
      sessionTickets: [],
      client: {
        call: callSpy,
        subscribe: () => () => {},
        getBaseUrl: () => "http://127.0.0.1:17721"
      } as unknown as ReturnType<typeof useHarnessStore.getState>["client"]
    });

    try {
      render(<BotGroupRightPanel platformBridge={defaultBridge} />);
      // 1. 尚无文件时显示简洁空态「暂无文件」，不再整栏空白
      expect(screen.getByTestId("im-library-empty").textContent).toBe("暂无文件");

      // 2. 任务完成后后端已落库 /work/write-bot-txt/bot.txt，即使实时流未先推到前端，
      //    资料库刷新也能同步补齐并可点击预览文件内容
      serverLibraryFiles = [
        {
          fileId: "file_bot_txt_473",
          path: "/work/write-bot-txt/bot.txt",
          name: "bot.txt",
          category: "file",
          botId: "bot_473",
          mimeType: "text/plain",
          sizeBytes: 7,
          deliveryRole: "final",
          source: "bot_produced",
          createdAt: "2026-12-08T11:06:00.000Z"
        }
      ];
      act(() => {
        useHarnessStore.setState({
          sessionTickets: [
            {
              ticketId: "tkt_473",
              botId: "bot_473",
              botName: "测试助手",
              sessionId: dmSession.id,
              title: "写入 bot.txt",
              shortName: "write-bot-txt",
              state: "person/review",
              strength: "explicit",
              canRetry: false,
              ended: { at: "2026-12-08T11:06:01.000Z", by: "executor", outcome: "completed" },
              preview: "已写入 bot.txt",
              createdAt: "2026-12-08T11:05:30.000Z",
              updatedAt: "2026-12-08T11:06:01.000Z"
            }
          ]
        });
      });

      const fileItem = await screen.findByText("bot.txt");
      expect(screen.queryByTestId("im-library-empty")).toBeNull();
      fireEvent.click(fileItem);
      expect(await screen.findByTestId("im-library-file-preview")).toBeTruthy();
      expect(await screen.findByText("bot-ok")).toBeTruthy();
    } finally {
      useHarnessStore.setState({
        client: prevState.client,
        artifacts: prevState.artifacts,
        sessionLibraryFiles: prevState.sessionLibraryFiles,
        sessionLibrarySessionId: prevState.sessionLibrarySessionId,
        imLibraryPreviewArtifactId: null,
        imLibraryPreviewFile: null,
        sessionTickets: prevState.sessionTickets
      });
    }
  });
});
