// @vitest-environment happy-dom
import React from "react";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type {
  BotSummary,
  HarnessSettings,
  RoutineDefinition,
  SessionGroup,
  SessionSummary
} from "@tracking-harness/protocol";
import { createBrowserPlatformBridge } from "../bridge/platform-bridge.js";
import { HarnessRpcClient } from "../client/harness-client.js";
import { LeftSidebar } from "../components/LeftSidebar.js";
import { ContextMenuProvider } from "../components/ContextMenu.js";
import { CustomizeModal, RoutinesModal, SearchModal, SettingsModal } from "../components/Modals.js";
import { WorkspaceFolderPopover } from "../components/WorkspaceFolderPopover.js";
import {
  mergeUnifiedSessionGroups,
  mergeUnifiedSessions,
  useHarnessStore
} from "../store/useHarnessStore.js";

function makeSession(overrides: Partial<SessionSummary> & { id: string; title: string }): SessionSummary {
  return {
    status: "idle",
    permissionMode: "auto",
    modelId: "m-org-1",
    workspaceRoot: "D:/repo",
    lastSeq: 1,
    createdAt: "2026-12-16T08:00:00.000Z",
    updatedAt: "2026-12-16T08:00:00.000Z",
    ...overrides
  };
}

function makeSettings(overrides: Partial<HarnessSettings> = {}): HarnessSettings {
  return {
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
    gateways: [],
    ...overrides
  };
}

function createDesktopUnifiedBridge() {
  return createBrowserPlatformBridge({
    platform: "windows",
    isDesktop: true,
    runtimeMode: "local-daemon",
    supportsCloudSessions: true,
    defaultServerUrl: "http://127.0.0.1:14310",
    localDaemonUrl: "http://127.0.0.1:14310",
    defaultControlCenterUrl: "http://127.0.0.1:17721",
    requireControlCenterAuth: true
  });
}

const MOCK_USER = {
  id: "user-1",
  email: "alice@example.com",
  displayName: "Alice",
  platformRole: "user" as const,
  status: "active" as const,
  createdAt: "2026-12-01T00:00:00.000Z"
};

const MOCK_ORG = {
  id: "org-1",
  slug: "acme",
  name: "Acme",
  status: "active" as const,
  defaultPermissionMode: "auto" as const,
  allowedPermissionModes: ["manual", "plan", "accept_edits", "auto"] as Array<
    "manual" | "plan" | "accept_edits" | "auto"
  >,
  maxSandboxes: 5,
  maxRunningSandboxes: 5,
  maxRunningSessionSpaces: 5,
  maxRetainedSessionSpaces: 10,
  sessionSpaceRetentionDays: 30,
  sandboxImage: "img",
  systemInstructionsPrefix: "",
  createdAt: "2026-12-01T00:00:00.000Z",
  updatedAt: "2026-12-01T00:00:00.000Z"
};

describe("Desktop 统一本机与云端会话视图与交互", () => {
  const initialState = useHarnessStore.getState();

  beforeEach(() => {
    cleanup();
    useHarnessStore.setState(initialState, true);
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    useHarnessStore.setState(initialState, true);
  });

  it("移除本机/云端 Tab，上方保留云端协作区，下方将本机与云端普通会话按时间统一混排并仅对云端会话/分组显示云朵图标", () => {
    const botDm = makeSession({
      id: "bot-dm-1",
      title: "研发助手 Bot",
      kind: "bot_dm",
      botId: "bot-1",
      workspaceRoot: "/workspace",
      updatedAt: "2026-12-16T08:30:00.000Z"
    });
    const groupChat = makeSession({
      id: "group-chat-1",
      title: "架构讨论群",
      kind: "group",
      ownerUserId: "user-1",
      workspaceRoot: "/workspace",
      updatedAt: "2026-12-16T08:25:00.000Z"
    });
    const pinnedCloud = makeSession({
      id: "cloud-pinned-1",
      title: "置顶云端调研",
      isPinned: true,
      workspaceRoot: "/workspace",
      lastUserMessageAt: "2026-12-16T08:20:00.000Z",
      updatedAt: "2026-12-16T08:20:00.000Z"
    });
    const cloudNewest = makeSession({
      id: "cloud-s-newest",
      title: "云端最新对话",
      workspaceRoot: "/workspace",
      lastUserMessageAt: "2026-12-16T08:15:00.000Z",
      updatedAt: "2026-12-16T08:15:00.000Z"
    });
    const localMiddle = makeSession({
      id: "local-s-middle",
      title: "本机中间对话",
      workspaceRoot: "D:/repo-a",
      lastUserMessageAt: "2026-12-16T08:10:00.000Z",
      updatedAt: "2026-12-16T08:10:00.000Z"
    });
    const cloudOlder = makeSession({
      id: "cloud-s-older",
      title: "云端较早对话",
      workspaceRoot: "/workspace",
      lastUserMessageAt: "2026-12-16T08:05:00.000Z",
      updatedAt: "2026-12-16T08:05:00.000Z"
    });

    const localGroup: SessionGroup = {
      id: "grp-local",
      name: "本机项目组",
      sortOrder: 0,
      createdAt: "2026-12-01T00:00:00.000Z",
      updatedAt: "2026-12-01T00:00:00.000Z"
    };
    const cloudGroup: SessionGroup = {
      id: "grp-cloud",
      name: "云端知识库组",
      sortOrder: 0,
      createdAt: "2026-12-01T00:00:00.000Z",
      updatedAt: "2026-12-01T00:00:00.000Z"
    };
    const bot: BotSummary = {
      id: "bot-1",
      name: "研发助手 Bot",
      instructions: "协助研发",
      dmSessionId: "bot-dm-1",
      isOwner: true,
      createdAt: "2026-12-01T00:00:00.000Z",
      updatedAt: "2026-12-01T00:00:00.000Z"
    };

    const merged = mergeUnifiedSessions(
      [localMiddle],
      [botDm, groupChat, pinnedCloud, cloudNewest, cloudOlder]
    );
    const mergedGroups = mergeUnifiedSessionGroups([localGroup], [cloudGroup]);

    useHarnessStore.setState({
      leftSidebarOpen: true,
      authStatus: "authenticated",
      executionMode: "local-daemon",
      platformBridge: createDesktopUnifiedBridge(),
      currentUser: MOCK_USER,
      activeOrg: MOCK_ORG,
      bots: [bot],
      localSessions: [localMiddle],
      cloudSessions: [botDm, groupChat, pinnedCloud, cloudNewest, cloudOlder],
      sessions: merged.sessions,
      sessionOriginById: merged.sessionOriginById,
      localSessionGroups: [localGroup],
      cloudSessionGroups: [cloudGroup],
      sessionGroups: mergedGroups.sessionGroups,
      sessionGroupOriginById: mergedGroups.sessionGroupOriginById
    });

    render(
      <ContextMenuProvider>
        <LeftSidebar />
      </ContextMenuProvider>
    );

    const sidebar = screen.getByLabelText("左侧导航栏");
    // 1. 不再渲染本机/云端 Tab
    expect(within(sidebar).queryByTestId("desktop-session-source-switch")).toBeNull();
    // 2. 上方保留通讯录、Bots、群聊协作区
    expect(within(sidebar).getByTestId("sidebar-contacts-btn")).toBeTruthy();
    const botsSection = within(sidebar).getByTestId("sidebar-cloud-bots-section");
    const groupsSection = within(sidebar).getByTestId("sidebar-cloud-groups-section");
    const ordinarySection = within(sidebar).getByTestId("sidebar-unified-ordinary-sessions");
    expect(within(botsSection).getByText("研发助手 Bot")).toBeTruthy();
    expect(within(groupsSection).getByText("架构讨论群")).toBeTruthy();

    // 3. 置顶区位于云端协作区下方、普通会话区顶部
    const pinnedSection = within(ordinarySection).getByTestId("sidebar-pinned-sessions-section");
    expect(within(pinnedSection).getByText("置顶云端调研")).toBeTruthy();
    expect(
      Boolean(groupsSection.compareDocumentPosition(pinnedSection) & Node.DOCUMENT_POSITION_FOLLOWING)
    ).toBe(true);

    // 4. 云端分组与云端普通会话展示云朵图标，本机分组与本机普通会话不展示
    expect(within(ordinarySection).getByTestId("group-cloud-icon-grp-cloud")).toBeTruthy();
    expect(within(ordinarySection).queryByTestId("group-cloud-icon-grp-local")).toBeNull();
    expect(within(ordinarySection).getByTestId("session-cloud-icon-cloud-s-newest")).toBeTruthy();
    expect(within(ordinarySection).getByTestId("session-cloud-icon-cloud-s-older")).toBeTruthy();
    expect(within(ordinarySection).queryByTestId("session-cloud-icon-local-s-middle")).toBeNull();

    // 5. 普通会话按时间倒序混排：云端最新 -> 本机中间 -> 云端较早
    const ordinaryRows = Array.from(
      ordinarySection.querySelectorAll<HTMLElement>("[data-session-id]")
    ).map((el) => el.getAttribute("data-session-id"));
    expect(ordinaryRows).toEqual([
      "cloud-pinned-1",
      "cloud-s-newest",
      "local-s-middle",
      "cloud-s-older"
    ]);
  });

  it("工作目录按钮：空白新对话可在顶置「云端」项与本机目录间切换，历史会话禁用跨端切换", async () => {
    const onMountFolder = vi.fn(async () => {});
    const onSelectCloud = vi.fn(async () => {});

    // 场景 A：本机空白新对话 -> 菜单顶部「云端」可点击切换
    const { rerender } = render(
      <WorkspaceFolderPopover
        environment={{
          hostLabel: "This computer",
          mode: "local",
          platform: "win32",
          workspaceRoots: ["D:/repo-a"],
          activeRoot: "D:/repo-a",
          vncAvailable: false
        }}
        sessions={[]}
        recentWorkspaceRoots={["D:/repo-a", "D:/repo-b"]}
        isRunning={false}
        canSwitchCloud={true}
        isCloudMode={false}
        canCrossSwitch={true}
        onSelectCloud={onSelectCloud}
        onMountFolder={onMountFolder}
        onOpenFolder={vi.fn()}
        onListGitBranches={vi.fn(async () => ({ isGitRepo: false, branches: [] }))}
        onCheckoutGitBranch={vi.fn(async () => {})}
        onToast={vi.fn()}
      />
    );

    fireEvent.click(screen.getByTestId("composer-workspace-btn"));
    const cloudOption = screen.getByTestId("workspace-cloud-option") as HTMLButtonElement;
    expect(cloudOption.disabled).toBe(false);
    fireEvent.click(cloudOption);
    await waitFor(() => {
      expect(onSelectCloud).toHaveBeenCalledTimes(1);
    });

    // 场景 B：已有消息的本机历史会话 -> 菜单可展开但「云端」选项置灰禁用
    rerender(
      <WorkspaceFolderPopover
        environment={{
          hostLabel: "This computer",
          mode: "local",
          platform: "win32",
          workspaceRoots: ["D:/repo-a"],
          activeRoot: "D:/repo-a",
          vncAvailable: false
        }}
        activeSession={makeSession({ id: "local-1", title: "已有本机会话" })}
        sessions={[]}
        recentWorkspaceRoots={["D:/repo-a", "D:/repo-b"]}
        isRunning={false}
        canSwitchCloud={true}
        isCloudMode={false}
        canCrossSwitch={false}
        onSelectCloud={onSelectCloud}
        onMountFolder={onMountFolder}
        onOpenFolder={vi.fn()}
        onListGitBranches={vi.fn(async () => ({ isGitRepo: false, branches: [] }))}
        onCheckoutGitBranch={vi.fn(async () => {})}
        onToast={vi.fn()}
      />
    );

    fireEvent.click(screen.getByTestId("composer-workspace-btn"));
    const disabledCloudOption = screen.getByTestId("workspace-cloud-option") as HTMLButtonElement;
    expect(disabledCloudOption.disabled).toBe(true);
    expect(disabledCloudOption.textContent).toContain("新建对话可切换");

    // 场景 C：已有消息的云端历史会话 -> 工作目录按钮直接禁用并显示「云端」
    rerender(
      <WorkspaceFolderPopover
        environment={{
          hostLabel: "云端沙箱",
          mode: "sandbox",
          platform: "linux",
          workspaceRoots: [],
          activeRoot: "",
          vncAvailable: false
        }}
        activeSession={makeSession({ id: "cloud-1", title: "已有云端会话", workspaceRoot: "/workspace" })}
        sessions={[]}
        recentWorkspaceRoots={["D:/repo-a"]}
        isRunning={false}
        canSwitchCloud={true}
        isCloudMode={true}
        canCrossSwitch={false}
        onSelectCloud={onSelectCloud}
        onMountFolder={onMountFolder}
        onOpenFolder={vi.fn()}
        onListGitBranches={vi.fn(async () => ({ isGitRepo: false, branches: [] }))}
        onCheckoutGitBranch={vi.fn(async () => {})}
        onToast={vi.fn()}
      />
    );

    const lockedBtn = screen.getByTestId("composer-workspace-btn") as HTMLButtonElement;
    expect(lockedBtn.disabled).toBe(true);
    expect(lockedBtn.textContent).toContain("云端");
    expect(lockedBtn.title).toContain("请新建对话");
  });

  it("空白新对话切到云端时自动回退本地自定义模型为云端可用模型，点击新建对话默认回到本机", async () => {
    const localClient = new HarnessRpcClient("http://127.0.0.1:14310");
    const cloudClient = new HarnessRpcClient("http://127.0.0.1:17721");
    vi.spyOn(localClient, "call").mockResolvedValue(null as never);
    const cloudCallSpy = vi.spyOn(cloudClient, "call").mockResolvedValue(null as never);

    const localSettings = makeSettings({
      activeModelId: "local-ollama::qwen",
      models: [
        {
          id: "local-ollama::qwen",
          providerId: "local-ollama",
          providerName: "Ollama",
          provider: "openai",
          model: "qwen",
          label: "本地 Qwen",
          enabled: true,
          reasoningEffort: "off",
          contextWindowTokens: 64000,
          maxOutputTokens: 8192,
          temperature: 0.2,
          fallbackModels: [],
          scope: "local",
          managed: false
        }
      ]
    });
    const cloudSettings = makeSettings({
      activeModelId: "org::claude-4",
      providers: [
        {
          id: "org-prov",
          name: "组织网关",
          type: "anthropic",
          enabled: true,
          scope: "org",
          managed: true
        }
      ],
      models: [
        {
          id: "org::claude-4",
          providerId: "org-prov",
          providerName: "组织网关",
          provider: "anthropic",
          model: "claude-4",
          label: "组织 Claude 4",
          enabled: true,
          reasoningEffort: "medium",
          contextWindowTokens: 200000,
          maxOutputTokens: 16384,
          temperature: 0.2,
          fallbackModels: [],
          scope: "org",
          managed: true
        }
      ]
    });

    useHarnessStore.setState({
      authStatus: "authenticated",
      platformBridge: createDesktopUnifiedBridge(),
      currentUser: MOCK_USER,
      activeOrg: MOCK_ORG,
      executionMode: "local-daemon",
      client: localClient,
      localClient,
      cloudClient,
      localConnected: true,
      cloudConnected: true,
      connected: true,
      activeSessionId: null,
      settings: localSettings,
      localSettings,
      cloudSettings,
      localEnvironment: {
        hostLabel: "This computer",
        mode: "local",
        platform: "win32",
        workspaceRoots: ["D:/repo-a"],
        activeRoot: "D:/repo-a",
        vncAvailable: false
      },
      environment: {
        hostLabel: "This computer",
        mode: "local",
        platform: "win32",
        workspaceRoots: ["D:/repo-a"],
        activeRoot: "D:/repo-a",
        vncAvailable: false
      }
    });

    await act(async () => {
      await useHarnessStore.getState().switchDraftExecutionMode("cloud");
    });

    expect(useHarnessStore.getState().executionMode).toBe("cloud");
    expect(useHarnessStore.getState().settings?.activeModelId).toBe("org::claude-4");
    expect(useHarnessStore.getState().toastMessage?.text).toContain("组织 Claude 4");
    expect(cloudCallSpy).toHaveBeenCalledWith("settings.update", { activeModelId: "org::claude-4" });

    // 点击「新建对话」默认回到本机
    await act(async () => {
      await useHarnessStore.getState().createNewSession();
    });
    expect(useHarnessStore.getState().executionMode).toBe("local-daemon");
    expect(useHarnessStore.getState().environment?.activeRoot).toBe("D:/repo-a");
  });

  it("全局搜索在桌面统一模式下并发检索本机与云端，支持全部/本机/云端来源筛选并对云端结果展示云朵图标", async () => {
    const localClient = new HarnessRpcClient("http://127.0.0.1:14310");
    const cloudClient = new HarnessRpcClient("http://127.0.0.1:17721");

    const localSearchSpy = vi.spyOn(localClient, "call").mockImplementation(async (method) => {
      if (method === "session.search") {
        return {
          query: "架构",
          items: [
            {
              sessionId: "local-hit-1",
              sessionTitle: "本机架构重构",
              sessionStatus: "idle",
              isArchived: false,
              updatedAt: "2026-12-16T07:00:00.000Z",
              matchedAt: "2026-12-16T07:00:00.000Z",
              hitKind: "user_message",
              snippet: "讨论本机架构细节",
              matchRanges: [],
              matchCount: 1
            }
          ],
          total: 1,
          limit: 20,
          offset: 0,
          hasMore: false
        };
      }
      return [] as never;
    });
    const cloudSearchSpy = vi.spyOn(cloudClient, "call").mockImplementation(async (method) => {
      if (method === "session.search") {
        return {
          query: "架构",
          items: [
            {
              sessionId: "cloud-hit-1",
              sessionTitle: "云端架构评审",
              sessionStatus: "idle",
              isArchived: false,
              updatedAt: "2026-12-16T08:00:00.000Z",
              matchedAt: "2026-12-16T08:00:00.000Z",
              hitKind: "user_message",
              snippet: "云端评审记录",
              matchRanges: [],
              matchCount: 1
            }
          ],
          total: 1,
          limit: 20,
          offset: 0,
          hasMore: false
        };
      }
      return [] as never;
    });

    useHarnessStore.setState({
      authStatus: "authenticated",
      platformBridge: createDesktopUnifiedBridge(),
      currentUser: MOCK_USER,
      activeOrg: MOCK_ORG,
      executionMode: "local-daemon",
      client: localClient,
      localClient,
      cloudClient,
      localConnected: true,
      cloudConnected: true,
      connected: true,
      searchModalOpen: true
    });

    render(<SearchModal />);
    expect(screen.getByTestId("search-source-filter")).toBeTruthy();

    const input = screen.getByTestId("search-modal-input");
    fireEvent.change(input, { target: { value: "架构" } });

    await waitFor(() => {
      expect(screen.getByTestId("search-result-cloud-hit-1")).toBeTruthy();
      expect(screen.getByTestId("search-result-local-hit-1")).toBeTruthy();
    });
    expect(screen.getByTestId("search-result-cloud-icon-cloud-hit-1")).toBeTruthy();
    expect(screen.queryByTestId("search-result-cloud-icon-local-hit-1")).toBeNull();
    expect(localSearchSpy).toHaveBeenCalled();
    expect(cloudSearchSpy).toHaveBeenCalled();

    // 切换为「仅云端」筛选
    fireEvent.click(screen.getByTestId("search-source-cloud-btn"));
    await waitFor(() => {
      expect(screen.getByTestId("search-result-cloud-hit-1")).toBeTruthy();
      expect(screen.queryByTestId("search-result-local-hit-1")).toBeNull();
    });

    // 切换为「仅本机」筛选
    fireEvent.click(screen.getByTestId("search-source-local-btn"));
    await waitFor(() => {
      expect(screen.getByTestId("search-result-local-hit-1")).toBeTruthy();
      expect(screen.queryByTestId("search-result-cloud-hit-1")).toBeNull();
    });
  });

  it("弹窗内独立配置管理：主画布处于云端会话时打开例行任务/自定义/设置仍默认面向本机，并支持弹窗内切到云端", async () => {
    const localRoutine: RoutineDefinition = {
      id: "rtn-local",
      name: "本机每日巡检",
      prompt: "检查本地仓库",
      enabled: true,
      webhookEnabled: false,
      workspaceId: "default",
      lastStatus: "idle"
    };
    const cloudRoutine: RoutineDefinition = {
      id: "rtn-cloud",
      name: "云端周报汇总",
      prompt: "汇总云端任务",
      enabled: true,
      webhookEnabled: false,
      workspaceId: "default",
      lastStatus: "idle"
    };

    const localClient = new HarnessRpcClient("http://127.0.0.1:14310");
    const cloudClient = new HarnessRpcClient("http://127.0.0.1:17721");
    vi.spyOn(localClient, "call").mockResolvedValue([] as never);
    vi.spyOn(cloudClient, "call").mockResolvedValue([] as never);

    useHarnessStore.setState({
      authStatus: "authenticated",
      platformBridge: createDesktopUnifiedBridge(),
      currentUser: MOCK_USER,
      activeOrg: MOCK_ORG,
      // 模拟主画布当前正在看云端会话
      executionMode: "cloud",
      configTargetMode: "local-daemon",
      client: cloudClient,
      localClient,
      cloudClient,
      localConnected: true,
      cloudConnected: true,
      connected: true,
      localSettings: makeSettings({ systemInstructions: "本机全局指令" }),
      cloudSettings: makeSettings({ systemInstructions: "云端全局指令" }),
      settings: makeSettings({ systemInstructions: "云端全局指令" }),
      localRoutines: [localRoutine],
      cloudRoutines: [cloudRoutine],
      routines: [cloudRoutine],
      routinesModalOpen: true
    });

    render(<RoutinesModal />);
    // 默认展示本机例行任务（不受主画布云端会话影响）
    expect(screen.getByText("本机每日巡检")).toBeTruthy();
    expect(screen.queryByText("云端周报汇总")).toBeNull();

    // 在弹窗内切换至「云端」
    fireEvent.click(screen.getByTestId("config-scope-cloud-btn"));
    await waitFor(() => {
      expect(screen.getByText("云端周报汇总")).toBeTruthy();
      expect(screen.queryByText("本机每日巡检")).toBeNull();
    });
    cleanup();

    // 打开设置弹窗时也默认恢复面向本机，保留本地 Worktree / 本地自定义供应商入口
    useHarnessStore.getState().setModalOpen("settings", true);
    render(<SettingsModal />);
    expect(useHarnessStore.getState().configTargetMode).toBe("local-daemon");
    expect(screen.getByText("Git Worktree")).toBeTruthy();
    cleanup();

    // 打开自定义弹窗默认回显本机指令，并可切换至云端指令
    useHarnessStore.getState().setModalOpen("customize", true);
    render(<CustomizeModal />);
    expect(screen.getByDisplayValue("本机全局指令")).toBeTruthy();
    fireEvent.click(screen.getByTestId("config-scope-cloud-btn"));
    await waitFor(() => {
      expect(screen.getByDisplayValue("云端全局指令")).toBeTruthy();
    });
  });
});
