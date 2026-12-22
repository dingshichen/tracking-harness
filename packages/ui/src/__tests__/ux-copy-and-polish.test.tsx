// @vitest-environment happy-dom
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
  EnvironmentPreset,
  HarnessSettings,
  SessionGroup,
  SessionSummary,
  SkillSummary
} from "@tracking-harness/protocol";
import { createBrowserPlatformBridge } from "../bridge/platform-bridge.js";
import { WorkbenchLayout } from "../components/WorkbenchLayout.js";
import { PendingInterruptCard } from "../components/ChatThread.js";
import { ContextMenuProvider } from "../components/ContextMenu.js";
import { AppearancePreferencesSection } from "../components/AppearancePreferencesSection.js";
import { ControlCenterProvidersSection } from "../components/ControlCenterSettingsSection.js";
import { LeftSidebar } from "../components/LeftSidebar.js";
import { RightInspector } from "../components/RightInspector.js";
import { OrgShareModal } from "../components/OrgShareModals.js";
import { DiffReviewerPane } from "../components/DiffReviewerPane.js";
import { VncTakeoverViewport } from "../components/VncTakeoverViewport.js";
import { BuiltInBrowserPane } from "../components/BuiltInBrowserPane.js";
import { CustomizeModal } from "../components/Modals.js";
import { InstructionsAndMemoryPanel } from "../components/settings/SettingsPanels.js";
import { useHarnessStore } from "../store/useHarnessStore.js";
import { getTakeoverNextStepHint } from "../utils/labels.js";
import { WorktreePreferencesSection } from "../components/WorktreePreferencesSection.js";
import { ProviderKeySourceField } from "../components/ProviderKeySourceField.js";
import {
  getComposerInputValue,
  registerUiWorkbenchHooks,
  setComposerInputValue
} from "./helpers/ui-test-helpers.js";

registerUiWorkbenchHooks();

describe("Issue #185: 精简工作台常驻控件 tooltip 与重复 Toast", () => {
  it("uses short concise tooltips without explanatory prose and omits worktree draft toast", async () => {
    const prev = useHarnessStore.getState();
    const realActions = {
      init: prev.init,
      createNewSession: prev.createNewSession,
      showToast: prev.showToast
    };
    const createNewSessionSpy = vi.fn(async () => {});
    const showToastSpy = vi.fn();
    const now = new Date().toISOString();

    const wtSession: SessionSummary = {
      id: "sess-wt-185",
      title: "Worktree 会话",
      status: "idle",
      permissionMode: "auto",
      modelId: "m-185",
      workspaceRoot: "/tmp/wt-185",
      worktree: {
        path: "/tmp/wt-185",
        branch: "th/fix-185",
        repoRoot: "/repo"
      },
      lastSeq: 1,
      createdAt: now,
      updatedAt: now
    };

    try {
      useHarnessStore.setState({
        init: vi.fn(async () => {}),
        createNewSession: createNewSessionSpy,
        showToast: showToastSpy,
        authStatus: "authenticated",
        connected: true,
        leftSidebarOpen: true,
        rightInspectorOpen: false,
        activeSessionId: null,
        activeEphemeralSession: null,
        pendingSessionUseWorktree: false,
        sessions: [wtSession],
        settings: {
          activeModelId: "m-185",
          permissionMode: "auto",
          providers: [
            {
              id: "p-185",
              name: "OpenAI",
              type: "openai",
              enabled: true
            }
          ],
          models: [
            {
              id: "m-185",
              providerId: "p-185",
              provider: "openai",
              model: "gpt-4o",
              label: "GPT-4o",
              enabled: true,
              supportsReasoning: true,
              reasoningEffort: "medium",
              contextWindowTokens: 128_000,
              maxOutputTokens: 16_384,
              temperature: 0.2,
              fallbackModels: []
            }
          ],
          systemInstructions: "",
          autocompactThresholdRatio: 0.82,
          autocompactBufferRatio: 0.15,
          mcpServers: [],
          plugins: [],
          disabledSkillIds: [],
          disabledMemoryPaths: [],
          activeGatewayId: "local-daemon",
          gateways: []
        },
        environment: {
          hostLabel: "This computer",
          mode: "local",
          platform: "win32",
          workspaceRoots: ["/repo"],
          activeRoot: "/repo",
          isGitRepo: true,
          gitRepoRoot: "/repo",
          gitBranch: "main",
          vncAvailable: false
        }
      });

      const bridge = createBrowserPlatformBridge({ isDesktop: false, platform: "web" });
      render(<WorkbenchLayout platformBridge={bridge} />);

      const ephemeralBtn = screen.getByTestId("sidebar-new-ephemeral-session-btn");
      expect(ephemeralBtn.getAttribute("aria-label")).toBe("新建临时会话");
      expect(ephemeralBtn.getAttribute("title")).toBe("新建临时会话");

      const worktreeNewBtn = screen.getByTestId("sidebar-new-worktree-session-btn");
      expect(worktreeNewBtn.getAttribute("aria-label")).toBe("新建 Worktree 对话");
      expect(worktreeNewBtn.getAttribute("title")).toBe("新建 Worktree 对话");
      fireEvent.click(worktreeNewBtn);
      expect(createNewSessionSpy).toHaveBeenCalledWith({ useWorktree: true });
      expect(showToastSpy).not.toHaveBeenCalledWith("已开启独立 Git Worktree 草稿会话");

      const draftWorktreeToggle = screen.getByTestId("composer-worktree-toggle");
      expect(draftWorktreeToggle.getAttribute("title")).toBeNull();

      const reasoningSelect = screen.getByTestId("session-reasoning-select");
      expect(reasoningSelect.getAttribute("aria-label")).toBe("会话推理深度");
      expect(reasoningSelect.getAttribute("title")).toBeNull();

      // 切换到已有 Worktree 会话：title 仅展示分支名，不展示路径与教学句；分享按钮 title 为「分享」
      await act(async () => {
        useHarnessStore.setState({ activeSessionId: wtSession.id });
      });
      const activeWorktreeToggle = screen.getByTestId("composer-worktree-toggle");
      expect(activeWorktreeToggle.getAttribute("title")).toBe("th/fix-185");
      expect(screen.getByTestId("header-share-session-btn").getAttribute("title")).toBe("分享");
      expect(screen.getByTestId("workbench-export-btn").getAttribute("title")).toBe("导出");

      // 切换到临时会话：结束按钮 title 为「结束临时会话」
      await act(async () => {
        useHarnessStore.setState({
          activeSessionId: null,
          activeEphemeralSession: {
            id: "ephem-185",
            title: "临时会话",
            status: "idle",
            permissionMode: "auto",
            modelId: "m-185",
            workspaceRoot: "/repo",
            lastSeq: 1,
            createdAt: now,
            updatedAt: now,
            isEphemeral: true
          }
        });
      });
      expect(screen.getByTestId("close-ephemeral-session-btn").getAttribute("title")).toBe("退出临时会话");
    } finally {
      useHarnessStore.setState(realActions);
    }
  });
});

describe("Issue #186: 精简空会话欢迎区、临时会话横幅与设置说明文案", () => {
  it("keeps empty welcome concise without @/+ tutorial, trims ephemeral banner, and omits settings mechanism prose", async () => {
    const prev = useHarnessStore.getState();
    const realInit = prev.init;
    const now = new Date().toISOString();

    try {
      useHarnessStore.setState({
        init: vi.fn(async () => {}),
        authStatus: "authenticated",
        connected: true,
        leftSidebarOpen: false,
        rightInspectorOpen: false,
        activeSessionId: null,
        activeEphemeralSession: null,
        pendingSessionIsEphemeral: false,
        settings: {
          activeModelId: "m-186",
          permissionMode: "auto",
          providers: [
            {
              id: "p-186",
              name: "OpenAI",
              type: "openai",
              enabled: true
            }
          ],
          models: [
            {
              id: "m-186",
              providerId: "p-186",
              provider: "openai",
              model: "gpt-4o",
              label: "GPT-4o",
              enabled: true,
              supportsReasoning: true,
              reasoningEffort: "medium",
              contextWindowTokens: 128_000,
              maxOutputTokens: 16_384,
              temperature: 0.2,
              fallbackModels: []
            }
          ],
          systemInstructions: "",
          autocompactThresholdRatio: 0.82,
          autocompactBufferRatio: 0.15,
          mcpServers: [],
          plugins: [],
          disabledSkillIds: [],
          disabledMemoryPaths: [],
          activeGatewayId: "local-daemon",
          gateways: []
        }
      });

      const bridge = createBrowserPlatformBridge({ isDesktop: false, platform: "web" });
      render(<WorkbenchLayout platformBridge={bridge} />);

      const welcome = screen.getByTestId("empty-session-welcome");
      expect(within(welcome).getByRole("heading", { name: "今天想一起完成什么？" })).toBeTruthy();
      expect(welcome.textContent).not.toContain("可以直接提出问题");
      expect(welcome.textContent).not.toContain("输入 @");

      // 切换为临时会话草稿态
      await act(async () => {
        useHarnessStore.setState({
          pendingSessionIsEphemeral: true,
          activeEphemeralSession: {
            id: "ephem-186",
            title: "临时会话",
            status: "idle",
            permissionMode: "auto",
            modelId: "m-186",
            workspaceRoot: "/repo",
            lastSeq: 0,
            createdAt: now,
            updatedAt: now,
            isEphemeral: true
          }
        });
      });

      // #691: 移除欢迎区重复的宽大临时会话横幅，顶栏保留唯一语义标识与一致的「退出临时会话」按钮
      expect(screen.queryByTestId("ephemeral-session-welcome-banner")).toBeNull();
      expect(screen.getByTestId("ephemeral-session-badge").textContent).toBe("临时会话");
      expect(screen.getByTestId("close-ephemeral-session-btn").textContent).toBe("退出临时会话");
      expect(screen.queryByTestId("workbench-header-title")).toBeNull();
      expect(welcome.textContent).not.toContain("不会写入历史记录");
      expect(welcome.textContent).not.toContain("全文索引");
      expect(welcome.textContent).not.toContain("配额与审计管控");

      cleanup();
      render(<InstructionsAndMemoryPanel modalOpen={true} />);
      const instrPanel = screen.getByTestId("settings-instructions-panel");
      expect(instrPanel.textContent).toContain("自定义系统指令");
      expect(instrPanel.textContent).not.toContain("将在新对话与助手执行时持续生效");
    } finally {
      useHarnessStore.setState({ init: realInit });
    }
  });
});

describe("P1 UX 文案克制与状态精简回归 (#195 #196 #201 #202 #203 #204 #206)", () => {
  const initialStoreSnapshotUx = useHarnessStore.getState();

  afterEach(() => {
    cleanup();
    useHarnessStore.setState(initialStoreSnapshotUx, true);
  });

  it("getTakeoverNextStepHint 仅返回简短原因，不重复按钮教学文案 (#201 #399)", () => {
    for (const reason of ["captcha", "login", "mfa", "manual"] as const) {
      const hint = getTakeoverNextStepHint(reason, "browser");
      expect(hint.length).toBeGreaterThan(0);
      expect(hint).not.toContain("交还继续");
      expect(hint).not.toContain("Agent");
      expect(hint).not.toContain("取消接管");
    }
    const desktopHint = getTakeoverNextStepHint("manual", "desktop");
    expect(desktopHint).toContain("未连接远程桌面实时画面");
    expect(desktopHint).not.toContain("沙箱桌面");
    expect(desktopHint).not.toContain("交还继续");
  });

  it("接管面板打开时 RightInspector 不渲染重复提示；收起后仅提供单个重开入口 (#206)", () => {
    const bridge = createBrowserPlatformBridge({ isDesktop: false, platform: "web" });
    useHarnessStore.setState({
      activeSessionId: "sess-ux-206",
      activeSessionStatus: "awaiting_takeover",
      rightInspectorOpen: true,
      openPanels: ["browser"],
      environment: {
        hostLabel: "Cloud Sandbox",
        mode: "sandbox",
        platform: "linux-container",
        workspaceRoots: ["/workspace"],
        activeRoot: "/workspace",
        vncAvailable: true
      },
      pendingInterrupt: {
        kind: "takeover",
        interruptId: "int-ux-206",
        reason: "captcha",
        target: "browser",
        url: "https://example.com/verify",
        message: "需要完成验证码"
      }
    });

    const { rerender } = render(<RightInspector platformBridge={bridge} />);
    expect(screen.queryByTestId("inspector-takeover-alert")).toBeNull();
    expect(screen.queryByTestId("inspector-reopen-takeover-btn")).toBeNull();
    expect(screen.queryByTestId("inspector-browser-takeover-btn")).toBeNull();
    expect(screen.queryByTestId("inspector-desktop-takeover-btn")).toBeNull();

    // 收起接管面板后，仅显示单个「打开接管画面」入口
    act(() => {
      useHarnessStore.setState({ openPanels: [] });
    });
    rerender(<RightInspector platformBridge={bridge} />);
    expect(screen.queryByTestId("inspector-takeover-alert")).toBeNull();
    const reopenBtn = screen.getByTestId("inspector-reopen-takeover-btn");
    expect(reopenBtn.textContent).toBe("打开接管画面");
    expect(screen.queryByTestId("inspector-browser-takeover-btn")).toBeNull();
    expect(screen.queryByTestId("inspector-desktop-takeover-btn")).toBeNull();

    fireEvent.click(reopenBtn);
    expect(useHarnessStore.getState().openPanels).toContain("browser");
  });

  it("RightInspector 在云端默认隐藏重复执行位置与保存预设，异常态保留设备状态；本机模式保留保存与预设 (#204/#344)", () => {
    const bridge = createBrowserPlatformBridge({ isDesktop: false, platform: "web" });
    const baseControl = {
      controllerClientId: "client-self-204",
      controllerDeviceLabel: "当前设备",
      controlledAt: "2026-11-30T00:00:00.000Z",
      controlEpoch: 1,
      allowRemoteControl: true
    };

    useHarnessStore.setState({
      clientId: "client-self-204",
      executionMode: "cloud",
      authStatus: "authenticated",
      activeSessionId: "sess-ux-204",
      activeSessionStatus: "idle",
      rightInspectorOpen: true,
      presets: [
        {
          id: "preset-cloud-should-hide",
          name: "旧预设",
          workspaceRoots: ["/workspace"],
          permissionMode: "auto",
          connectorIds: [],
          createdAt: "2026-12-04T00:00:00.000Z"
        }
      ],
      environment: {
        hostLabel: "云端 Super-agent",
        mode: "sandbox",
        platform: "linux-container",
        workspaceRoots: ["/workspace"],
        activeRoot: "/workspace",
        vncAvailable: true
      }
    });

    const { rerender } = render(<RightInspector platformBridge={bridge} />);
    expect(screen.getByTestId("environment-host-label").textContent).toBe("云端沙箱");
    expect(document.body.textContent).not.toContain("Super-agent");
    // 云端默认态去掉保存入口、预设列表与重复的执行位置卡片 (#344)
    expect(screen.queryByRole("button", { name: "保存" })).toBeNull();
    expect(screen.queryByText("环境预设")).toBeNull();
    expect(screen.queryByTestId("environment-execution-location")).toBeNull();
    expect(screen.queryByTestId("environment-control-holder")).toBeNull();

    // 本设备运行中：仍属于健康态，不出现「本窗口控制中」和策略旁白
    act(() => {
      useHarnessStore.setState({
        activeSessionStatus: "running",
        activeSessionControl: baseControl
      });
    });
    rerender(<RightInspector platformBridge={bridge} />);
    expect(screen.queryByTestId("environment-control-holder")).toBeNull();
    expect(screen.queryByTestId("environment-execution-location")).toBeNull();

    // 观察者态：展示「正在其他设备运行」，不含「窗口」和重复「云端沙箱」
    act(() => {
      useHarnessStore.setState({
        activeSessionControl: {
          ...baseControl,
          controllerClientId: "client-other",
          controllerDeviceLabel: "MacBook Pro"
        }
      });
    });
    rerender(<RightInspector platformBridge={bridge} />);
    const observerHolder = screen.getByTestId("environment-control-holder");
    expect(observerHolder.textContent).toBe("正在其他设备运行");
    expect(observerHolder.getAttribute("title")).toContain("MacBook Pro");
    expect(screen.getByTestId("environment-execution-location").textContent).not.toContain("窗口");
    expect(screen.getByTestId("environment-execution-location").textContent).not.toContain("云端沙箱");

    // 被接管态：展示「已在其他设备被接管」，不含「窗口」
    act(() => {
      useHarnessStore.setState({
        sessionControlTakenOverBy: {
          clientId: "client-other",
          deviceLabel: "iPad Safari",
          takenOverAt: "2026-11-30T00:00:01.000Z"
        }
      });
    });
    rerender(<RightInspector platformBridge={bridge} />);
    const takenOverHolder = screen.getByTestId("environment-control-holder");
    expect(takenOverHolder.textContent).toBe("已在其他设备被接管");
    expect(takenOverHolder.getAttribute("title")).toContain("iPad Safari");
    expect(screen.getByTestId("environment-execution-location").textContent).not.toContain("窗口");

    // 切回本机模式：保留「保存」、环境预设列表与执行位置卡片
    act(() => {
      useHarnessStore.setState({
        executionMode: "local-daemon",
        authStatus: "unauthenticated",
        sessionControlTakenOverBy: null,
        activeSessionControl: null,
        environment: {
          hostLabel: "本机",
          mode: "local",
          platform: "win32",
          workspaceRoots: ["/repo/app"],
          activeRoot: "/repo/app",
          vncAvailable: false
        }
      });
    });
    rerender(<RightInspector platformBridge={bridge} />);
    expect(screen.getByTestId("environment-host-label").textContent).toBe("本机");
    expect(screen.getByRole("button", { name: "保存" })).toBeTruthy();
    expect(screen.getByText("环境预设")).toBeTruthy();
    expect(screen.getByTestId("environment-execution-location").textContent).toContain("本地守护进程");
  });

  it("设置与分组表单精简已能从控件看出的说明文案 (#203)", () => {
    useHarnessStore.setState({
      settingsModalOpen: true,
      leftSidebarOpen: true,
      themePreference: "system",
      theme: "light",
      settings: {
        activeModelId: "",
        providers: [],
        models: [],
        systemInstructions: "",
        permissionMode: "auto",
        toolPermissionRules: { allow: [], ask: [], deny: [] },
        autocompactThresholdRatio: 0.82,
        autocompactBufferRatio: 0.15,
        mcpServers: [],
        plugins: [],
        disabledSkillIds: [],
        disabledMemoryPaths: [],
        activeGatewayId: "local",
        gateways: []
      } as HarnessSettings,
      sessionGroups: [
        {
          id: "grp-ux-203",
          name: "架构设计",
          sortOrder: 0,
          createdAt: "2026-11-30T00:00:00.000Z",
          updatedAt: "2026-11-30T00:00:00.000Z"
        }
      ]
    });

    const { container: appearanceContainer } = render(<AppearancePreferencesSection embedded />);
    expect(appearanceContainer.textContent).not.toContain(
      "跟随系统会在操作系统切换浅色/深色模式时自动同步界面主题"
    );
    expect(appearanceContainer.textContent).not.toContain("同步缩放助手正文");
    expect(screen.getByTestId("theme-system-resolved").textContent).toContain("当前：");
    cleanup();

    const { container: worktreeContainer } = render(<WorktreePreferencesSection embedded />);
    expect(worktreeContainer.textContent).not.toContain(
      "配置在 Git 仓库下新建对话时的独立分支前缀"
    );
    expect(worktreeContainer.textContent).not.toContain(
      "开启后，运行中的会话可从其他设备或窗口查看状态并确认接管"
    );
    cleanup();

    const { container: keySourceContainer } = render(
      <ProviderKeySourceField
        providerType="openai"
        keySource="env"
        onKeySourceChange={vi.fn()}
        apiKey=""
        onApiKeyChange={vi.fn()}
        showApiKey={false}
        onToggleShowApiKey={vi.fn()}
        apiKeyEnv=""
        onApiKeyEnvChange={vi.fn()}
        apiKeyAriaLabel="API Key"
        apiKeyEnvAriaLabel="环境变量名"
      />
    );
    expect(keySourceContainer.textContent).not.toContain("不会将明文密钥写入本地 SQLite");
    expect(keySourceContainer.textContent).not.toContain("process.env.");
    expect(
      (screen.getByLabelText("环境变量名") as HTMLInputElement).getAttribute("placeholder")
    ).toBe("OPENAI_API_KEY");
    cleanup();

    render(
      <ContextMenuProvider>
        <LeftSidebar />
      </ContextMenuProvider>
    );
    fireEvent.click(screen.getByRole("button", { name: "分组设置：架构设计" }));
    const groupForm = screen.getByTestId("session-group-dialog-form");
    expect(groupForm.textContent).not.toContain("系统提示词注入顺序");
    expect(
      within(groupForm).getByLabelText("分组专属指令").getAttribute("placeholder")
    ).toBeNull();
  });

  it("displays skill allowedTools in Customize and allows selecting enabled skills via / palette (#207)", async () => {
    const skillsFixture: SkillSummary[] = [
      {
        id: "safe-audit",
        name: "safe-audit",
        description: "仅允许读取与检索代码的只读审查技能",
        path: "/skills/safe-audit/SKILL.md",
        scope: "project",
        enabled: true,
        tokensEstimate: 42,
        allowedTools: ["read_file", "grep"]
      },
      {
        id: "open-helper",
        name: "open-helper",
        description: "未限制工具集的通用技能",
        path: "/skills/open-helper/SKILL.md",
        scope: "global",
        enabled: true,
        tokensEstimate: 28
      },
      {
        id: "disabled-skill",
        name: "disabled-skill",
        description: "已停用技能不应出现在斜杠菜单",
        path: "/skills/disabled-skill/SKILL.md",
        scope: "project",
        enabled: false,
        tokensEstimate: 15,
        allowedTools: ["ls"]
      }
    ];

    const call = vi.fn(async (method: string) => {
      if (method === "skills.list") return skillsFixture;
      if (method === "skills.read") {
        return {
          id: "safe-audit",
          path: "/skills/safe-audit/SKILL.md",
          content: "---\nname: safe-audit\nallowed-tools:\n  - read_file\n  - grep\n---\n# Safe Audit",
          allowedTools: ["read_file", "grep"]
        };
      }
      if (method === "session.send") return { runId: "run-207", accepted: true };
      if (method === "session.list") return useHarnessStore.getState().sessions;
      return {};
    });

    const settings: HarnessSettings = {
      activeModelId: "p1::mock-echo-agent",
      providers: [{ id: "p1", name: "Mock", type: "mock", enabled: true }],
      models: [
        {
          id: "p1::mock-echo-agent",
          providerId: "p1",
          provider: "mock",
          model: "mock-echo-agent",
          label: "Mock Agent",
          enabled: true,
          reasoningEffort: "off",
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
      disabledSkillIds: ["disabled-skill"],
      disabledMemoryPaths: [],
      activeGatewayId: "local-daemon",
      gateways: []
    };

    useHarnessStore.setState({
      client: {
        call,
        subscribe: vi.fn(() => () => {}),
        uploadFile: vi.fn(),
        setBaseUrl: vi.fn(),
        getBaseUrl: () => "http://127.0.0.1:14310",
        getTerminalWsUrl: () => "ws://127.0.0.1:14310/ws/terminal/s207"
      } as never,
      init: vi.fn(async () => {}),
      connected: true,
      settings,
      skills: skillsFixture,
      memories: [],
      customizeModalOpen: true,
      settingsModalOpen: false,
      sessions: [
        {
          id: "sess-207",
          title: "Skill 207",
          status: "idle",
          permissionMode: "auto",
          workspaceRoot: "/ws",
          lastSeq: 0,
          createdAt: "2026-12-01T00:00:00.000Z",
          updatedAt: "2026-12-01T00:00:00.000Z"
        }
      ],
      activeSessionId: "sess-207",
      activeSessionStatus: "idle",
      pendingAttachments: []
    });

    // 1. Customize 详情区克制展示 allowedTools，未声明技能不渲染该区块
    render(<CustomizeModal />);
    const allowedBox = screen.getByTestId("skill-allowed-tools-safe-audit");
    expect(allowedBox.textContent).toContain("read_file");
    expect(allowedBox.textContent).toContain("grep");
    expect(screen.queryByTestId("skill-allowed-tools-open-helper")).toBeNull();
    cleanup();

    // 2. 工作台默认无「请选择技能」常驻引导；输入 / 后展示已启用技能，选中并发送时携带 skillId
    useHarnessStore.setState({ customizeModalOpen: false });
    const bridge = createBrowserPlatformBridge({ isDesktop: false, platform: "web" });
    render(<WorkbenchLayout platformBridge={bridge} />);
    expect(document.body.textContent).not.toContain("请选择技能");

    const composerInput = screen.getByTestId("composer-input");
    setComposerInputValue(composerInput, "/");
    const slashPalette = await screen.findByTestId("composer-slash-palette");
    expect(within(slashPalette).getByTestId("slash-skill-item-safe-audit")).toBeTruthy();
    expect(within(slashPalette).getByTestId("slash-skill-item-open-helper")).toBeTruthy();
    expect(within(slashPalette).queryByTestId("slash-skill-item-disabled-skill")).toBeNull();

    // 选中 /safe-audit 后填入前缀并关闭面板，续写正文发送
    fireEvent.click(within(slashPalette).getByTestId("slash-skill-item-safe-audit"));
    expect(getComposerInputValue(composerInput)).toBe("/safe-audit ");
    expect(screen.queryByTestId("composer-slash-palette")).toBeNull();

    setComposerInputValue(composerInput, "/safe-audit 检查代码");
    fireEvent.click(screen.getByRole("button", { name: "发送消息" }));
    await waitFor(() => {
      expect(call).toHaveBeenCalledWith("session.send", {
        sessionId: "sess-207",
        content: "/safe-audit 检查代码",
        attachments: [],
        skillId: "safe-audit"
      });
    });

    // 3. 普通发送不携带 skillId 字段
    call.mockClear();
    setComposerInputValue(composerInput, "普通消息不选用技能");
    fireEvent.click(screen.getByRole("button", { name: "发送消息" }));
    await waitFor(() => {
      expect(call).toHaveBeenCalledWith("session.send", {
        sessionId: "sess-207",
        content: "普通消息不选用技能",
        attachments: []
      });
    });
  });
});

describe("UX 批量优化回归验证 (#392 #393 #395 #396 #397 #398 #399 #416)", () => {
  const snapshot = useHarnessStore.getState();

  afterEach(() => {
    cleanup();
    useHarnessStore.setState(snapshot, true);
  });

  it("keeps empty sidebar and session groups quiet, hides worktree in cloud mode, and keeps preset items/group form concise (#392 #395 #397 #398)", () => {
    const emptyGroup: SessionGroup = {
      id: "grp-empty-392",
      name: "空分组",
      sortOrder: 0,
      systemInstructions: "",
      references: [],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };
    const preset: EnvironmentPreset = {
      id: "preset-398",
      name: "日常开发",
      workspaceRoots: ["/repo"],
      permissionMode: "auto",
      connectorIds: ["ctx7"],
      createdAt: new Date().toISOString()
    };

    // 1. 本地模式：空列表与空分组不显示占位空态；工作区按钮纯中文；环境预设菜单不包含 MCP 与权限模式解释；分组表单无示例与说明长句
    useHarnessStore.setState({
      leftSidebarOpen: true,
      executionMode: "local-daemon",
      connected: true,
      sessions: [],
      sessionsLoading: false,
      sessionGroups: [emptyGroup],
      presets: [preset],
      environment: {
        hostLabel: "Local",
        mode: "local",
        platform: "win32",
        workspaceRoots: ["/repo"],
        activeRoot: "/repo",
        isGitRepo: true,
        gitRepoRoot: "/repo",
        gitBranch: "main",
        vncAvailable: false
      },
      settings: {
        activeModelId: "",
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
      }
    });

    const { rerender } = render(
      <ContextMenuProvider>
        <LeftSidebar />
      </ContextMenuProvider>
    );
    const sidebar = screen.getByLabelText("左侧导航栏");
    expect(within(sidebar).queryByText("暂无对话")).toBeNull();
    expect(within(sidebar).queryByText("暂无对话记录")).toBeNull();
    expect(within(sidebar).queryByText(/Worktree/)).toBeNull();
    expect(within(sidebar).getByTestId("sidebar-new-worktree-session-btn").getAttribute("aria-label")).toBe(
      "新建 Worktree 对话"
    );

    // 打开环境预设菜单（#398）：仅显示预设名称，不拼出 MCP 或权限模式说明
    fireEvent.click(within(sidebar).getByRole("button", { name: "从环境预设新建对话" }));
    const presetItem = screen.getByRole("menuitem", { name: "使用预设 日常开发 新建对话" });
    expect(presetItem.textContent).not.toMatch(/MCP|自动|编码|规划/);
    fireEvent.keyDown(window, { key: "Escape" });

    // 打开新建分组弹窗（#395）：标签克制且无示例 placeholder 与系统指令注入说明
    fireEvent.contextMenu(sidebar, { clientX: 80, clientY: 160 });
    fireEvent.click(within(screen.getByRole("menu", { name: "上下文菜单" })).getByText("新建分组"));
    const groupForm = screen.getByTestId("session-group-dialog-form");
    expect(groupForm.textContent).not.toContain("将在发送首条消息时自动前置注入");
    expect(within(groupForm).getByLabelText("分组名称").getAttribute("placeholder")).toBeNull();
    expect(within(groupForm).getByLabelText("分组简介").getAttribute("placeholder")).toBeNull();
    expect(within(groupForm).getByLabelText("分组专属指令").getAttribute("placeholder")).toBeNull();
    fireEvent.keyDown(window, { key: "Escape" });

    // 2. 云端模式下完全隐藏 Worktree 入口
    act(() => {
      useHarnessStore.setState({ executionMode: "cloud" });
    });
    rerender(
      <ContextMenuProvider>
        <LeftSidebar />
      </ContextMenuProvider>
    );
    expect(within(sidebar).queryByTestId("sidebar-new-worktree-session-btn")).toBeNull();
    expect(sidebar.textContent).not.toMatch(/Worktree/i);
  });

  it("uses quiet empty-model prompts, non-blocking workbench update banner, and human takeover labels (#393 #396 #399)", () => {
    const bridge = createBrowserPlatformBridge({ isDesktop: true, platform: "windows" });
    useHarnessStore.setState({
      platformBridge: bridge,
      authStatus: "authenticated",
      executionMode: "local-daemon",
      connected: true,
      activeSessionId: "sess-ux-393",
      activeSessionStatus: "idle",
      sessions: [
        {
          id: "sess-ux-393",
          title: "测试对话",
          status: "idle",
          permissionMode: "auto",
          workspaceRoot: "/repo",
          lastSeq: 0,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString()
        }
      ],
      messages: [],
      settings: {
        activeModelId: "",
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
      },
      appUpdateStatus: "ready",
      availableAppUpdate: { version: "0.2.0", currentVersion: "0.1.0" }
    });

    render(<WorkbenchLayout platformBridge={bridge} />);

    // #393: 欢迎区与输入区仅留简洁提示，无配置教学段落
    const setupRegion = screen.getByRole("region", { name: "模型配置引导" });
    expect(setupRegion.textContent).toContain("暂未配置可用模型");
    expect(setupRegion.textContent).not.toMatch(/中控|环境变量|BYOK/);

    // #396: 工作台更新横幅置于内容区顶部流式布局，不固定浮在右下角遮挡输入区
    const banner = screen.getByTestId("desktop-update-banner");
    expect(banner.getAttribute("data-update-placement")).toBe("workbench");
    expect(banner.className).not.toContain("fixed");
    expect(banner.className).not.toContain("bottom-4");

    cleanup();

    // #399: 接管卡片与内置浏览器视图不露「Agent」「沙箱桌面」
    act(() => {
      useHarnessStore.setState({
        pendingInterrupt: {
          kind: "takeover",
          interruptId: "int-399",
          reason: "login",
          target: "desktop",
          url: "https://example.com/sso",
          message: "请完成登录后继续。"
        },
        interruptSubmitting: false,
        interruptError: null
      });
    });
    render(<PendingInterruptCard platformBridge={bridge} />);
    expect(screen.getByRole("button", { name: "打开接管画面" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "取消接管" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "接手桌面" })).toBeNull();
    expect(screen.queryByRole("button", { name: "交还继续" })).toBeNull();
    expect(document.body.textContent).not.toMatch(/Agent|沙箱桌面/);
  });

  it("adopts Admin discover-chip click-to-add and modal add/edit model UX in desktop providers (#416)", async () => {
    let localSettings: HarnessSettings = {
      activeModelId: "",
      providers: [
        {
          id: "local_prov_416",
          name: "Relay OpenAI",
          type: "openai",
          baseUrl: "https://relay.example.com/v1",
          apiKey: "sk-secret-416",
          enabled: true,
          scope: "local",
          managed: false
        }
      ],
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

    const clientMock = {
      call: vi.fn(async (method: string, params?: unknown) => {
        if (method === "provider.fetchModels") {
          return {
            models: [
              { model: "gpt-4o", label: "GPT-4o", supportsVision: true, contextWindowTokens: 128_000 },
              { model: "gpt-4.1-mini", label: "GPT-4.1 mini", contextWindowTokens: 128_000 }
            ]
          };
        }
        if (method === "settings.update") {
          localSettings = { ...localSettings, ...(params as Partial<HarnessSettings>) };
          return localSettings;
        }
        return {};
      }),
      subscribe: vi.fn(() => () => {}),
      uploadFile: vi.fn(),
      setBaseUrl: vi.fn(),
      getBaseUrl: () => "http://127.0.0.1:14310",
      getTerminalWsUrl: () => "ws://127.0.0.1:14310/ws/terminal/s1"
    };

    useHarnessStore.setState({
      client: clientMock as never,
      executionMode: "local-daemon",
      authStatus: "authenticated",
      connected: true,
      settings: localSettings,
      effectiveCatalog: {
        models: [],
        policy: {
          defaultPermissionMode: "auto",
          allowedPermissionModes: ["auto", "manual", "plan", "accept_edits"],
          systemInstructionsPrefix: ""
        },
        defaultModelId: ""
      }
    });

    render(<ControlCenterProvidersSection />);
    const card = screen.getByTestId("local-provider-local_prov_416");
    // 1. 不常驻内联新增模型输入框，且密钥已脱敏显示；空列表区域保持安静不重复渲染错标文案 (#508)
    expect(within(card).queryByPlaceholderText(/手动输入模型 ID/)).toBeNull();
    expect(within(card).getByText("已添加模型 (0)")).toBeTruthy();
    expect(within(card).queryByText("已添加模型")).toBeNull();
    expect(within(card).queryByText("已发现模型")).toBeNull();

    // 2. 点击「获取模型」仅拉取候选列表，不把未选中模型写入 settings.models，且空已添加列表不写成「已发现模型」(#508)
    fireEvent.click(within(card).getByRole("button", { name: "获取 Relay OpenAI 模型" }));
    const tray = await within(card).findByTestId("discovered-models-tray-local_prov_416");
    expect(within(tray).getByTestId("discovered-model-chip-local_prov_416-gpt-4o")).toBeTruthy();
    expect(within(tray).getByTestId("discovered-model-chip-local_prov_416-gpt-4.1-mini")).toBeTruthy();
    expect(within(card).getByText("已添加模型 (0)")).toBeTruthy();
    expect(within(card).queryByText("已添加模型")).toBeNull();
    expect(within(card).queryByText("已发现模型")).toBeNull();
    expect(useHarnessStore.getState().settings?.models ?? []).toHaveLength(0);

    // 3. 点击候选模型芯片将其添加到已添加列表并自动激活
    fireEvent.click(within(tray).getByTestId("discovered-model-chip-local_prov_416-gpt-4o"));
    await waitFor(() => {
      expect(within(card).getByText("已添加模型 (1)")).toBeTruthy();
      expect(within(card).getByLabelText("启用自定义模型 gpt-4o")).toBeTruthy();
    });
    expect(within(card).queryByLabelText("启用自定义模型 gpt-4.1-mini")).toBeNull();
    // 设置页「模型与供应商」仅展示模型配置，不渲染切换使用的按钮或「使用中」标签（切换统一在对话输入栏完成）
    expect(within(card).queryByRole("button", { name: "使用" })).toBeNull();
    expect(within(card).queryByText("使用中")).toBeNull();

    // 4. 点击「+ 新增模型」通过弹窗添加自定义模型
    fireEvent.click(within(card).getByTestId("provider-add-model-btn-local_prov_416"));
    const modal = await screen.findByRole("dialog", { name: "为 Relay OpenAI 新增模型" });
    fireEvent.change(within(modal).getByLabelText("为 Relay OpenAI 添加自定义模型"), {
      target: { value: "custom-model-v1" }
    });
    fireEvent.click(within(modal).getByRole("button", { name: "添加" }));
    await waitFor(() => {
      expect(within(card).getByText("已添加模型 (2)")).toBeTruthy();
      expect(within(card).getByLabelText("启用自定义模型 custom-model-v1")).toBeTruthy();
    });
  });
});

describe("Issues #519-#523: 工作台空态与重复提示文案精简", () => {
  it("#519: 右侧检查器没有上下文分类时保持安静，不显示等待快照提示", () => {
    useHarnessStore.setState({
      activeSessionId: "sess-519",
      contextSnapshot: {
        totalTokens: 200_000,
        usedTokens: 0,
        usedPercent: 0,
        categories: [],
        mcpToolsList: [],
        skillsList: [],
        memoryFilesList: []
      }
    });

    render(<RightInspector platformBridge={createBrowserPlatformBridge()} />);
    expect(screen.queryByText(/正在等待会话上下文快照/)).toBeNull();
    expect(screen.queryByTestId("context-breakdown-table")).toBeNull();
  });

  it("#520: Git Worktree 隔离偏好不展示示例分支和隔离开关机制说明，保留非法输入报错", () => {
    useHarnessStore.setState({
      settings: {
        worktreeBranchPrefix: "th/",
        defaultUseWorktree: true
      } as unknown as HarnessSettings
    });

    render(<WorktreePreferencesSection />);
    expect(screen.queryByText(/示例分支/)).toBeNull();
    expect(screen.queryByText(/当挂载了 Git 仓库时/)).toBeNull();
    expect(screen.getByText("新建会话默认启用独立 Worktree")).toBeTruthy();

    const input = screen.getByTestId("worktree-prefix-input");
    fireEvent.change(input, { target: { value: "bad prefix with space" } });
    expect(screen.getByTestId("worktree-prefix-error")).toBeTruthy();
  });

  it("#521: 组织只读分享无消息与无分享记录时保持安静", () => {
    useHarnessStore.setState({
      shareModalOpen: true,
      shareModalKind: "session",
      activeSessionId: "sess-521",
      messages: [],
      artifacts: [],
      orgShares: [],
      orgSharesLoading: false,
      loadOrgShares: vi.fn(async () => {})
    });

    render(<OrgShareModal />);
    expect(screen.queryByText(/发起对话后可生成分享链接/)).toBeNull();
    expect(screen.queryByText("暂无组织只读分享记录")).toBeNull();
    expect((screen.getByTestId("create-org-share-btn") as HTMLButtonElement).disabled).toBe(true);
  });

  it("#522: Diff 审查无文件修改或无行变更时保持安静，保留具体解析提示", () => {
    useHarnessStore.setState({
      diffs: [],
      activeDiffId: null
    });

    const { rerender } = render(<DiffReviewerPane />);
    expect(screen.queryByText("当前会话暂未记录任何文件修改。")).toBeNull();

    useHarnessStore.setState({
      diffs: [
        {
          diffId: "diff-empty-hunk",
          filePath: "empty.txt",
          additions: 0,
          deletions: 0,
          patch: "",
          timestamp: new Date().toISOString()
        }
      ],
      activeDiffId: "diff-empty-hunk"
    });
    rerender(<DiffReviewerPane />);
    expect(screen.queryByText("当前补丁暂未包含具体行变更。")).toBeNull();
  });

  it("#523: 远程桌面断开遮罩与浏览器接管断开卡片不重复讲一次性票据，保留服务端错误展示", async () => {
    const onReconnect = vi.fn();
    const OriginalWs = globalThis.WebSocket;
    const sockets: Array<{ closeHandler?: (ev: CloseEvent) => void }> = [];
    class MockWs {
      static OPEN = 1;
      readyState = 1;
      binaryType = "arraybuffer";
      private listeners: Record<string, Array<(ev: unknown) => void>> = {};
      constructor(_url: string) {
        sockets.push({
          closeHandler: (ev) => {
            for (const fn of this.listeners.close ?? []) fn(ev);
          }
        });
      }
      addEventListener(type: string, fn: (ev: unknown) => void) {
        (this.listeners[type] ??= []).push(fn);
      }
      removeEventListener(type: string, fn: (ev: unknown) => void) {
        this.listeners[type] = (this.listeners[type] ?? []).filter((f) => f !== fn);
      }
      send() {}
      close() {}
    }
    globalThis.WebSocket = MockWs as unknown as typeof WebSocket;

    try {
      const { unmount } = render(
        <VncTakeoverViewport
          vncUrl="ws://127.0.0.1:17721/vnc/ws-1?ticket=t1"
          onRequestReconnect={onReconnect}
        />
      );
      await act(async () => {
        sockets[0]?.closeHandler?.({ code: 4001, reason: "ticket expired", wasClean: false } as CloseEvent);
      });
      expect(await screen.findByTestId("vnc-disconnected-overlay")).toBeTruthy();
      expect(screen.getByText("远程桌面连接已断开或票据已失效")).toBeTruthy();
      expect(screen.queryByText(/请重新申请票据建立安全连接/)).toBeNull();
      expect(screen.getByTestId("takeover-reconnect-vnc-btn")).toBeTruthy();
      unmount();
    } finally {
      globalThis.WebSocket = OriginalWs;
    }

    // 默认无服务端错误时，disconnect 卡片不重复讲票据
    useHarnessStore.setState({
      executionMode: "cloud",
      pendingInterrupt: {
        interruptId: "int-523",
        kind: "takeover",
        message: "请接管操作"
      } as never,
      takeoverVncDisconnected: true,
      takeoverVncBaseUrl: "ws://127.0.0.1:17721/vnc/ws-523",
      takeoverVncError: null
    });
    const bridge = {
      ...createBrowserPlatformBridge(),
      renderTakeoverViewport: () => <div data-testid="mock-vnc-viewport" />
    };
    const { rerender } = render(<BuiltInBrowserPane platformBridge={bridge} />);
    const card = screen.getByTestId("takeover-vnc-disconnected");
    expect(within(card).getByText("noVNC · 已断开")).toBeTruthy();
    expect(within(card).queryByText(/一次性连接票据已失效/)).toBeNull();

    // 调用 invalidateTakeoverVncTicket() 无参时也不设置重复票据文案
    act(() => {
      useHarnessStore.getState().invalidateTakeoverVncTicket();
    });
    expect(useHarnessStore.getState().takeoverVncError).toBeNull();

    // 若服务端返回了具体错误，仍应显示该错误
    act(() => {
      useHarnessStore.getState().invalidateTakeoverVncTicket("网关连接超时 (504)");
    });
    rerender(<BuiltInBrowserPane platformBridge={bridge} />);
    expect(within(screen.getByTestId("takeover-vnc-disconnected")).getByText("网关连接超时 (504)")).toBeTruthy();
  });

  it("#499: 组织托管模型与组织联网工具标题下不常驻说明，无组织模型时不使用虚线框讲去找管理员", () => {
    useHarnessStore.setState({
      executionMode: "cloud",
      authStatus: "authenticated",
      connected: true,
      settings: null,
      effectiveCatalog: {
        models: [],
        webTools: {
          enabled: true,
          searchEnabled: true,
          searchProviderName: "Tavily",
          fetchEnabled: false,
          defaultSearchCount: 5,
          maxFetchContentChars: 12_000
        },
        policy: {
          defaultPermissionMode: "auto",
          allowedPermissionModes: ["auto", "manual", "plan", "accept_edits"],
          systemInstructionsPrefix: ""
        },
        defaultModelId: ""
      },
      myUsageDashboard: {
        days: 30,
        totals: {
          orgTokens: 1200,
          personalByokTokens: 0,
          totalTokens: 1200,
          requestCount: 3,
          orgCostUsd: 0.02
        },
        byModel: [],
        daily: []
      } as never
    });

    render(<ControlCenterProvidersSection />);
    const section = screen.getByTestId("control-center-providers-section");
    expect(section.textContent).toContain("组织托管模型");
    expect(section.textContent).toContain("组织联网工具");
    expect(section.textContent).toContain("暂无组织模型");
    expect(section.textContent).not.toContain("由所属组织统一提供并计量");
    expect(section.textContent).not.toContain("请联系组织管理员发布模型");
    expect(section.textContent).not.toContain("由组织中控统一配置并代理执行网页搜索与抓取");
    expect(section.querySelector(".border-dashed")).toBeNull();
    expect(screen.getByTestId("providers-org-usage-pill")).toBeTruthy();
    expect(screen.getByTestId("org-web-tools-summary").textContent).toContain("已启用");
  });
});
