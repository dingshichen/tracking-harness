// @vitest-environment happy-dom
import {
  act,
  fireEvent,
  render,
  screen,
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
  BotSummary,
  FileDiffRecord,
  SessionSummary,
  TraceRunSummary
} from "@tracking-harness/protocol";
import { createBrowserPlatformBridge } from "../bridge/platform-bridge.js";
import { WorkbenchLayout } from "../components/WorkbenchLayout.js";
import { useHarnessStore } from "../store/useHarnessStore.js";
import { registerUiWorkbenchHooks } from "./helpers/ui-test-helpers.js";

registerUiWorkbenchHooks();

describe("Issue #421: 工作台右侧查看面统一展开至左侧边栏以外主区域", () => {
  const realRequestFullscreen = HTMLElement.prototype.requestFullscreen;

  afterEach(() => {
    HTMLElement.prototype.requestFullscreen = realRequestFullscreen;
  });

  function setupWorkbenchState(options: { isDesktop: boolean }) {
    const now = new Date().toISOString();
    const sessionA: SessionSummary = {
      id: "sess-expand-a",
      title: "会话 A",
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "/repo",
      lastSeq: 1,
      createdAt: now,
      updatedAt: now
    };
    const sessionB: SessionSummary = {
      id: "sess-expand-b",
      title: "会话 B",
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "/repo",
      lastSeq: 1,
      createdAt: now,
      updatedAt: now
    };
    const artifact: ArtifactRecord = {
      artifactId: "art-421-1",
      title: "架构说明文档",
      kind: "markdown",
      version: 1,
      content: "# 标题\n\n正文内容",
      createdAt: now
    };
    const diff: FileDiffRecord = {
      diffId: "diff-421-1",
      filePath: "src/app.ts",
      additions: 2,
      deletions: 1,
      patch: "@@ -1,2 +1,3 @@\n-old\n+new\n+more",
      timestamp: now
    };
    const traceRun: TraceRunSummary = {
      runId: "run-421-1",
      sessionId: sessionA.id,
      userPromptPreview: "执行测试",
      startedAt: now,
      completedAt: now,
      totalDurationMs: 120,
      activeDurationMs: 120,
      waitDurationMs: 0,
      llmCallCount: 1,
      llmDurationMs: 80,
      toolCallCount: 1,
      toolDurationMs: 40,
      payloadBytes: 0,
      status: "completed",
      traceLevel: "summary"
    };

    const fakeClient = {
      getBaseUrl: () => "http://127.0.0.1:14310",
      getTerminalWsUrl: (sid: string, tid: string) =>
        `ws://127.0.0.1:14310/ws/terminal/${sid}?terminalId=${tid}`,
      sendKeepaliveRpc: vi.fn(),
      call: vi.fn(async (method: string, params?: Record<string, unknown>) => {
        if (method === "session.get") {
          const sid = String(params?.sessionId ?? sessionA.id);
          const sess = sid === sessionB.id ? sessionB : sessionA;
          return {
            session: sess,
            events: [],
            todos: [],
            diffs: sid === sessionA.id ? [diff] : [],
            artifacts: sid === sessionA.id ? [artifact] : []
          };
        }
        if (method === "workspace.previewFile") {
          return {
            path: "/README.md",
            name: "README.md",
            kind: "text",
            mimeType: "text/markdown",
            sizeBytes: 18,
            truncated: false,
            textContent: "# README\n\nHello"
          };
        }
        if (method === "trace.listRuns") {
          return { runs: [traceRun] };
        }
        if (method === "trace.getRun") {
          return { run: traceRun, spans: [] };
        }
        if (method === "terminal.list") {
          return { terminals: [{ id: "term-1", title: "终端 1" }], activeTerminalId: "term-1" };
        }
        return {};
      }),
      subscribe: vi.fn(() => () => {})
    };

    const toggleMaximizeWindow = vi.fn(async () => {});
    const minimizeWindow = vi.fn(async () => {});
    const closeWindow = vi.fn(async () => {});
    const openExternalUrl = vi.fn(async () => {});
    const showToastSpy = vi.fn();
    const requestFullscreenSpy = vi.fn(async () => {});
    HTMLElement.prototype.requestFullscreen = requestFullscreenSpy;

    useHarnessStore.setState({
      client: fakeClient as never,
      init: vi.fn(async () => {}),
      bootstrapControlCenter: vi.fn(async () => {}),
      authStatus: "authenticated",
      executionMode: "local-daemon",
      connected: true,
      leftSidebarOpen: true,
      rightInspectorOpen: true,
      sessions: [sessionA, sessionB],
      activeSessionId: sessionA.id,
      activeSessionStatus: "idle",
      artifacts: [artifact],
      diffs: [diff],
      traceRuns: [traceRun],
      traceSpansByRunId: { [traceRun.runId]: [] },
      selectedTraceRunId: traceRun.runId,
      openPanels: [],
      expandedWorkbenchPane: null,
      activeArtifactId: null,
      activeArtifactFile: null,
      activeDiffId: null,
      filePreviewTarget: null,
      terminalTabsBySession: {
        [sessionA.id]: [{ id: "term-1", title: "终端 1", status: "connected", reconnectNonce: 0 }]
      },
      activeTerminalIdBySession: { [sessionA.id]: "term-1" },
      showToast: showToastSpy
    });

    const bridge = createBrowserPlatformBridge({
      isDesktop: options.isDesktop,
      platform: options.isDesktop ? "windows" : "web",
      toggleMaximizeWindow,
      minimizeWindow,
      closeWindow,
      openExternalUrl
    });

    const view = render(<WorkbenchLayout platformBridge={bridge} />);
    return {
      ...view,
      sessionA,
      sessionB,
      artifact,
      diff,
      showToastSpy,
      toggleMaximizeWindow,
      openExternalUrl,
      requestFullscreenSpy
    };
  }

  function assertCommonExpandedInvariants(options: {
    paneTestIdOrRole: () => HTMLElement;
    paneKey: string;
    isDesktop: boolean;
    requestFullscreenSpy: ReturnType<typeof vi.fn>;
    toggleMaximizeWindow: ReturnType<typeof vi.fn>;
    showToastSpy: ReturnType<typeof vi.fn>;
  }) {
    const stage = screen.getByTestId("workbench-main-stage");
    expect(stage.getAttribute("data-expanded-pane")).toBe(options.paneKey);

    const paneEl = options.paneTestIdOrRole();
    expect(paneEl.getAttribute("data-pane-expanded")).toBe("true");

    // 对话区让出舞台
    const conv = screen.getByTestId("main-conversation-column");
    expect(conv.className.split(/\s+/)).toContain("hidden");

    // 左侧边栏依然可见，且不出现「全屏」「按 Esc 退出」文案
    const leftSidebar = screen.getByLabelText("左侧导航栏");
    expect(leftSidebar.closest(".hidden")).toBeNull();
    expect(document.body.textContent || "").not.toContain("全屏");
    expect(document.body.textContent || "").not.toContain("按 Esc 退出");

    // 不触发浏览器原生全屏或桌面端窗口最大化，也不弹 toast
    expect(options.requestFullscreenSpy).not.toHaveBeenCalled();
    expect(options.toggleMaximizeWindow).not.toHaveBeenCalled();
    expect(options.showToastSpy).not.toHaveBeenCalled();

    if (options.isDesktop) {
      const visibleWindowControls = screen
        .getAllByTestId("desktop-window-controls")
        .filter((el) => !el.closest(".hidden"));
      expect(visibleWindowControls).toHaveLength(1);
    }
  }

  for (const isDesktop of [false, true]) {
    const envLabel = isDesktop ? "Desktop" : "Web";

    it(`[${envLabel}] 支持 browser / trace / diff / terminal / artifact 统一展开、保留顶栏操作、Esc 与切会话退出`, async () => {
      const ctx = setupWorkbenchState({ isDesktop });

      // 1. 内置浏览器：展开、保留地址/刷新/外部打开、在展开态收起与重开左侧栏、顶栏退出
      act(() => {
        useHarnessStore.getState().openBrowserPanel("preview");
      });
      const browserPane = await screen.findByTestId("browser-takeover-pane");
      const addrInput = within(browserPane).getByLabelText("浏览器地址");
      fireEvent.change(addrInput, { target: { value: "http://127.0.0.1:3000" } });
      fireEvent.click(within(browserPane).getByRole("button", { name: "前往" }));

      fireEvent.click(within(browserPane).getByTestId("pane-expand-toggle-browser"));
      assertCommonExpandedInvariants({
        paneTestIdOrRole: () => screen.getByTestId("browser-takeover-pane"),
        paneKey: "browser",
        isDesktop,
        requestFullscreenSpy: ctx.requestFullscreenSpy,
        toggleMaximizeWindow: ctx.toggleMaximizeWindow,
        showToastSpy: ctx.showToastSpy
      });
      expect(within(browserPane).getByLabelText("浏览器地址")).toBeTruthy();
      expect(within(browserPane).getByLabelText("刷新页面")).toBeTruthy();
      const externalBtn = within(browserPane).getByTestId("browser-open-external-btn");
      fireEvent.click(externalBtn);
      expect(ctx.openExternalUrl).toHaveBeenCalledWith("http://127.0.0.1:3000");

      // 展开态下左侧边栏收起与重开仍可用
      fireEvent.click(screen.getByRole("button", { name: "收起左侧导航栏" }));
      expect(screen.queryByLabelText("左侧导航栏")).toBeNull();
      const reopenLeftBtn = await screen.findByTestId("expanded-pane-open-left-sidebar-btn");
      fireEvent.click(reopenLeftBtn);
      expect(screen.getByLabelText("左侧导航栏")).toBeTruthy();

      // 顶栏退出展开
      fireEvent.click(within(browserPane).getByTestId("pane-expand-toggle-browser"));
      expect(screen.getByTestId("workbench-main-stage").getAttribute("data-expanded-pane")).toBeNull();
      expect(screen.getByTestId("main-conversation-column").className.split(/\s+/)).not.toContain("hidden");

      // 2. 执行分析：展开与 Esc 退出
      act(() => {
        void useHarnessStore.getState().openTracePanel();
      });
      const tracePane = await screen.findByTestId("trace-inspector-pane");
      fireEvent.click(within(tracePane).getByTestId("pane-expand-toggle-trace"));
      assertCommonExpandedInvariants({
        paneTestIdOrRole: () => screen.getByTestId("trace-inspector-pane"),
        paneKey: "trace",
        isDesktop,
        requestFullscreenSpy: ctx.requestFullscreenSpy,
        toggleMaximizeWindow: ctx.toggleMaximizeWindow,
        showToastSpy: ctx.showToastSpy
      });
      expect(within(tracePane).getByLabelText("刷新执行分析")).toBeTruthy();

      fireEvent.keyDown(window, { key: "Escape" });
      expect(screen.getByTestId("workbench-main-stage").getAttribute("data-expanded-pane")).toBeNull();

      // 3. Diff 审查：展开、行内批注输入按 Esc 仅取消批注不误退出、再按 Esc 退出展开
      act(() => {
        useHarnessStore.getState().openDiff(ctx.diff.diffId);
      });
      const diffPane = screen.getByRole("region", { name: "Diff 审查" });
      fireEvent.click(within(diffPane).getByTestId("pane-expand-toggle-diff"));
      assertCommonExpandedInvariants({
        paneTestIdOrRole: () => screen.getByRole("region", { name: "Diff 审查" }),
        paneKey: "diff",
        isDesktop,
        requestFullscreenSpy: ctx.requestFullscreenSpy,
        toggleMaximizeWindow: ctx.toggleMaximizeWindow,
        showToastSpy: ctx.showToastSpy
      });
      expect(within(diffPane).getByRole("button", { name: "内联" })).toBeTruthy();
      expect(within(diffPane).getByRole("button", { name: "并排" })).toBeTruthy();

      const diffCodeLine = diffPane.querySelector('[data-diff-line-kind="add"]') as HTMLElement;
      fireEvent.click(diffCodeLine);
      const commentInput = within(diffPane).getByPlaceholderText(/添加第 .* 行的批注/);
      fireEvent.keyDown(commentInput, { key: "Escape" });
      // 行内批注关闭后，面板仍保持展开
      expect(screen.getByTestId("workbench-main-stage").getAttribute("data-expanded-pane")).toBe("diff");
      fireEvent.keyDown(window, { key: "Escape" });
      expect(screen.getByTestId("workbench-main-stage").getAttribute("data-expanded-pane")).toBeNull();

      // 4. 终端：展开后隐藏高度拖拽条，保留新建与清空，退出恢复
      act(() => {
        useHarnessStore.getState().togglePanel("terminal");
      });
      const termPane = await screen.findByRole("region", { name: "终端" });
      expect(within(termPane).getByRole("separator", { name: "调整终端高度" })).toBeTruthy();
      fireEvent.click(within(termPane).getByTestId("pane-expand-toggle-terminal"));
      assertCommonExpandedInvariants({
        paneTestIdOrRole: () => screen.getByRole("region", { name: "终端" }),
        paneKey: "terminal",
        isDesktop,
        requestFullscreenSpy: ctx.requestFullscreenSpy,
        toggleMaximizeWindow: ctx.toggleMaximizeWindow,
        showToastSpy: ctx.showToastSpy
      });
      expect(within(termPane).queryByRole("separator", { name: "调整终端高度" })).toBeNull();
      expect(within(termPane).getByRole("button", { name: "新建终端" })).toBeTruthy();
      expect(within(termPane).getByRole("button", { name: "清空终端" })).toBeTruthy();
      fireEvent.click(within(termPane).getByTestId("pane-expand-toggle-terminal"));
      expect(screen.getByTestId("workbench-main-stage").getAttribute("data-expanded-pane")).toBeNull();

      // 5. 产物预览：展开后切会话自动退出
      act(() => {
        useHarnessStore.getState().openArtifact(ctx.artifact.artifactId);
      });
      const artPane = screen.getByRole("region", { name: "产物预览" });
      fireEvent.click(within(artPane).getByTestId("pane-expand-toggle-artifact"));
      assertCommonExpandedInvariants({
        paneTestIdOrRole: () => screen.getByRole("region", { name: "产物预览" }),
        paneKey: "artifact",
        isDesktop,
        requestFullscreenSpy: ctx.requestFullscreenSpy,
        toggleMaximizeWindow: ctx.toggleMaximizeWindow,
        showToastSpy: ctx.showToastSpy
      });
      expect(within(artPane).getByRole("button", { name: /预览/ })).toBeTruthy();
      expect(within(artPane).getByRole("button", { name: /代码/ })).toBeTruthy();

      await act(async () => {
        await useHarnessStore.getState().selectSession(ctx.sessionB.id, false);
      });
      expect(useHarnessStore.getState().expandedWorkbenchPane).toBeNull();
      expect(screen.getByTestId("workbench-main-stage").getAttribute("data-expanded-pane")).toBeNull();
    });

    it(`[${envLabel}] 文件查看支持从居中模态窗展开到主区域，并可退出回到原查看方式或按 Esc 退出`, async () => {
      const ctx = setupWorkbenchState({ isDesktop });

      act(() => {
        useHarnessStore.getState().openFilePreview({
          path: "/README.md",
          name: "README.md",
          mimeType: "text/markdown",
          sizeBytes: 18,
          initialData: {
            path: "/README.md",
            name: "README.md",
            kind: "text",
            mimeType: "text/markdown",
            sizeBytes: 18,
            truncated: false,
            textContent: "# README\n\nHello"
          }
        });
      });

      // 初始为居中模态窗
      const modalPreview = await screen.findByTestId("file-preview-modal");
      expect(modalPreview.getAttribute("data-pane-expanded")).toBe("false");
      expect(document.querySelector('[data-modal-backdrop="true"]')).toBeTruthy();

      // 点顶栏展开按钮：退出弹窗进入主区域铺满
      fireEvent.click(screen.getByTestId("pane-expand-toggle-file"));
      await waitFor(() => {
        expect(document.querySelector('[data-modal-backdrop="true"]')).toBeNull();
      });
      assertCommonExpandedInvariants({
        paneTestIdOrRole: () => screen.getByTestId("file-preview-modal"),
        paneKey: "file",
        isDesktop,
        requestFullscreenSpy: ctx.requestFullscreenSpy,
        toggleMaximizeWindow: ctx.toggleMaximizeWindow,
        showToastSpy: ctx.showToastSpy
      });
      const expandedHeader = screen.getByTestId("file-preview-expanded-header");
      expect(within(expandedHeader).getByTestId("file-preview-mode-rendered")).toBeTruthy();
      expect(within(expandedHeader).getByTestId("file-preview-mode-source")).toBeTruthy();
      expect(within(expandedHeader).getByLabelText("复制文件内容")).toBeTruthy();
      expect(within(expandedHeader).getByLabelText("复制路径")).toBeTruthy();

      // 顶栏退出：回到原来的居中模态窗查看方式
      fireEvent.click(screen.getByTestId("pane-expand-toggle-file"));
      await waitFor(() => {
        expect(document.querySelector('[data-modal-backdrop="true"]')).toBeTruthy();
      });
      expect(screen.getByTestId("file-preview-modal").getAttribute("data-pane-expanded")).toBe("false");
      expect(ctx.showToastSpy).not.toHaveBeenCalled();

      // 再次展开后按 Esc：同样退出展开回到居中模态窗，不直接关闭文件预览
      fireEvent.click(screen.getByTestId("pane-expand-toggle-file"));
      await waitFor(() => {
        expect(document.querySelector('[data-modal-backdrop="true"]')).toBeNull();
      });
      fireEvent.keyDown(window, { key: "Escape" });
      await waitFor(() => {
        expect(document.querySelector('[data-modal-backdrop="true"]')).toBeTruthy();
      });
      expect(useHarnessStore.getState().filePreviewTarget).not.toBeNull();
      expect(ctx.showToastSpy).not.toHaveBeenCalled();
    });

    it(`[${envLabel}] Bot/群聊资料库预览走同一套展开与退出，且 Esc 只退出展开不关闭预览`, async () => {
      const ctx = setupWorkbenchState({ isDesktop });
      const now = new Date().toISOString();
      const bot: BotSummary = {
        id: "bot-421",
        name: "架构助手",
        instructions: "",
        dmSessionId: "sess-im-421-a",
        createdAt: now,
        updatedAt: now
      };
      const imSessionA: SessionSummary = {
        id: "sess-im-421-a",
        kind: "bot_dm",
        botId: bot.id,
        title: bot.name,
        status: "idle",
        permissionMode: "auto",
        workspaceRoot: "/repo",
        lastSeq: 1,
        createdAt: now,
        updatedAt: now
      };
      const imSessionB: SessionSummary = {
        id: "sess-im-421-b",
        kind: "bot_dm",
        botId: bot.id,
        title: "另一个会话",
        status: "idle",
        permissionMode: "auto",
        workspaceRoot: "/repo",
        lastSeq: 1,
        createdAt: now,
        updatedAt: now
      };

      act(() => {
        useHarnessStore.setState({
          executionMode: "cloud",
          bots: [bot],
          sessions: [imSessionA, imSessionB],
          activeSessionId: imSessionA.id,
          rightInspectorOpen: true,
          imRightPanelTab: "library",
          imLibraryPreviewArtifactId: ctx.artifact.artifactId,
          imLibraryPreviewFile: null
        });
      });

      const imPanel = await screen.findByTestId("im-right-panel");
      expect(screen.getByTestId("im-library-artifact-preview")).toBeTruthy();

      // 点击资料库预览顶栏展开按钮
      fireEvent.click(within(imPanel).getByTestId("pane-expand-toggle-im-library"));
      expect(screen.getByTestId("workbench-main-stage").getAttribute("data-expanded-pane")).toBe(
        "im-library"
      );
      expect(imPanel.getAttribute("data-pane-expanded")).toBe("true");
      expect(screen.queryByTestId("im-right-panel-header")).toBeNull();
      expect(screen.getByRole("main").className.split(/\s+/)).toContain("hidden");
      expect(screen.getByLabelText("左侧导航栏")).toBeTruthy();
      expect(within(imPanel).getByTestId("im-library-preview-back-btn")).toBeTruthy();
      expect(within(imPanel).getByLabelText("复制内容")).toBeTruthy();
      expect(within(imPanel).getByLabelText("导出")).toBeTruthy();
      expect(within(imPanel).getByTestId("im-library-preview-forward-btn")).toBeTruthy();
      expect(ctx.showToastSpy).not.toHaveBeenCalled();

      if (isDesktop) {
        const visibleWindowControls = screen
          .getAllByTestId("desktop-window-controls")
          .filter((el) => !el.closest(".hidden"));
        expect(visibleWindowControls).toHaveLength(1);
      }

      // Esc 仅退出展开，不退回资料库列表
      fireEvent.keyDown(window, { key: "Escape" });
      expect(screen.getByTestId("workbench-main-stage").getAttribute("data-expanded-pane")).toBeNull();
      expect(screen.getByTestId("im-library-artifact-preview")).toBeTruthy();
      expect(screen.getByTestId("im-right-panel-header")).toBeTruthy();

      // 再次展开后切会话自动退出
      fireEvent.click(within(imPanel).getByTestId("pane-expand-toggle-im-library"));
      expect(screen.getByTestId("workbench-main-stage").getAttribute("data-expanded-pane")).toBe(
        "im-library"
      );
      await act(async () => {
        await useHarnessStore.getState().selectSession(imSessionB.id, false);
      });
      expect(useHarnessStore.getState().expandedWorkbenchPane).toBeNull();
      expect(screen.getByTestId("workbench-main-stage").getAttribute("data-expanded-pane")).toBeNull();
    });
  }
});
