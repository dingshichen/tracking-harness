// @vitest-environment happy-dom
import fs from "node:fs";
import path from "node:path";
import React from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  ArtifactRecord,
  HarnessSettings,
  SessionSummary,
  WorkspaceTreeNode
} from "@tracking-harness/protocol";
import { createBrowserPlatformBridge } from "../bridge/platform-bridge.js";
import { AppearancePreferencesSection } from "../components/AppearancePreferencesSection.js";
import { ArtifactsPane } from "../components/ArtifactsPane.js";
import { AutoArchiveSettingsSection } from "../components/AutoArchiveSettingsSection.js";
import { ChatArtifactCard } from "../components/ChatArtifactCard.js";
import { ContextMenuProvider } from "../components/ContextMenu.js";
import { DiffReviewerPane } from "../components/DiffReviewerPane.js";
import { FilePreviewModal } from "../components/FilePreviewModal.js";
import { FileTreePane } from "../components/FileTreePane.js";
import { PermissionSettingsSection } from "../components/PermissionSettingsSection.js";
import { SideChatDrawer } from "../components/SideChatDrawer.js";
import { WorktreeCleanupDialog } from "../components/WorktreeCleanupDialog.js";
import { SettingsModal } from "../components/settings/SettingsModal.js";
import { CompactionSettingsPanel } from "../components/settings/SettingsPanels.js";
import { useHarnessStore } from "../store/useHarnessStore.js";

const tokensCssPath = fs.existsSync(
  path.resolve(process.cwd(), "packages/ui/src/styles/tokens.css")
)
  ? path.resolve(process.cwd(), "packages/ui/src/styles/tokens.css")
  : path.resolve(process.cwd(), "src/styles/tokens.css");
const tokensCss = fs.readFileSync(tokensCssPath, "utf8");

function makeSettings(overrides: Partial<HarnessSettings> = {}): HarnessSettings {
  return {
    activeModelId: "p1::m1",
    providers: [{ id: "p1", name: "Mock", type: "mock", enabled: true, baseUrl: "" }],
    models: [
      {
        id: "p1::m1",
        providerId: "p1",
        provider: "mock",
        model: "m1",
        label: "Mock Model",
        enabled: true,
        reasoningEffort: "high",
        contextWindowTokens: 128_000,
        maxOutputTokens: 16_384,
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
    gateways: [],
    ...overrides
  };
}

const PNG_1X1_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

const originalState = useHarnessStore.getState();

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  useHarnessStore.setState({
    client: originalState.client,
    sessions: [],
    activeSessionId: null,
    activeEphemeralSession: null,
    activeSessionStatus: "idle",
    artifacts: [],
    activeArtifactId: null,
    activeArtifactFile: null,
    diffs: [],
    activeDiffId: null,
    inlineComments: [],
    workspaceTree: [],
    filePreviewTarget: null,
    settings: null,
    settingsModalOpen: false,
    sideChatOpen: false,
    sideChatMessages: [],
    sideChatLoading: false,
    sideChatModelWarning: false,
    platformBridge: null,
    authStatus: "unauthenticated",
    executionMode: "local-daemon",
    appVersion: null,
    appUpdateStatus: "idle",
    availableAppUpdate: null,
    appUpdateError: null,
    appUpdateLastCheckedAt: null,
    getSessionWorktreeStatus: originalState.getSessionWorktreeStatus,
    updateSettings: originalState.updateSettings,
    refreshWorkspaceTree: originalState.refreshWorkspaceTree
  });
});

describe("Issues #693-#702 UX regressions", () => {
  it("#693: WorktreeCleanupDialog uses Switch primitives, drops misleading '安全' on dirty worktree, wraps merge command, and uses explicit destructive label", async () => {
    const session: SessionSummary = {
      id: "sess-wt-693",
      title: "修复高危分支任务",
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "/repo/.worktrees/wt-693",
      worktree: {
        path: "/repo/.worktrees/wt-693",
        branch: "th/feature-very-long-branch-suffix-693",
        repoRoot: "/repo",
        baseBranch: "main"
      },
      lastSeq: 1,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };

    useHarnessStore.setState({
      getSessionWorktreeStatus: vi.fn(async () => ({
        hasWorktree: true,
        path: session.worktree!.path,
        branch: session.worktree!.branch,
        baseBranch: "main",
        existsOnDisk: true,
        dirty: true,
        dirtyCount: 3,
        unmergedCommits: 2,
        mergeCommand: "git -C /repo merge --no-ff th/feature-very-long-branch-suffix-693"
      }))
    });

    render(<WorktreeCleanupDialog session={session} mode="delete" onClose={vi.fn()} />);

    await waitFor(() => {
      expect(screen.getByTestId("worktree-dirty-warning")).toBeTruthy();
    });

    const dialog = screen.getByTestId("worktree-cleanup-dialog");
    // 不得出现原生 <input type="checkbox">
    expect(dialog.querySelectorAll('input[type="checkbox"]')).toHaveLength(0);
    // 存在未提交变更时移除误导性的「安全清理」字样
    expect(dialog.textContent).not.toContain("安全清理");
    expect(dialog.textContent).toContain("同时清理该会话绑定的独立 Git Worktree");
    // 合并命令完整折行展示，不横向裁断
    const mergePre = screen.getByTestId("worktree-merge-command");
    expect(mergePre.className).toContain("whitespace-pre-wrap");
    expect(mergePre.className).toContain("break-all");
    expect(mergePre.textContent).toContain("th/feature-very-long-branch-suffix-693");
    // 破坏性确认按钮明确说明将丢弃变更
    expect(screen.getByTestId("worktree-cleanup-confirm-btn").textContent).toBe("强制删除并丢弃变更");
  });

  it("#694: DiffReviewerPane keeps +/- sigil outside sticky line-number gutter, supports cross-file jump, and gives non-active file comment cards light border & surface", () => {
    const openDiffMock = vi.fn();
    useHarnessStore.setState({
      diffs: [
        {
          diffId: "diff-alpha",
          filePath: "/alpha.ts",
          additions: 1,
          deletions: 0,
          patch: [
            "--- /alpha.ts\tbefore",
            "+++ /alpha.ts\tafter",
            "@@ -1,1 +1,2 @@",
            " const a = 1;",
            "+const b = 2;",
            ""
          ].join("\n"),
          timestamp: new Date().toISOString()
        },
        {
          diffId: "diff-beta",
          filePath: "/beta.md",
          additions: 1,
          deletions: 0,
          patch: [
            "--- /beta.md\tbefore",
            "+++ /beta.md\tafter",
            "@@ -1,0 +1,1 @@",
            "+hello beta",
            ""
          ].join("\n"),
          timestamp: new Date().toISOString()
        }
      ],
      activeDiffId: "diff-alpha",
      openDiff: openDiffMock,
      inlineComments: [
        {
          id: "c-alpha",
          filePath: "/alpha.ts",
          line: 2,
          side: "after",
          comment: "alpha note"
        },
        {
          id: "c-beta",
          filePath: "/beta.md",
          line: 1,
          side: "after",
          comment: "beta cross-file note"
        }
      ]
    });

    render(<DiffReviewerPane />);

    const pane = screen.getByLabelText("Diff 审查");
    const gutters = Array.from(pane.querySelectorAll("[data-diff-gutter]")) as HTMLElement[];
    const sigils = Array.from(pane.querySelectorAll("[data-diff-sigil]")) as HTMLElement[];
    expect(gutters.length).toBeGreaterThan(0);
    expect(sigils.length).toBe(gutters.length);
    // sticky 行号列不包含 +/- 符号，符号随正文滚动
    for (let i = 0; i < gutters.length; i += 1) {
      expect(gutters[i]!.contains(sigils[i]!)).toBe(false);
    }

    // 跨文件非当前文件批注卡带 bg-sidebar 与 border-subtle 轻边界
    const betaCommentCard = pane.querySelector(
      '[data-inline-comment-item][data-comment-file="/beta.md"]'
    ) as HTMLElement;
    expect(betaCommentCard).toBeTruthy();
    expect(betaCommentCard.className).toContain("bg-sidebar");
    expect(betaCommentCard.className).toContain("border-subtle");

    // 点击非当前文件分组头一键切换 Diff
    fireEvent.click(screen.getByTestId("comment-group-switch-file"));
    expect(openDiffMock).toHaveBeenCalledWith("diff-beta");
  });

  it("#695: ArtifactsPane hides preview/code switch for code/json artifacts, removes duplicate CodeBlock copy button, folds header below 480px, and adds divider", () => {
    const codeArtifact: ArtifactRecord = {
      artifactId: "art-py-695",
      title: "Helper Script",
      kind: "code",
      language: "python",
      version: 1,
      content: "def hello():\n    return 'world'\n",
      createdAt: new Date().toISOString()
    };

    let resizeCb: ResizeObserverCallback | null = null;
    const origRO = globalThis.ResizeObserver;
    globalThis.ResizeObserver = class {
      constructor(cb: ResizeObserverCallback) {
        resizeCb = cb;
      }
      observe = vi.fn();
      disconnect = vi.fn();
      unobserve = vi.fn();
    } as unknown as typeof ResizeObserver;

    try {
      useHarnessStore.setState({
        authStatus: "authenticated",
        artifacts: [codeArtifact],
        activeArtifactId: codeArtifact.artifactId
      });

      render(
        <ContextMenuProvider>
          <ArtifactsPane />
        </ContextMenuProvider>
      );

      // 纯代码产物不展示冗余的「预览 / 代码」分段切换
      expect(screen.queryByTestId("artifact-view-mode-toggle")).toBeNull();
      // 收敛为顶栏单一复制入口，代码块内不重复渲染复制按钮
      expect(screen.getByRole("button", { name: "复制产物" })).toBeTruthy();
      expect(screen.queryByRole("button", { name: "复制代码" })).toBeNull();
      // 内容操作与展开/关闭之间存在竖线分组
      expect(screen.getByTestId("artifact-header-divider")).toBeTruthy();

      // 420px 宽（< 480px）自动将转发/保存/分享/导出收纳进更多菜单
      act(() => {
        resizeCb?.(
          [{ contentRect: { width: 420 } } as ResizeObserverEntry],
          {} as ResizeObserver
        );
      });
      expect(screen.getByTestId("artifact-more-actions-btn")).toBeTruthy();
      expect(screen.queryByTestId("artifact-share-btn")).toBeNull();
    } finally {
      globalThis.ResizeObserver = origRO;
    }
  });

  it("#696: Image preview applies semantic checkerboard across all 4 containers, provides zoom + pixel dimensions, and allows download in FilePreviewModal", async () => {
    // 1. tokens.css 注册浅/深双主题棋盘格语义变量与样式类
    expect(tokensCss).toContain("--checkerboard-a");
    expect(tokensCss).toContain("--checkerboard-b");
    expect(tokensCss).toContain(".image-checkerboard");

    const mockClient = {
      call: vi.fn(async (method: string) => {
        if (method === "workspace.previewFile") {
          return {
            path: "/assets/logo.png",
            name: "logo.png",
            kind: "image",
            mimeType: "image/png",
            sizeBytes: 128,
            contentBase64: PNG_1X1_BASE64
          };
        }
        return {};
      }),
      subscribe: vi.fn(() => () => {}),
      uploadFile: vi.fn(),
      getBaseUrl: () => "http://127.0.0.1:14310"
    };

    useHarnessStore.setState({
      client: mockClient as never,
      activeSessionId: "sess-img-696",
      filePreviewTarget: {
        path: "/assets/logo.png",
        name: "logo.png",
        mimeType: "image/png",
        sizeBytes: 128,
        initialData: {
          path: "/assets/logo.png",
          name: "logo.png",
          kind: "image",
          mimeType: "image/png",
          sizeBytes: 128,
          contentBase64: PNG_1X1_BASE64
        }
      }
    });

    render(
      <ContextMenuProvider>
        <FilePreviewModal />
        <ChatArtifactCard
          title="logo.png"
          subtitle="图片 · 128 B"
          iconName="logo.png"
          mimeType="image/png"
          isImage
          imagePath="/assets/logo.png"
          sourceKind="attachment"
          forwardSource={{ kind: "file", path: "/assets/logo.png", name: "logo.png" }}
          onOpenPreview={vi.fn()}
        />
      </ContextMenuProvider>
    );

    // FilePreviewModal 含下载按钮、透明棋盘格、缩放与分辨率读取
    expect(screen.getByTestId("file-preview-download-btn")).toBeTruthy();
    const checkerboard = screen.getByTestId("image-preview-checkerboard");
    expect(checkerboard.className).toContain("image-checkerboard");

    const previewImg = screen.getByTestId("file-preview-image") as HTMLImageElement;
    Object.defineProperty(previewImg, "naturalWidth", { configurable: true, value: 640 });
    Object.defineProperty(previewImg, "naturalHeight", { configurable: true, value: 480 });
    fireEvent.load(previewImg);
    expect(screen.getByTestId("image-preview-dimensions").textContent).toBe("640 × 480");

    expect(screen.getByTestId("image-zoom-level").textContent).toBe("适应");
    fireEvent.click(screen.getByTestId("image-zoom-in-btn"));
    expect(screen.getByTestId("image-zoom-level").textContent).toBe("125%");
    fireEvent.click(screen.getByTestId("image-zoom-actual-btn"));
    expect(screen.getByTestId("image-zoom-level").textContent).toBe("100%");
    fireEvent.click(screen.getByTestId("image-zoom-fit-btn"));
    expect(screen.getByTestId("image-zoom-level").textContent).toBe("适应");

    // ChatArtifactCard 缩略图同样带棋盘格底纹
    await waitFor(() => {
      expect(screen.getByTestId("chat-image-thumbnail-frame").className).toContain("image-checkerboard");
    });
  });

  it("#697: FileTreePane hides internal .tracking-harness & harness.db* by default, supports hidden toggle & filter, shows basename in mini preview, and reinforces selected row contrast", async () => {
    const tree: WorkspaceTreeNode[] = [
      {
        name: ".tracking-harness",
        path: "/.tracking-harness",
        kind: "directory",
        children: [
          { name: "harness.db", path: "/.tracking-harness/harness.db", kind: "file", size: 4096 },
          { name: "harness.db-wal", path: "/.tracking-harness/harness.db-wal", kind: "file", size: 1024 },
          {
            name: "uploads",
            path: "/.tracking-harness/uploads",
            kind: "directory",
            children: [
              { name: "shot-209.png", path: "/.tracking-harness/uploads/shot-209.png", kind: "file", size: 128 }
            ]
          }
        ]
      },
      {
        name: "src",
        path: "/src",
        kind: "directory",
        children: [
          { name: "index.ts", path: "/src/index.ts", kind: "file", size: 512 },
          { name: "shot-209.png", path: "/src/shot-209.png", kind: "file", size: 128 }
        ]
      }
    ];

    useHarnessStore.setState({
      workspaceTree: tree,
      refreshWorkspaceTree: vi.fn(async () => {}),
      client: {
        call: vi.fn(async () => ({
          path: "/src/shot-209.png",
          name: "shot-209.png",
          kind: "image",
          mimeType: "image/png",
          sizeBytes: 128,
          contentBase64: PNG_1X1_BASE64
        })),
        subscribe: vi.fn(() => () => {}),
        uploadFile: vi.fn(),
        getBaseUrl: () => "http://127.0.0.1:14310"
      } as never
    });

    render(
      <ContextMenuProvider>
        <FileTreePane />
      </ContextMenuProvider>
    );

    // 默认隐藏 .tracking-harness 与 harness.db*
    expect(screen.queryByText(".tracking-harness")).toBeNull();
    expect(screen.queryByText("harness.db")).toBeNull();
    expect(screen.getByText("index.ts")).toBeTruthy();

    // 开启「显示隐藏文件」后 .tracking-harness 出现但默认保持折叠，且内部 harness.db* 仍被过滤
    fireEvent.click(screen.getByTestId("file-tree-toggle-hidden-btn"));
    const dotDirBtn = screen.getByText(".tracking-harness").closest("button") as HTMLButtonElement;
    expect(dotDirBtn).toBeTruthy();
    expect(dotDirBtn.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(dotDirBtn);
    expect(screen.queryByText("harness.db")).toBeNull();
    expect(screen.queryByText("harness.db-wal")).toBeNull();
    expect(screen.getByText("uploads")).toBeTruthy();

    // 文件名过滤生效
    fireEvent.change(screen.getByTestId("file-tree-filter-input"), { target: { value: "shot-209" } });
    expect(screen.queryByText("index.ts")).toBeNull();

    // 点击文件：选中行强化左侧指示与字重，底部迷你预览优先展示 basename（完整路径在 title），图片带棋盘格
    const fileBtn = document.querySelector('[data-file-tree-path="/src/shot-209.png"]') as HTMLButtonElement;
    fireEvent.click(fileBtn);
    expect(fileBtn.getAttribute("data-selected")).toBe("true");
    expect(fileBtn.className).toContain("font-semibold");
    expect(fileBtn.className).toContain("shadow-[inset_2px_0_0_var(--accent)]");

    const previewName = await screen.findByTestId("file-tree-preview-filename");
    expect(previewName.textContent).toBe("shot-209.png");
    expect(previewName.getAttribute("title")).toBe("/src/shot-209.png");
    expect((await screen.findByTestId("file-tree-preview-image-frame")).className).toContain("image-checkerboard");
  });

  it("#698: SideChatDrawer disables input & send when no model enabled, unifies '配置模型' guide, shows empty guide, and requires two-step confirm before clearing", () => {
    useHarnessStore.setState({
      sideChatOpen: true,
      sideChatMessages: [],
      sideChatLoading: false,
      settings: makeSettings({ models: [], activeModelId: "" })
    });

    const { rerender } = render(
      <ContextMenuProvider>
        <SideChatDrawer />
      </ContextMenuProvider>
    );

    // 空态居中引导可见
    expect(screen.getByTestId("side-chat-empty-state")).toBeTruthy();
    // 无模型态：样式与主画布统一且文案为「配置模型」，同时禁用输入与发送键
    const guide = screen.getByTestId("side-chat-model-guide");
    expect(guide.className).toContain("bg-sidebar");
    expect(guide.className).not.toContain("bg-accent-soft");
    expect(screen.getByTestId("side-chat-configure-model-btn").textContent).toBe("配置模型");
    expect((screen.getByRole("textbox", { name: "输入侧边追问" }) as HTMLTextAreaElement).disabled).toBe(true);
    expect((screen.getByRole("button", { name: "发送侧边追问" }) as HTMLButtonElement).disabled).toBe(true);

    // 有消息时：清空需两步内联确认，且按钮具备可读对比度类
    act(() => {
      useHarnessStore.setState({
        settings: makeSettings(),
        sideChatMessages: [
          { id: "m1", role: "user", text: "你好" },
          { id: "m2", role: "assistant", text: "你好！" }
        ]
      });
    });
    rerender(
      <ContextMenuProvider>
        <SideChatDrawer />
      </ContextMenuProvider>
    );

    const clearBtn = screen.getByTestId("side-chat-clear-btn");
    expect(clearBtn.className).toContain("text-fg-secondary");
    fireEvent.click(clearBtn);
    // 第一次点击进入确认态，不立即抹除消息
    expect(useHarnessStore.getState().sideChatMessages).toHaveLength(2);
    expect(screen.getByTestId("side-chat-clear-confirm-bar")).toBeTruthy();

    // 点取消恢复，消息仍在
    fireEvent.click(screen.getByTestId("side-chat-cancel-clear-btn"));
    expect(useHarnessStore.getState().sideChatMessages).toHaveLength(2);

    // 再次点击并确认清空
    fireEvent.click(screen.getByTestId("side-chat-clear-btn"));
    fireEvent.click(screen.getByTestId("side-chat-confirm-clear-btn"));
    expect(useHarnessStore.getState().sideChatMessages).toEqual([]);
  });

  it("#699: Settings search empty state keeps all sidebar categories clickable and renders a single clear action without triple repetition", () => {
    useHarnessStore.setState({
      settings: makeSettings(),
      settingsModalOpen: true,
      executionMode: "local-daemon"
    });

    render(<SettingsModal />);
    const dialog = screen.getByRole("dialog", { name: "设置" });
    const searchInput = within(dialog).getByTestId("settings-search-input") as HTMLInputElement;

    fireEvent.change(searchInput, { target: { value: "zzzz-no-such-setting" } });

    // 左栏保留完整分类，不出现「无匹配分类」空态
    expect(within(dialog).queryByTestId("settings-sidebar-empty")).toBeNull();
    expect(within(dialog).getByTestId("settings-nav-appearance")).toBeTruthy();
    expect(within(dialog).getByTestId("settings-nav-permissions")).toBeTruthy();

    // 右侧仅有一处清除按钮（加上输入框内的 ×），不与页头「清除搜索」重复出现
    expect(within(dialog).getAllByTestId("settings-search-reset-btn")).toHaveLength(1);
    expect(within(dialog).queryByText("清除搜索")).toBeNull();
    expect(within(dialog).queryByText(/找到 0 项/)).toBeNull();

    // 直接点击左侧任意分类可清空搜索并跳转
    fireEvent.click(within(dialog).getByTestId("settings-nav-permissions"));
    expect(searchInput.value).toBe("");
    expect(within(dialog).getByTestId("settings-permissions-section")).toBeTruthy();
  });

  it("#700: PermissionSettingsSection uses semantic green for allow badges, flat divide-y layout without nested cards, and bordered interactive '常用工具' toggle", () => {
    useHarnessStore.setState({
      settings: makeSettings({
        toolPermissionRules: {
          allow: ["read_file"],
          ask: [],
          deny: ["execute"]
        }
      })
    });

    render(<PermissionSettingsSection embedded />);

    const allowBucket = screen.getByTestId("tool-rule-bucket-allow");
    const allowBadge = within(allowBucket).getByText("read_file").parentElement as HTMLElement;
    expect(allowBadge.className).toContain("bg-status-success-bg");
    expect(allowBadge.className).toContain("text-status-success-fg");
    expect(allowBadge.className).not.toContain("bg-accent-soft");

    // 扁平分区，不再嵌套 bg-elevated 卡片
    expect(allowBucket.className).not.toContain("bg-elevated");
    expect(allowBucket.parentElement?.className).toContain("divide-y");

    // 常用工具按钮具备边框与可交互背景
    const quickBtn = screen.getByTestId("tool-rule-quick-toggle-allow");
    expect(quickBtn.className).toContain("border");
    expect(quickBtn.className).toContain("bg-elevated");
  });

  it("#701: AutoArchive & Compaction settings use Switch primitives, single-card linear layout with bottom-right actions, and auto-dismissing semantic green feedback", async () => {
    vi.useFakeTimers();
    const updateSettingsMock = vi.fn(async () => {});
    useHarnessStore.setState({
      settingsModalOpen: true,
      settings: makeSettings(),
      updateSettings: updateSettingsMock
    });

    render(
      <div>
        <CompactionSettingsPanel modalOpen />
        <AutoArchiveSettingsSection embedded collapsible expanded />
      </div>
    );

    const archiveSection = screen.getByTestId("settings-auto-archive-section");
    expect(archiveSection.querySelectorAll('input[type="checkbox"]')).toHaveLength(0);
    // 操作栏位于表单卡下方（底部右侧），而非悬浮于卡片上方
    const panel = document.getElementById("settings-auto-archive-panel") as HTMLElement;
    const actionsBar = within(panel).getByTestId("auto-archive-actions-bar");
    expect(actionsBar.previousElementSibling?.className).toContain("divide-y");

    // 触发自动归档保存 -> 绿态提示，而非暖橙红 bg-accent-soft，且 4 秒后自动淡出
    fireEvent.click(screen.getByTestId("auto-archive-enabled-toggle"));
    await act(async () => {
      fireEvent.click(screen.getByTestId("save-auto-archive-btn"));
    });
    const archiveFeedback = screen.getByTestId("auto-archive-feedback");
    expect(archiveFeedback.className).toContain("bg-status-success-bg");
    expect(archiveFeedback.className).not.toContain("bg-accent-soft");

    // 触发压缩策略保存 -> 绿态提示
    fireEvent.change(screen.getByLabelText("自动压缩阈值数值（%）"), { target: { value: "75" } });
    await act(async () => {
      fireEvent.click(screen.getByTestId("save-compaction-settings-btn"));
    });
    const compactionFeedback = screen.getByTestId("compaction-settings-feedback");
    expect(compactionFeedback.className).toContain("bg-status-success-bg");
    expect(compactionFeedback.className).not.toContain("bg-accent-soft");

    // 4 秒后两处成功提示自动消失
    act(() => {
      vi.advanceTimersByTime(4100);
    });
    expect(screen.queryByTestId("auto-archive-feedback")).toBeNull();
    expect(screen.queryByTestId("compaction-settings-feedback")).toBeNull();
  });

  it("#702: AppearancePreferencesSection replaces disabled primary update button when unavailable and unifies font-size & update-mode controls into single-row segmented controls", () => {
    const desktopNoUpdaterBridge = createBrowserPlatformBridge({
      platform: "windows",
      isDesktop: true,
      runtimeMode: "local-daemon",
      appVersion: "0.1.21",
      checkForAppUpdate: undefined
    });
    useHarnessStore.setState({
      platformBridge: desktopNoUpdaterBridge,
      appVersion: "0.1.21",
      appUpdateStatus: "idle"
    });

    render(<AppearancePreferencesSection embedded />);

    // 不可用时不渲染模糊禁用主色按钮，改用清晰次级状态提示
    expect(screen.queryByTestId("setting-check-update-btn")).toBeNull();
    expect(screen.getByTestId("desktop-update-unavailable-hint")).toBeTruthy();

    // 正文字号按钮单行展示，不再换行重复像素值
    const fontSm = screen.getByTestId("font-size-option-sm");
    expect(fontSm.textContent).toBe("小");
    expect(fontSm.className).not.toContain("flex-col");

    // 启动更新模式使用与上方一致的外槽分段器，不再在灰卡里套三张白卡
    const updateRadioGroup = screen.getByRole("radiogroup", { name: "启动更新模式" });
    expect(updateRadioGroup.className).toContain("inline-grid");
    expect(updateRadioGroup.className).toContain("bg-elevated");
    expect(updateRadioGroup.className).toContain("p-1");
  });
});
