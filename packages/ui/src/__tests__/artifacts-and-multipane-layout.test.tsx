// @vitest-environment happy-dom
import fs from "node:fs";
import path from "node:path";
import {
  act,
  cleanup,
  render,
  screen,
  fireEvent,
  waitFor,
  within
} from "@testing-library/react";
import {
  afterEach,
  describe,
  expect,
  it,
  vi
} from "vitest";
import type {
  ArtifactRecord,
  ContextSnapshot,
  HarnessSettings,
  SessionGroup,
  SessionSummary
} from "@tracking-harness/protocol";
import { createBrowserPlatformBridge } from "../bridge/platform-bridge.js";
import { resolveWorkspacePaneLayout, WorkbenchLayout } from "../components/WorkbenchLayout.js";
import { ContextMenuProvider } from "../components/ContextMenu.js";
import { ArtifactsPane } from "../components/ArtifactsPane.js";
import { AppearancePreferencesSection } from "../components/AppearancePreferencesSection.js";
import { ControlCenterProvidersSection } from "../components/ControlCenterSettingsSection.js";
import { SettingsModal } from "../components/Modals.js";
import { OrgShareModal, OrgSharePreviewModal } from "../components/OrgShareModals.js";
import { SettingsMcpSection } from "../components/SettingsMcpPluginsSections.js";
import { useHarnessStore } from "../store/useHarnessStore.js";
import {
  selectCustomSelectOption,
  readCustomSelectOptions,
  REAL_INIT,
  registerUiWorkbenchHooks
} from "./helpers/ui-test-helpers.js";

registerUiWorkbenchHooks();

describe("packages/ui Artifact 跨回合版本递增与切换回溯 (#75)", () => {
  afterEach(() => {
    cleanup();
    useHarnessStore.setState({
      init: REAL_INIT,
      artifacts: [],
      activeArtifactId: null,
      messages: [],
      sessions: [],
      activeSessionId: null
    });
  });

  it("displays distinct v1/v2 badges and switches Preview & Code views between artifact versions (#75)", () => {
    const artV1: ArtifactRecord = {
      artifactId: "art-v1-75",
      title: "Architecture Summary",
      kind: "markdown",
      content: "# System Overview\n\n- Version: first draft content",
      version: 1,
      createdAt: "2026-11-24T01:00:00.000Z"
    };
    const artV2: ArtifactRecord = {
      artifactId: "art-v2-75",
      title: "Architecture Summary",
      kind: "markdown",
      content: "# System Overview\n\n- Version: updated v2 content",
      version: 2,
      createdAt: "2026-11-24T01:05:00.000Z"
    };

    useHarnessStore.setState({
      init: vi.fn(async () => {}),
      connected: true,
      sessions: [
        {
          id: "sess-art-75",
          title: "Artifact Versions",
          status: "idle",
          permissionMode: "auto",
          workspaceRoot: "/repo",
          lastSeq: 4,
          createdAt: "2026-11-24T01:00:00.000Z",
          updatedAt: "2026-11-24T01:05:00.000Z"
        }
      ],
      activeSessionId: "sess-art-75",
      messages: [
        {
          id: "ast-1",
          role: "assistant",
          text: "First artifact ready.",
          toolCalls: [],
          diffs: [],
          artifacts: [artV1],
          createdAt: "2026-11-24T01:00:01.000Z"
        },
        {
          id: "ast-2",
          role: "assistant",
          text: "Second artifact ready.",
          toolCalls: [],
          diffs: [],
          artifacts: [artV2],
          createdAt: "2026-11-24T01:05:01.000Z"
        }
      ],
      artifacts: [artV1, artV2],
      activeArtifactId: artV2.artifactId
    });

    const bridge = createBrowserPlatformBridge({ isDesktop: false, platform: "web" });
    render(<WorkbenchLayout platformBridge={bridge} />);

    // 1. 对话流中两条产物卡片主标题均不带 (vN)，二级标题分别展示版本 v1 与 v2
    const pillButtons = screen.getAllByRole("button", { name: "预览 Architecture Summary" });
    expect(pillButtons).toHaveLength(2);
    expect(
      pillButtons.map((el) => within(el).getByTestId("chat-artifact-card-title").textContent?.trim())
    ).toEqual(["Architecture Summary", "Architecture Summary"]);
    expect(
      pillButtons.map((el) => within(el).getByTestId("chat-artifact-card-subtitle").textContent?.trim())
    ).toEqual(["文档 · v1", "文档 · v2"]);

    // 2. Artifacts 顶栏下拉框默认选中最新版本 v2，且选项互不重复
    const versionSelect = screen.getByLabelText("产物版本") as HTMLButtonElement;
    const optionTexts = readCustomSelectOptions(versionSelect).map((o) => o.text);
    expect(optionTexts).toEqual(["v1", "v2"]);
    expect(versionSelect.getAttribute("data-value")).toBe("art-v2-75");

    const previewBody = screen.getByTestId("artifacts-preview-body");
    expect(previewBody.textContent).toContain("updated v2 content");

    // 3. 切回 v1 后 Preview 与 Code 视图同步切回第 1 版内容
    selectCustomSelectOption(versionSelect, "art-v1-75");
    expect(versionSelect.getAttribute("data-value")).toBe("art-v1-75");
    expect(previewBody.textContent).toContain("first draft content");

    fireEvent.click(screen.getByRole("button", { name: "代码" }));
    expect(previewBody.textContent).toContain("- Version: first draft content");

    // 切回 v2 的 Code 视图也同步更新（切换产物自动重置为 preview 页签 #632）
    selectCustomSelectOption(versionSelect, "art-v2-75");
    fireEvent.click(screen.getByRole("button", { name: "代码" }));
    expect(previewBody.textContent).toContain("- Version: updated v2 content");
  });

  it("disambiguates duplicate version numbers in ArtifactsPane selector if present (#75)", () => {
    const legacyMd: ArtifactRecord = {
      artifactId: "art-dup-1",
      title: "Dual View",
      kind: "markdown",
      content: "# Markdown v1",
      version: 1,
      createdAt: "2026-11-24T01:00:00.000Z"
    };
    const legacyHtml: ArtifactRecord = {
      artifactId: "art-dup-2",
      title: "Dual View",
      kind: "html",
      content: "<div>HTML v1</div>",
      version: 1,
      createdAt: "2026-11-24T01:01:00.000Z"
    };

    useHarnessStore.setState({
      artifacts: [legacyMd, legacyHtml],
      activeArtifactId: legacyHtml.artifactId
    });

    render(<ArtifactsPane />);
    const versionSelect = screen.getByLabelText("产物版本") as HTMLButtonElement;
    const labels = readCustomSelectOptions(versionSelect).map((o) => o.text);
    expect(labels).toEqual(["v1 (文档)", "v1 (网页)"]);
  });
});

describe("packages/ui 多面板 Diff 宽度协调与 1024px 空会话欢迎页防裁切 (#145)", () => {
  afterEach(() => {
    cleanup();
    useHarnessStore.setState({
      init: REAL_INIT,
      activeSessionId: null,
      sessions: [],
      messages: [],
      diffs: [],
      artifacts: [],
      openPanels: [],
      activeArtifactId: null,
      activeDiffId: null,
      sideChatOpen: false,
      leftSidebarOpen: true,
      rightInspectorOpen: true
    });
    vi.restoreAllMocks();
  });

  it("resolveWorkspacePaneLayout 在多面板并发宽度不足时按优先级收敛左侧栏与 FileTreePane (#145 #688)", () => {
    // 1440px 下 Left(264) + Right(308) + Files(288) + Main(420) + Diff(>=260) 需 1540px：
    // 优先收敛左侧导航栏（保留顶栏展开入口），可用主宽升至 1132px >= 968px，保全 Files + Main + Diff 共存
    expect(
      resolveWorkspacePaneLayout({
        viewportWidth: 1440,
        compactWorkspace: false,
        leftSidebarOpen: true,
        rightInspectorOpen: true,
        sideChatOpen: false,
        showFiles: true,
        hasRightSplit: true
      })
    ).toEqual({
      renderLeftSidebarInline: false,
      renderRightInspectorInline: true,
      renderFilesPane: true,
      renderRightSplit: true,
      availableMainWidthPx: 1132
    });

    // 1440px 下切换 SideChat(360) 替代 RightInspector(308) 时，收敛左侧栏后剩 1080px >= 968px，仍保全 Files + Main + Diff + SideChat
    expect(
      resolveWorkspacePaneLayout({
        viewportWidth: 1440,
        compactWorkspace: false,
        leftSidebarOpen: true,
        rightInspectorOpen: true,
        sideChatOpen: true,
        showFiles: true,
        hasRightSplit: true
      })
    ).toEqual({
      renderLeftSidebarInline: false,
      renderRightInspectorInline: false,
      renderFilesPane: true,
      renderRightSplit: true,
      availableMainWidthPx: 1080
    });

    // 1440px 下关闭 Diff（无右侧分屏）时，Left + SideChat + Files(288) + Main(420) 共需 1332px <= 1440px，全部内联共存
    expect(
      resolveWorkspacePaneLayout({
        viewportWidth: 1440,
        compactWorkspace: false,
        leftSidebarOpen: true,
        rightInspectorOpen: true,
        sideChatOpen: true,
        showFiles: true,
        hasRightSplit: false
      })
    ).toEqual({
      renderLeftSidebarInline: true,
      renderRightInspectorInline: false,
      renderFilesPane: true,
      renderRightSplit: false,
      availableMainWidthPx: 816
    });

    // 1440px 下仅开 Left + RightInspector + Diff（无 Files）时，剩 868px >= 680px，无需收敛左侧栏
    expect(
      resolveWorkspacePaneLayout({
        viewportWidth: 1440,
        compactWorkspace: false,
        leftSidebarOpen: true,
        rightInspectorOpen: true,
        sideChatOpen: false,
        showFiles: false,
        hasRightSplit: true
      })
    ).toEqual({
      renderLeftSidebarInline: true,
      renderRightInspectorInline: true,
      renderFilesPane: false,
      renderRightSplit: true,
      availableMainWidthPx: 868
    });

    // 1280px 窄桌面同时开启 Left + SideChat + Files + Diff 时，左侧栏与文件树均自动收敛以保全 Main(420) + Diff(260)
    expect(
      resolveWorkspacePaneLayout({
        viewportWidth: 1280,
        compactWorkspace: false,
        leftSidebarOpen: true,
        rightInspectorOpen: true,
        sideChatOpen: true,
        showFiles: true,
        hasRightSplit: true
      })
    ).toEqual({
      renderLeftSidebarInline: false,
      renderRightInspectorInline: false,
      renderFilesPane: false,
      renderRightSplit: true,
      availableMainWidthPx: 920
    });

    // 1024px 紧凑屏：文件树与右侧主分屏互斥以保障主对话 >= 520px，打开侧边对话覆盖抽屉时自动避让底层右分屏 (#688)
    expect(
      resolveWorkspacePaneLayout({
        viewportWidth: 1024,
        compactWorkspace: true,
        leftSidebarOpen: false,
        rightInspectorOpen: false,
        sideChatOpen: false,
        showFiles: true,
        hasRightSplit: true
      })
    ).toEqual({
      renderLeftSidebarInline: false,
      renderRightInspectorInline: false,
      renderFilesPane: false,
      renderRightSplit: true,
      availableMainWidthPx: 1024
    });

    expect(
      resolveWorkspacePaneLayout({
        viewportWidth: 1024,
        compactWorkspace: true,
        leftSidebarOpen: false,
        rightInspectorOpen: false,
        sideChatOpen: false,
        showFiles: true,
        hasRightSplit: false
      })
    ).toEqual({
      renderLeftSidebarInline: false,
      renderRightInspectorInline: false,
      renderFilesPane: true,
      renderRightSplit: false,
      availableMainWidthPx: 1024
    });

    expect(
      resolveWorkspacePaneLayout({
        viewportWidth: 1024,
        compactWorkspace: true,
        leftSidebarOpen: false,
        rightInspectorOpen: false,
        sideChatOpen: true,
        showFiles: true,
        hasRightSplit: true
      })
    ).toEqual({
      renderLeftSidebarInline: false,
      renderRightInspectorInline: false,
      renderFilesPane: false,
      renderRightSplit: false,
      availableMainWidthPx: 744
    });

    // 1280px 下同时打开 ThreadPanel(340) 与右侧栏(308) 时：自动收敛左侧栏，主列 632px >= 420px 与双侧栏并存 (#330)
    expect(
      resolveWorkspacePaneLayout({
        viewportWidth: 1280,
        compactWorkspace: false,
        leftSidebarOpen: true,
        rightInspectorOpen: true,
        sideChatOpen: false,
        threadOpen: true,
        showFiles: false,
        hasRightSplit: false
      })
    ).toEqual({
      renderLeftSidebarInline: false,
      renderRightInspectorInline: true,
      renderFilesPane: false,
      renderRightSplit: false,
      availableMainWidthPx: 632
    });
  });

  it("1440px 与 1280px Code 模式多面板下 Diff 顶栏保持单行不折字、自动按优先级收敛面板且可按需呼出 (#145)", async () => {
    const originalWidth = window.innerWidth;
    const fakeClient = {
      call: vi.fn(async (method: string) => (method === "workspace.tree" ? [] : {})),
      subscribe: vi.fn(() => () => {})
    };
    const now = new Date().toISOString();

    try {
      Object.defineProperty(window, "innerWidth", { configurable: true, value: 1440 });
      useHarnessStore.setState({
        client: fakeClient as never,
        init: vi.fn(async () => {}),
        connected: true,
        leftSidebarOpen: true,
        rightInspectorOpen: true,
        sideChatOpen: false,
        openPanels: ["files", "terminal", "diff"],
        activeArtifactId: null,
        activeDiffId: "diff-145",
        diffs: [
          {
            diffId: "diff-145",
            filePath: "packages/ui/src/components/DiffReviewerPane.tsx",
            additions: 2,
            deletions: 1,
            patch: "@@ -1 +1 @@\n-old\n+new",
            timestamp: now
          }
        ]
      });

      const bridge = createBrowserPlatformBridge({ isDesktop: false, platform: "web" });
      render(<WorkbenchLayout platformBridge={bridge} />);

      const diffPane = screen.getByLabelText("Diff 审查");
      expect(diffPane.className).toContain("min-w-0");
      expect(diffPane.className).not.toContain("min-w-[340px]");
      // 1440px 同时开 Files + Diff + RightInspector 时优先收敛左侧栏，保全 FileTreePane 与 Diff 共存
      expect(screen.queryByLabelText("左侧导航栏")).toBeNull();
      expect(screen.getByLabelText("文件浏览")).toBeTruthy();

      const filesToggle = screen.getByTitle("打开/关闭文件浏览");
      expect(filesToggle.getAttribute("aria-pressed")).toBe("true");

      // 顶栏仍可按需展开悬浮左侧导航栏并关闭
      fireEvent.click(screen.getByRole("button", { name: "展开左侧导航栏" }));
      expect(screen.getByLabelText("左侧导航栏")).toBeTruthy();
      fireEvent.click(screen.getByRole("button", { name: "关闭紧凑导航栏" }));
      expect(screen.queryByLabelText("左侧导航栏")).toBeNull();

      const titleEl = within(diffPane).getByTestId("diff-pane-title");
      expect(titleEl.textContent).toBe("Diff 审查");
      expect(titleEl.className).toContain("shrink-0");
      expect(titleEl.className).toContain("whitespace-nowrap");

      const modeGroup = within(diffPane).getByRole("group", { name: "Diff 视图模式" });
      expect(modeGroup.className).toContain("shrink-0");
      expect(modeGroup.className).toContain("whitespace-nowrap");

      const inlineBtn = within(diffPane).getByRole("button", { name: "内联" });
      const splitBtn = within(diffPane).getByRole("button", { name: "并排" });
      expect(inlineBtn.className).toContain("shrink-0");
      expect(inlineBtn.className).toContain("whitespace-nowrap");
      expect(splitBtn.className).toContain("shrink-0");
      expect(splitBtn.className).toContain("whitespace-nowrap");

      // 打开侧边对话抽屉时保持 Diff 审查与单行顶栏，不重现被压窄消失
      fireEvent.click(screen.getByTitle("侧边对话"));
      expect(screen.getByLabelText("侧边对话抽屉")).toBeTruthy();
      expect(screen.getByLabelText("Diff 审查")).toBeTruthy();
      expect(within(screen.getByLabelText("Diff 审查")).getByTestId("diff-pane-title")).toBeTruthy();

      // 关闭侧边对话与文件浏览后，左侧导航栏自动恢复内联展示
      fireEvent.click(screen.getByRole("button", { name: "收起侧边对话" }));
      fireEvent.click(screen.getByTitle("打开/关闭文件浏览"));
      expect(screen.queryByLabelText("文件浏览")).toBeNull();
      expect(screen.getByLabelText("左侧导航栏")).toBeTruthy();
      expect(screen.getByLabelText("Diff 审查")).toBeTruthy();

      // 验证更窄视口下当 FileTreePane 被自动收敛时，RightInspector 单击文件按钮一次即可让出 Diff 并恢复文件浏览
      cleanup();
      Object.defineProperty(window, "innerWidth", { configurable: true, value: 1250 });
      useHarnessStore.setState({
        leftSidebarOpen: true,
        rightInspectorOpen: true,
        sideChatOpen: false,
        openPanels: ["files", "diff"]
      });
      render(<WorkbenchLayout platformBridge={bridge} />);
      expect(screen.queryByLabelText("文件浏览")).toBeNull();
      expect(screen.getByLabelText("Diff 审查")).toBeTruthy();

      const narrowFilesToggle = screen.getByTitle("打开/关闭文件浏览");
      expect(narrowFilesToggle.getAttribute("aria-pressed")).toBe("false");
      fireEvent.click(narrowFilesToggle);
      expect(screen.queryByLabelText("Diff 审查")).toBeNull();
      expect(screen.getByLabelText("文件浏览")).toBeTruthy();
      expect(screen.getByTitle("打开/关闭文件浏览").getAttribute("aria-pressed")).toBe("true");
    } finally {
      Object.defineProperty(window, "innerWidth", { configurable: true, value: originalWidth });
    }
  });

  it("空会话欢迎页采用防裁切 my-auto 容器且切回空会话时强制重置 scrollTop 为 0 (#145)", async () => {
    const now = new Date().toISOString();
    const fakeClient = {
      call: vi.fn(async (method: string) => (method === "workspace.tree" ? [] : {})),
      subscribe: vi.fn(() => () => {})
    };
    const prevSession: SessionSummary = {
      id: "sess-prev-145",
      title: "Previous Session",
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "/repo",
      lastSeq: 2,
      createdAt: now,
      updatedAt: now
    };

    useHarnessStore.setState({
      client: fakeClient as never,
      init: vi.fn(async () => {}),
      connected: true,
      sessions: [prevSession],
      activeSessionId: prevSession.id,
      messages: [
        {
          id: "m1-u",
          role: "user",
          text: "Previous prompt",
          toolCalls: [],
          artifacts: [],
          diffs: [],
          createdAt: now
        },
        {
          id: "m1-a",
          role: "assistant",
          text: "Previous response",
          reasoning: "",
          toolCalls: [],
          artifacts: [],
          diffs: [],
          createdAt: now
        }
      ]
    });

    const bridge = createBrowserPlatformBridge({ isDesktop: false, platform: "web" });
    const { container } = render(<WorkbenchLayout platformBridge={bridge} />);

    const mainCol = screen.getByTestId("main-conversation-column");
    const scrollViewport = mainCol.querySelector(".overflow-y-auto") as HTMLElement;
    expect(scrollViewport).toBeTruthy();
    scrollViewport.scrollTop = 240;
    expect(scrollViewport.scrollTop).toBe(240);

    // 切换至新建空会话后，欢迎页应使用 my-auto 防裁切布局且 viewport scrollTop 自动归零
    await act(async () => {
      await useHarnessStore.getState().createNewSession();
    });

    await waitFor(() => {
      expect(screen.getByTestId("empty-session-welcome")).toBeTruthy();
    });

    const welcomeWrapper = screen.getByTestId("empty-session-welcome-wrapper");
    const welcomeRoot = screen.getByTestId("empty-session-welcome");
    expect(welcomeWrapper.className).toContain("my-auto");
    expect(welcomeWrapper.className).not.toContain("justify-center");
    expect(welcomeRoot.className).not.toContain("justify-center");
    expect(welcomeRoot.className).not.toContain("min-h-full");
    expect(screen.getByTestId("empty-session-welcome-icon")).toBeTruthy();
    expect(within(welcomeRoot).getByRole("heading", { name: "今天想一起完成什么？" })).toBeTruthy();
    expect(scrollViewport.scrollTop).toBe(0);
    expect(container.querySelector('[data-draft-new-session="true"]')).toBeTruthy();
  });

  it("configures SessionGroup project instructions and references via sidebar modal and displays group references in RightInspector (#106)", async () => {
    const group: SessionGroup = {
      id: "grp-proj-1",
      name: "架构研究",
      description: "核心协议调研",
      systemInstructions: "先给结论再附依据。",
      references: [{ id: "ref-1", path: "README.md", label: "README.md" }],
      sortOrder: 0,
      createdAt: "2026-11-27T00:00:00.000Z",
      updatedAt: "2026-11-27T00:00:00.000Z"
    };
    const groupedSession: SessionSummary = {
      id: "sess-grp-proj",
      title: "协议梳理",
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "/repo",
      groupId: group.id,
      lastSeq: 1,
      createdAt: "2026-11-27T00:00:00.000Z",
      updatedAt: "2026-11-27T00:00:00.000Z"
    };
    const snapshotWithRefs: ContextSnapshot = {
      usedTokens: 1200,
      totalTokens: 128000,
      usedPercent: 1,
      reservedTokens: 19200,
      reservedPercent: 15,
      allocatedTokens: 20400,
      allocatedPercent: 16,
      freeTokens: 107600,
      freePercent: 84,
      categories: [
        { key: "messages", label: "对话消息", tokens: 400, percent: 0.3, color: "#C96442" },
        { key: "memory_files", label: "记忆文件", tokens: 300, percent: 0.2, color: "#7C8B99" },
        { key: "system_prompt", label: "系统提示词", tokens: 500, percent: 0.4, color: "#8E7CC3" }
      ],
      mcpToolsList: [],
      memoryFilesList: [],
      skillsList: [],
      groupReferencesList: [
        { id: "ref-1", name: "README.md", source: "README.md", tokens: 120 }
      ]
    };

    const call = vi.fn(async (method: string, params?: Record<string, unknown>) => {
      if (method === "sessionGroup.update") {
        const p = params as {
          groupId: string;
          name?: string;
          description?: string;
          systemInstructions?: string;
          references?: SessionGroup["references"];
        };
        return {
          ...group,
          ...(p.name !== undefined ? { name: p.name } : {}),
          ...(p.description !== undefined ? { description: p.description } : {}),
          ...(p.systemInstructions !== undefined ? { systemInstructions: p.systemInstructions } : {}),
          ...(p.references !== undefined ? { references: p.references } : {}),
          updatedAt: "2026-11-27T01:00:00.000Z"
        };
      }
      if (method === "session.get") {
        return {
          session: groupedSession,
          events: [],
          todos: [],
          diffs: [],
          artifacts: [],
          context: snapshotWithRefs
        };
      }
      return {};
    });

    useHarnessStore.setState({
      client: {
        call,
        subscribe: vi.fn(() => () => {}),
        uploadFile: vi.fn(),
        getBaseUrl: () => "http://127.0.0.1:14310"
      } as never,
      init: vi.fn(async () => {}),
      connected: true,
      leftSidebarOpen: true,
      rightInspectorOpen: true,
      sessions: [groupedSession],
      sessionGroups: [group],
      activeSessionId: groupedSession.id,
      contextSnapshot: snapshotWithRefs,
      workspaceTree: [
        { name: "README.md", path: "/README.md", kind: "file" },
        {
          name: "docs",
          path: "/docs",
          kind: "directory",
          children: [{ name: "spec.md", path: "/docs/spec.md", kind: "file" }]
        }
      ]
    });

    const bridge = createBrowserPlatformBridge({ isDesktop: false, platform: "web" });
    render(<WorkbenchLayout platformBridge={bridge} />);

    // 右侧检查器展开上下文板块后展示分组参考资料清单
    expect(screen.getByTestId("group-project-badge-grp-proj-1")).toBeTruthy();
    const rightInspector = screen.getByRole("complementary", { name: "右侧检查器" });
    fireEvent.click(within(rightInspector).getByTestId("inspector-context-toggle"));
    expect(screen.getByText("分组参考资料")).toBeTruthy();
    expect(within(rightInspector).getByText("README.md")).toBeTruthy();

    // 右键分组打开「分组设置（指令与参考资料）」弹窗并修改提交
    const sidebar = screen.getByLabelText("左侧导航栏");
    fireEvent.contextMenu(within(sidebar).getByText("架构研究"), { clientX: 80, clientY: 160 });
    fireEvent.click(
      within(screen.getByRole("menu", { name: "上下文菜单" })).getByText("分组设置（指令与参考资料）")
    );

    const dialogForm = await screen.findByTestId("session-group-dialog-form");
    fireEvent.change(within(dialogForm).getByLabelText("分组专属指令"), {
      target: { value: "必须标注代码文件路径与行号。" }
    });
    selectCustomSelectOption(within(dialogForm).getByLabelText("从工作区选择参考资料"), "docs/spec.md");
    fireEvent.click(within(dialogForm).getByRole("button", { name: "保存配置" }));

    await waitFor(() => {
      expect(call).toHaveBeenCalledWith(
        "sessionGroup.update",
        expect.objectContaining({
          groupId: "grp-proj-1",
          systemInstructions: "必须标注代码文件路径与行号。",
          references: expect.arrayContaining([
            expect.objectContaining({ path: "README.md" }),
            expect.objectContaining({ path: "docs/spec.md" })
          ])
        })
      );
    });
  });

  it("renders OrgShareModal & OrgSharePreviewModal for creating, previewing, revoking and rejecting unauthorized org shares", async () => {
    const now = new Date().toISOString();
    const shareDetail = {
      id: "shr-ui-1",
      orgId: "org-1",
      creatorUserId: "u-1",
      creatorEmail: "alice@acme.test",
      creatorDisplayName: "Alice",
      kind: "session" as const,
      title: "会话快照 A",
      sourceWorkspaceId: "ws-1",
      sourceSessionId: "sess-share-1",
      sourceArtifactId: null,
      status: "active" as const,
      expiresAt: null,
      revokedAt: null,
      viewCount: 2,
      lastViewedAt: now,
      isExpired: false,
      createdAt: now,
      updatedAt: now,
      snapshot: {
        kind: "session" as const,
        sessionTitle: "会话快照 A",
        messages: [
          { id: "m1", role: "user" as const, text: "帮我检查部署脚本", createdAt: now },
          { id: "m2", role: "assistant" as const, text: "已完成检查，状态正常。", createdAt: now }
        ],
        artifacts: []
      }
    };

    const mockCc = {
      getAccessToken: () => "tok-1",
      createOrgShare: vi.fn(async () => shareDetail),
      listOrgShares: vi.fn(async () => [shareDetail]),
      getOrgShare: vi.fn(async (shareId: string) => {
        if (shareId === "shr-denied") {
          throw new Error("仅同组织成员可访问此只读分享。");
        }
        return shareDetail;
      }),
      revokeOrgShare: vi.fn(async () => ({ ...shareDetail, status: "revoked" as const, revokedAt: now }))
    };

    useHarnessStore.setState({
      controlCenterClient: mockCc as never,
      authStatus: "authenticated",
      activeOrg: {
        id: "org-1",
        slug: "acme",
        name: "Acme",
        status: "active",
        defaultPermissionMode: "auto",
        allowedPermissionModes: ["manual", "auto"],
        maxSandboxes: 10,
        maxRunningSandboxes: 5,
        maxRunningSessionSpaces: 5,
        maxRetainedSessionSpaces: 10,
        sessionSpaceRetentionDays: 30,
        sandboxImage: "tracking-harness-sandbox:latest",
        systemInstructionsPrefix: "",
        createdAt: now,
        updatedAt: now
      },
      activeWorkspaceId: "ws-1",
      sessions: [
        {
          id: "sess-share-1",
          title: "部署排查",
          status: "idle",
          permissionMode: "auto",
          workspaceRoot: "/workspace",
          lastSeq: 0,
          createdAt: now,
          updatedAt: now
        }
      ],
      activeSessionId: "sess-share-1",
      messages: [
        {
          id: "m1",
          role: "user",
          text: "帮我检查部署脚本",
          toolCalls: [],
          artifacts: [],
          diffs: [],
          createdAt: now
        }
      ],
      artifacts: [],
      shareModalOpen: true,
      shareModalKind: "session"
    });

    render(
      <>
        <OrgShareModal />
        <OrgSharePreviewModal />
      </>
    );

    await waitFor(() => {
      expect(mockCc.listOrgShares).toHaveBeenCalledTimes(1);
    });

    fireEvent.click(screen.getByTestId("create-org-share-btn"));
    await waitFor(() => {
      expect(mockCc.createOrgShare).toHaveBeenCalledTimes(1);
      expect(screen.getByTestId("created-org-share-banner")).toBeTruthy();
    });

    // 预览只读快照
    await act(async () => {
      await useHarnessStore.getState().openSharedPreview("shr-ui-1");
    });
    await waitFor(() => {
      expect(screen.getByTestId("org-share-preview-content")).toBeTruthy();
      expect(screen.getByText("已完成检查，状态正常。")).toBeTruthy();
    });

    // 跨组织拒绝错误提示渲染
    await act(async () => {
      await useHarnessStore.getState().openSharedPreview("shr-denied");
    });
    await waitFor(() => {
      expect(screen.getByTestId("org-share-preview-error")).toBeTruthy();
      expect(screen.getByText("仅同组织成员可访问此只读分享。")).toBeTruthy();
    });
  });

  it("configures remote MCP OAuth 2.0 metadata without leaking clientSecret locally and executes authorize/refresh/revoke", async () => {
    const now = new Date().toISOString();
    const upsertSpy = vi.fn(async (_server: unknown) => {});
    const mockCc = {
      getAccessToken: () => "tok-oauth",
      listMcpOAuthConnections: vi.fn(async () => []),
      startMcpOAuth: vi.fn(async () => ({
        state: "state_pkce_ui_1234",
        authorizeUrl: "https://auth.example.com/oauth/authorize?state=state_pkce_ui_1234",
        expiresAt: now,
        connection: {
          id: "mcpoa-1",
          orgId: "org-1",
          userId: "u-1",
          mcpServerId: "mcp-notion",
          serverName: "Notion MCP",
          serverUrl: "https://mcp.example.com/mcp",
          authorizationUrl: "https://auth.example.com/oauth/authorize",
          tokenUrl: "https://auth.example.com/oauth/token",
          clientId: "notion-client",
          hasClientSecret: true,
          scopes: ["read"],
          tokenType: "Bearer",
          tokenMasked: null,
          hasAccessToken: false,
          hasRefreshToken: false,
          expiresAt: null,
          status: "pending" as const,
          lastError: null,
          createdAt: now,
          updatedAt: now
        }
      })),
      completeMcpOAuthCallback: vi.fn(async () => ({
        id: "mcpoa-1",
        orgId: "org-1",
        userId: "u-1",
        mcpServerId: "mcp-notion",
        serverName: "Notion MCP",
        serverUrl: "https://mcp.example.com/mcp",
        authorizationUrl: "https://auth.example.com/oauth/authorize",
        tokenUrl: "https://auth.example.com/oauth/token",
        clientId: "notion-client",
        hasClientSecret: true,
        scopes: ["read"],
        tokenType: "Bearer",
        tokenMasked: "mcp_****abcd",
        hasAccessToken: true,
        hasRefreshToken: true,
        expiresAt: now,
        status: "connected" as const,
        lastError: null,
        createdAt: now,
        updatedAt: now
      })),
      refreshMcpOAuthConnection: vi.fn(async () => ({
        id: "mcpoa-1",
        orgId: "org-1",
        userId: "u-1",
        mcpServerId: "mcp-notion",
        serverName: "Notion MCP",
        serverUrl: "https://mcp.example.com/mcp",
        authorizationUrl: "https://auth.example.com/oauth/authorize",
        tokenUrl: "https://auth.example.com/oauth/token",
        clientId: "notion-client",
        hasClientSecret: true,
        scopes: ["read"],
        tokenType: "Bearer",
        tokenMasked: "mcp_****wxyz",
        hasAccessToken: true,
        hasRefreshToken: true,
        expiresAt: now,
        status: "connected" as const,
        lastError: null,
        createdAt: now,
        updatedAt: now
      })),
      revokeMcpOAuthConnection: vi.fn(async () => ({ revoked: true }))
    };

    const existingServer = {
      id: "mcp-notion",
      name: "Notion MCP",
      transport: "streamable_http" as const,
      url: "https://mcp.example.com/mcp",
      enabled: true,
      toolCount: 3,
      oauth: {
        enabled: true,
        authorizationUrl: "https://auth.example.com/oauth/authorize",
        tokenUrl: "https://auth.example.com/oauth/token",
        clientId: "notion-client",
        scopes: ["read"]
      }
    };

    useHarnessStore.setState({
      authStatus: "authenticated",
      controlCenterUrl: "http://127.0.0.1:17721",
      controlCenterClient: mockCc as never,
      upsertMcpServer: upsertSpy as never,
      settings: {
        mcpServers: [existingServer]
      } as unknown as HarnessSettings
    });

    const openSpy = vi.spyOn(window, "open").mockImplementation(() => null);
    try {
      render(<SettingsMcpSection modalOpen={true} />);

      // 发起 OAuth 2.0 授权：携带 openerOrigin 且弹窗参数不含 noopener，同时拦截错误/空 origin 的 postMessage
      fireEvent.click(screen.getByTestId("mcp-oauth-authorize-mcp-notion"));
      await waitFor(() => {
        expect(mockCc.startMcpOAuth).toHaveBeenCalledTimes(1);
        expect(mockCc.startMcpOAuth).toHaveBeenCalledWith(
          expect.objectContaining({
            clientType: "web",
            openerOrigin: window.location.origin
          })
        );
        expect(screen.getByTestId("mcp-oauth-manual-code-mcp-notion")).toBeTruthy();
      });
      expect(openSpy).toHaveBeenCalledTimes(1);
      expect(String(openSpy.mock.calls[0]?.[2] ?? "")).not.toContain("noopener");

      window.dispatchEvent(
        new MessageEvent("message", {
          origin: "https://evil.example.com",
          data: {
            type: "tracking-harness-mcp-oauth-callback",
            state: "state_pkce_ui_1234",
            code: "cb_code_evil"
          }
        })
      );
      window.dispatchEvent(
        new MessageEvent("message", {
          origin: "",
          data: {
            type: "tracking-harness-mcp-oauth-callback",
            state: "state_pkce_ui_1234",
            code: "cb_code_empty"
          }
        })
      );
      expect(mockCc.completeMcpOAuthCallback).not.toHaveBeenCalled();

      // 合法中控 origin 消息完成回调绑定
      window.dispatchEvent(
        new MessageEvent("message", {
          origin: "http://127.0.0.1:17721",
          data: {
            type: "tracking-harness-mcp-oauth-callback",
            state: "state_pkce_ui_1234",
            code: "cb_code_777"
          }
        })
      );
      await waitFor(() => {
        expect(mockCc.completeMcpOAuthCallback).toHaveBeenCalledWith({
          state: "state_pkce_ui_1234",
          code: "cb_code_777"
        });
        expect(screen.getByTestId("mcp-oauth-status-mcp-notion").textContent).toContain("已授权");
      });

      // 刷新与撤销
      fireEvent.click(screen.getByTestId("mcp-oauth-refresh-mcp-notion"));
      await waitFor(() => {
        expect(mockCc.refreshMcpOAuthConnection).toHaveBeenCalledWith("mcp-notion");
      });

      fireEvent.click(screen.getByTestId("mcp-oauth-revoke-mcp-notion"));
      fireEvent.click(screen.getByRole("button", { name: "确认撤销" }));
      await waitFor(() => {
        expect(mockCc.revokeMcpOAuthConnection).toHaveBeenCalledWith("mcp-notion");
        expect(screen.getByTestId("mcp-oauth-status-mcp-notion").textContent).toContain("已撤销");
      });

      // 表单新增远程 MCP + OAuth：填写 Client Secret 时，save payload 中严禁携带 clientSecret
      fireEvent.click(screen.getByRole("button", { name: "添加连接器" }));
      fireEvent.change(screen.getByLabelText("MCP 连接器名称"), {
        target: { value: "Linear Remote" }
      });
      selectCustomSelectOption(screen.getByLabelText("MCP 传输方式"), "streamable_http");
      fireEvent.change(screen.getByLabelText("MCP 服务器 URL"), {
        target: { value: "https://mcp.linear.app/mcp" }
      });
      fireEvent.click(screen.getByTestId("mcp-oauth-enabled-toggle"));
      fireEvent.change(screen.getByTestId("mcp-oauth-auth-url"), {
        target: { value: "https://linear.app/oauth/authorize" }
      });
      fireEvent.change(screen.getByTestId("mcp-oauth-token-url"), {
        target: { value: "https://api.linear.app/oauth/token" }
      });
      fireEvent.change(screen.getByTestId("mcp-oauth-client-id"), {
        target: { value: "linear-client-1" }
      });
      fireEvent.change(screen.getByTestId("mcp-oauth-client-secret"), {
        target: { value: "linear_secret_must_not_persist_locally" }
      });
      fireEvent.click(screen.getByRole("button", { name: "保存连接器" }));

      await waitFor(() => {
        expect(upsertSpy).toHaveBeenCalledTimes(1);
      });
      const savedArg = upsertSpy.mock.calls[0]?.[0] as Record<string, unknown> | undefined;
      expect(JSON.stringify(savedArg)).not.toContain("linear_secret_must_not_persist_locally");
    } finally {
      openSpy.mockRestore();
    }
  });

  it("keeps 30d Org usage badge single-line, aligns Context Compaction header actions, and shows a short denied notification hint (#117, #447)", () => {
    useHarnessStore.setState({
      authStatus: "authenticated",
      controlCenterUrl: "http://127.0.0.1:17721",
      myUsageDashboard: {
        range: "30d",
        from: "2026-10-29",
        to: "2026-11-28",
        totals: {
          requests: 3,
          inputTokens: 1200,
          outputTokens: 300,
          totalTokens: 1500,
          costUsd: 0.12,
          orgTokens: 1500,
          orgCostUsd: 0.12,
          personalByokTokens: 0,
          personalByokCostUsd: 0
        },
        byUser: [],
        byModel: [],
        byWorkspace: [],
        byDay: []
      }
    });

    const { unmount } = render(<ControlCenterProvidersSection />);
    const usagePill = screen.getByTestId("providers-org-usage-pill");
    expect(usagePill.className).toContain("shrink-0");
    expect(usagePill.className).toContain("whitespace-nowrap");
    const headerRow = usagePill.parentElement as HTMLElement;
    expect(headerRow.className).toContain("gap-3");
    const leftBlock = headerRow.firstElementChild as HTMLElement;
    expect(leftBlock.className).toContain("min-w-0");
    expect(leftBlock.className).toContain("flex-1");
    unmount();

    useHarnessStore.setState({
      settingsModalOpen: true,
      settings: {
        autocompactThresholdRatio: 0.82,
        autocompactBufferRatio: 0.15,
        mcpServers: []
      } as unknown as HarnessSettings
    });
    const settingsView = render(<SettingsModal />);
    fireEvent.click(screen.getByTestId("settings-nav-session"));
    const compactionSection = screen.getByTestId("settings-compaction-section");
    const compactionHeader = compactionSection.firstElementChild as HTMLElement;
    expect(compactionHeader.firstElementChild?.className).toContain("min-w-0");
    expect(compactionHeader.firstElementChild?.className).toContain("flex-1");
    expect(compactionHeader.lastElementChild?.className).toContain("shrink-0");
    settingsView.unmount();

    const originalNotification = (globalThis as { Notification?: unknown }).Notification;
    Object.defineProperty(globalThis, "Notification", {
      configurable: true,
      value: { permission: "denied", requestPermission: vi.fn(async () => "denied") }
    });
    try {
      useHarnessStore.setState({
        platformBridge: createBrowserPlatformBridge(),
        notificationsEnabled: true
      });
      render(<AppearancePreferencesSection />);

      expect(screen.queryByTestId("browser-notification-permission-badge")).toBeNull();

      const toggle = screen.getByTestId("setting-notifications-toggle") as HTMLButtonElement;
      expect(toggle.disabled).toBe(true);
      expect(toggle.getAttribute("aria-checked")).toBe("false");
      expect(toggle.style.backgroundColor).toBe("");

      const hint = screen.getByTestId("browser-notification-denied-hint");
      expect(hint.textContent).toContain("浏览器已拦截通知");
      expect(hint.classList).toContain("bg-status-warn-bg");
      expect(hint.classList).toContain("text-status-warn-fg");
      expect(hint.style.backgroundColor).toBe("");
      expect(screen.getByTestId("recheck-notification-permission-btn")).toBeTruthy();
    } finally {
      window.localStorage.removeItem("tracking-harness.notifications.enabled");
      if (originalNotification === undefined) {
        delete (globalThis as { Notification?: unknown }).Notification;
      } else {
        Object.defineProperty(globalThis, "Notification", {
          configurable: true,
          value: originalNotification
        });
      }
    }
  });

  it("defines every CSS custom property referenced across packages/ui/src/components in tokens.css (#155)", () => {
    const tokensPath = path.resolve(__dirname, "../styles/tokens.css");
    const componentsDir = path.resolve(__dirname, "../components");
    const tokensCss = fs.readFileSync(tokensPath, "utf8");
    const definedVars = new Set(
      [...tokensCss.matchAll(/--[a-z0-9-]+(?=\s*:)/gi)].map((match) => match[0])
    );

    const collectFiles = (dir: string): string[] => {
      const files: string[] = [];
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const fullPath = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          files.push(...collectFiles(fullPath));
        } else if (/\.(tsx?|css)$/.test(entry.name)) {
          files.push(fullPath);
        }
      }
      return files;
    };

    const missingRefs: string[] = [];
    for (const file of collectFiles(componentsDir)) {
      const lines = fs.readFileSync(file, "utf8").split(/\r?\n/);
      lines.forEach((line, idx) => {
        for (const match of line.matchAll(/var\((--[a-z0-9-]+)/gi)) {
          const varName = match[1];
          if (varName && !definedVars.has(varName)) {
            missingRefs.push(`${path.relative(componentsDir, file)}:${idx + 1}:${varName}`);
          }
        }
      });
    }

    expect(missingRefs).toEqual([]);
  });

  it("renders ArtifactsPane header as single-row h-11 without wrapping and renders high-contrast OrgShareModal controls (#155)", async () => {
    const now = new Date().toISOString();
    const mockCc = {
      getAccessToken: () => "tok-155",
      listOrgShares: vi.fn(async () => []),
      createOrgShare: vi.fn(),
      getOrgShare: vi.fn(),
      revokeOrgShare: vi.fn()
    };
    const sampleArtifact: ArtifactRecord = {
      artifactId: "art-155",
      title: "Architecture Summary",
      kind: "markdown",
      content: "# System Overview\n\nUsing `harness-core`.",
      version: 1,
      createdAt: now
    };

    useHarnessStore.setState({
      authStatus: "authenticated",
      controlCenterClient: mockCc as never,
      artifacts: [sampleArtifact],
      activeArtifactId: "art-155",
      sessions: [
        {
          id: "sess-155",
          title: "架构评审",
          status: "idle",
          permissionMode: "auto",
          workspaceRoot: "/workspace",
          lastSeq: 0,
          createdAt: now,
          updatedAt: now
        }
      ],
      activeSessionId: "sess-155",
      shareModalOpen: true,
      shareModalKind: "artifact",
      shareTargetArtifactId: "art-155"
    });

    render(
      <>
        <ArtifactsPane />
        <OrgShareModal />
      </>
    );

    const artifactPane = screen.getByLabelText("产物预览");
    expect(artifactPane.className).toContain("@container");

    const artifactHeader = screen.getByTestId("artifact-pane-header");
    expect(artifactHeader.className).toContain("h-11");
    expect(artifactHeader.className).toContain("flex-nowrap");
    expect(artifactHeader.className).not.toContain("flex-wrap");

    const titleEl = screen.getByTestId("artifact-header-title");
    expect(titleEl.parentElement?.className).toContain("min-w-0");
    expect(titleEl.parentElement?.className).toContain("flex-1");
    expect(titleEl.parentElement?.className).not.toContain("min-w-[min(100%,220px)]");
    expect(titleEl.className).toContain("min-w-0");
    expect(titleEl.className).toContain("flex-1");
    expect(titleEl.className).toContain("truncate");
    expect(screen.getByTestId("artifact-share-btn")).toBeTruthy();

    await waitFor(() => {
      expect(mockCc.listOrgShares).toHaveBeenCalledTimes(1);
    });

    const titleInput = screen.getByTestId("org-share-title-input") as HTMLInputElement;
    const expirySelect = screen.getByLabelText("分享有效期") as HTMLSelectElement;
    const createBtn = screen.getByTestId("create-org-share-btn") as HTMLButtonElement;

    expect(titleInput.classList).toContain("border-strong");
    expect(titleInput.style.borderColor).toBe("");
    expect(expirySelect.classList).toContain("border-strong");
    expect(expirySelect.style.borderColor).toBe("");
    expect(createBtn.classList).toContain("bg-accent");
    expect(createBtn.classList).toContain("text-on-solid");
    expect(createBtn.style.color).toBe("");
  });

  it("configures auto-archive policy with validation and reset defaults (#107)", async () => {
    let currentSettings: HarnessSettings = {
      activeModelId: "",
      providers: [],
      models: [],
      mcpServers: [],
      plugins: [],
      disabledSkillIds: [],
      disabledMemoryPaths: [],
      permissionMode: "auto",
      toolPermissionRules: { allow: [], ask: [], deny: [] },
      systemInstructions: "",
      autocompactThresholdRatio: 0.82,
      autocompactBufferRatio: 0.15,
      gateways: [
        {
          id: "local",
          label: "本机",
          type: "local-daemon",
          accountName: "forev",
          url: "http://127.0.0.1:14310"
        }
      ],
      activeGatewayId: "local",
      autoArchivePolicy: { enabled: false, inactiveDays: 30, skipPinned: true }
    };
    const mockClient = {
      call: vi.fn(async (method: string, params?: Record<string, unknown>) => {
        if (method === "settings.update") {
          currentSettings = {
            ...currentSettings,
            autoArchivePolicy: {
              ...currentSettings.autoArchivePolicy!,
              ...((params?.autoArchivePolicy as Record<string, unknown>) ?? {})
            }
          };
          return currentSettings;
        }
        if (method === "session.list") return [];
        if (method === "workspace.env") {
          return { activeRoot: "/workspace", roots: ["/workspace"], platform: "linux", shell: "sh", isGitRepo: false };
        }
        if (method === "context.snapshot") return null;
        return {};
      })
    };

    useHarnessStore.setState({
      client: mockClient as never,
      settings: currentSettings,
      settingsModalOpen: true,
      settingsFocusSection: null
    });

    render(<SettingsModal />);
    fireEvent.click(screen.getByTestId("settings-nav-session"));
    fireEvent.click(screen.getByTestId("settings-auto-archive-toggle"));

    const daysInput = screen.getByTestId("auto-archive-days-input") as HTMLInputElement;
    const enabledToggle = screen.getByTestId("auto-archive-enabled-toggle") as HTMLInputElement;
    const skipPinnedCheckbox = screen.getByTestId("auto-archive-skip-pinned-checkbox") as HTMLInputElement;
    const saveBtn = screen.getByTestId("save-auto-archive-btn") as HTMLButtonElement;
    const resetBtn = screen.getByTestId("reset-auto-archive-btn") as HTMLButtonElement;
    const autoArchiveSection = screen.getByTestId("settings-auto-archive-section");

    expect(resetBtn.textContent).toBe("恢复默认归档");
    expect(autoArchiveSection.textContent).not.toContain("自动移入已归档列表");
    expect(autoArchiveSection.textContent).not.toContain("取消归档后会刷新活跃时间");
    expect(autoArchiveSection.textContent).not.toContain("允许范围");

    fireEvent.change(daysInput, { target: { value: "0" } });
    expect(screen.getByTestId("auto-archive-days-error")).toBeTruthy();
    expect(saveBtn.disabled).toBe(true);

    fireEvent.change(daysInput, { target: { value: "14" } });
    expect(screen.queryByTestId("auto-archive-days-error")).toBeNull();
    fireEvent.click(enabledToggle);
    fireEvent.click(skipPinnedCheckbox);
    expect(saveBtn.disabled).toBe(false);

    fireEvent.click(saveBtn);
    await waitFor(() => {
      expect(mockClient.call).toHaveBeenCalledWith("settings.update", {
        autoArchivePolicy: { enabled: true, inactiveDays: 14, skipPinned: false }
      });
    });
    expect((await screen.findByTestId("auto-archive-feedback")).textContent).toContain("14 天");

    fireEvent.click(resetBtn);
    await waitFor(() => {
      expect(mockClient.call).toHaveBeenCalledWith("settings.update", {
        autoArchivePolicy: { enabled: false, inactiveDays: 30, skipPinned: true }
      });
    });
  });

  it("exports sessions in Markdown/JSON and enforces ephemeral session compliance isolation (#107)", async () => {
    const now = new Date().toISOString();
    const regSession: SessionSummary = {
      id: "sess-reg-107",
      title: "普通持久化会话",
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "/workspace",
      lastSeq: 0,
      createdAt: now,
      updatedAt: now
    };
    const ephSession: SessionSummary = {
      id: "sess-eph-107",
      title: "机密临时会话",
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "/workspace",
      isEphemeral: true,
      lastSeq: 0,
      createdAt: now,
      updatedAt: now
    };

    const origInit = useHarnessStore.getState().init;
    const origCreateObjectUrl = URL.createObjectURL;
    const origRevokeObjectUrl = URL.revokeObjectURL;
    URL.createObjectURL = vi.fn(() => "blob:mock-export");
    URL.revokeObjectURL = vi.fn();

    const mockClient = {
      getBaseUrl: () => "http://127.0.0.1:14310",
      subscribe: () => () => {},
      sendKeepaliveRpc: vi.fn(),
      call: vi.fn(async (method: string, params?: Record<string, unknown>) => {
        if (method === "session.create") return ephSession;
        if (method === "session.get") {
          return {
            session: params?.sessionId === ephSession.id ? ephSession : regSession,
            events: [],
            artifacts: [],
            diffs: [],
            todos: []
          };
        }
        if (method === "session.export") {
          const fmt = params?.format === "json" ? "json" : "markdown";
          return {
            format: fmt,
            fileName: fmt === "json" ? "export.json" : "export.md",
            mimeType: fmt === "json" ? "application/json;charset=utf-8" : "text/markdown;charset=utf-8",
            content: fmt === "json" ? '{"schemaVersion":1}' : "# 中文导出",
            exportedAt: now
          };
        }
        if (method === "session.delete") return { deleted: true, wasEphemeral: true };
        if (method === "session.send") return { runId: "run-eph" };
        if (method === "session.list") return [regSession];
        if (method === "workspace.env") {
          return { activeRoot: "/workspace", roots: ["/workspace"], platform: "linux", shell: "sh", isGitRepo: false };
        }
        if (method === "context.snapshot") return null;
        return {};
      })
    };

    try {
      useHarnessStore.setState({
        client: mockClient as never,
        init: vi.fn(async () => {}),
        connected: true,
        authStatus: "authenticated",
        sessions: [regSession],
        activeSessionId: regSession.id,
        activeEphemeralSession: null,
        pendingSessionIsEphemeral: false
      });

      await useHarnessStore.getState().createNewSession({ isEphemeral: true });
      expect(useHarnessStore.getState().pendingSessionIsEphemeral).toBe(true);

      useHarnessStore.getState().openShareModal("session");
      expect(useHarnessStore.getState().shareModalOpen).toBe(false);
      expect(useHarnessStore.getState().toastMessage?.text).toContain("临时会话禁止组织内分享");

      await useHarnessStore.getState().sendMessage("机密查询内容");
      expect(useHarnessStore.getState().activeSessionId).toBe(ephSession.id);
      expect(useHarnessStore.getState().activeEphemeralSession?.id).toBe(ephSession.id);
      expect(useHarnessStore.getState().sessions.some((s) => s.id === ephSession.id)).toBe(false);

      const storedPrefsRaw = globalThis.localStorage?.getItem("tracking-harness:ui-prefs") ?? "{}";
      expect(storedPrefsRaw).not.toContain(ephSession.id);

      const jsonRes = await useHarnessStore.getState().exportSession(ephSession.id, "json");
      expect(jsonRes?.format).toBe("json");

      const bridge = createBrowserPlatformBridge();
      render(
        <ContextMenuProvider>
          <WorkbenchLayout platformBridge={{ ...bridge, requireControlCenterAuth: false }} />
        </ContextMenuProvider>
      );

      expect(screen.getByTestId("ephemeral-session-badge")).toBeTruthy();
      expect(screen.queryByTestId("header-share-session-btn")).toBeNull();
      expect(document.querySelectorAll(`[data-session-id="${ephSession.id}"]`)).toHaveLength(0);

      fireEvent.click(screen.getByTestId("workbench-export-btn"));
      expect(screen.getByTestId("workbench-export-menu")).toBeTruthy();
      fireEvent.click(screen.getByTestId("export-session-markdown-btn"));
      await waitFor(() => {
        expect(mockClient.call).toHaveBeenCalledWith("session.export", {
          sessionId: ephSession.id,
          format: "markdown"
        });
      });

      fireEvent.click(screen.getByTestId("close-ephemeral-session-btn"));
      await waitFor(() => {
        expect(mockClient.call).toHaveBeenCalledWith("session.delete", {
          sessionId: ephSession.id
        });
      });
    } finally {
      useHarnessStore.setState({ init: origInit });
      URL.createObjectURL = origCreateObjectUrl;
      URL.revokeObjectURL = origRevokeObjectUrl;
    }
  });
});
