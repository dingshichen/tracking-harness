// @vitest-environment happy-dom
import {
  act,
  cleanup,
  render,
  screen,
  fireEvent,
  waitFor
} from "@testing-library/react";
import {
  afterEach,
  describe,
  expect,
  it,
  vi
} from "vitest";
import type { SessionSummary } from "@tracking-harness/protocol";
import { createBrowserPlatformBridge } from "../bridge/platform-bridge.js";
import { WorkbenchLayout } from "../components/WorkbenchLayout.js";
import { PendingInterruptCard } from "../components/ChatThread.js";
import { ContextMenuProvider } from "../components/ContextMenu.js";
import { LeftSidebar } from "../components/LeftSidebar.js";
import { resolveSessionControlRole, useHarnessStore } from "../store/useHarnessStore.js";
import {
  registerUiWorkbenchHooks,
  setComposerInputValue
} from "./helpers/ui-test-helpers.js";

registerUiWorkbenchHooks();

describe("#170 远程接管正在运行的云端 Agent：跨端同步、互斥夺权与 Desktop 云端切换", () => {
  const initialStoreSnapshot = useHarnessStore.getState();

  afterEach(() => {
    cleanup();
    useHarnessStore.setState(initialStoreSnapshot, true);
  });

  it("resolveSessionControlRole 准确识别 controller / observer / taken_over 三种状态", () => {
    const baseControl = {
      controllerClientId: "client-a",
      controllerDeviceLabel: "设备 A",
      controlledAt: "2026-11-29T00:00:00.000Z",
      controlEpoch: 1,
      allowRemoteControl: true
    };
    expect(
      resolveSessionControlRole({
        clientId: "client-a",
        activeSessionStatus: "running",
        activeSessionControl: baseControl,
        sessionControlTakenOverBy: null
      })
    ).toBe("controller");
    expect(
      resolveSessionControlRole({
        clientId: "client-b",
        activeSessionStatus: "running",
        activeSessionControl: baseControl,
        sessionControlTakenOverBy: null
      })
    ).toBe("observer");
    expect(
      resolveSessionControlRole({
        clientId: "client-a",
        activeSessionStatus: "running",
        activeSessionControl: { ...baseControl, controllerClientId: "client-b", controlEpoch: 2 },
        sessionControlTakenOverBy: {
          clientId: "client-b",
          deviceLabel: "设备 B",
          takenOverAt: "2026-11-29T00:00:01.000Z"
        }
      })
    ).toBe("taken_over");
    expect(
      resolveSessionControlRole({
        clientId: "client-a",
        activeSessionStatus: "running",
        activeSessionControl: null,
        sessionControlTakenOverBy: null
      })
    ).toBe("controller");
  });

  it("观察者确认接管控制权、接收 control.transferred 进入只读接管态，且禁用中断卡片提交按钮", async () => {
    const now = "2026-11-29T00:00:00.000Z";
    const remoteSession: SessionSummary = {
      id: "sess-remote-1",
      title: "Cloud Long Task",
      status: "running",
      permissionMode: "auto",
      modelId: "m-mock",
      workspaceRoot: "/workspace",
      lastSeq: 3,
      createdAt: now,
      updatedAt: now,
      control: {
        controllerClientId: "client-other",
        controllerDeviceLabel: "设备 A · Safari",
        controlledAt: now,
        controlEpoch: 1,
        allowRemoteControl: true
      }
    };

    const call = vi.fn(async (method: string, params?: Record<string, unknown>) => {
      if (method === "session.takeoverControl") {
        return {
          sessionId: String(params?.sessionId ?? "sess-remote-1"),
          takenOver: true,
          control: {
            controllerClientId: "client-self",
            controllerDeviceLabel: "设备 B · Chrome",
            controlledAt: now,
            controlEpoch: 2
          },
          previousController: remoteSession.control,
          session: {
            ...remoteSession,
            control: {
              controllerClientId: "client-self",
              controllerDeviceLabel: "设备 B · Chrome",
              controlledAt: now,
              controlEpoch: 2
            }
          }
        };
      }
      if (method === "session.context") {
        return { categories: [], totalTokens: 128000, usedTokens: 1200, remainingTokens: 126800 };
      }
      return {};
    });

    useHarnessStore.setState({
      init: vi.fn(async () => {}),
      bootstrapControlCenter: vi.fn(async () => {}),
      leftSidebarOpen: true,
      authStatus: "authenticated",
      connected: true,
      clientId: "client-self",
      deviceLabel: "设备 B · Chrome",
      client: { call, subscribe: () => () => {} } as never,
      sessions: [remoteSession],
      activeCloudSessions: [{ workspaceId: "", workspaceName: "", session: remoteSession }],
      sessionGroups: [],
      activeSessionId: "sess-remote-1",
      activeSessionStatus: "running",
      activeSessionControl: remoteSession.control,
      sessionControlTakenOverBy: null,
      takingOverControl: false,
      settings: {
        activeModelId: "m-mock",
        providers: [{ id: "p-mock", name: "Mock", type: "mock", enabled: true }],
        models: [
          {
            id: "m-mock",
            providerId: "p-mock",
            provider: "mock",
            model: "mock-echo-agent",
            label: "Mock",
            enabled: true,
            reasoningEffort: "medium",
            contextWindowTokens: 128_000,
            maxOutputTokens: 16_384,
            temperature: 0.2,
            fallbackModels: []
          }
        ],
        systemInstructions: "",
        permissionMode: "auto",
        toolPermissionRules: { allow: [], ask: [], deny: [] },
        autocompactThresholdRatio: 0.82,
        autocompactBufferRatio: 0.15,
        mcpServers: [],
        plugins: [],
        disabledSkillIds: [],
        disabledMemoryPaths: [],
        activeGatewayId: "cloud",
        gateways: []
      }
    });

    const bridge = createBrowserPlatformBridge({ isDesktop: false, platform: "web" });
    render(<WorkbenchLayout platformBridge={bridge} />);

    // 运行状态只出现在对话记录行中，不在顶部重复展示；胶囊保持精简不截断，完整接管态放 title (#717)
    expect(screen.queryByTestId("sidebar-running-sessions")).toBeNull();
    const remoteBadge = screen.getByTestId("session-status-badge-sess-remote-1");
    expect(remoteBadge.textContent?.trim()).toBe("运行中");
    expect(remoteBadge.getAttribute("title")).toContain("运行中 · 可接管");

    // 观察者横幅可见，未确认前不弹出危险控制按钮
    expect(screen.getByTestId("remote-control-observer-banner")).toBeTruthy();
    fireEvent.click(screen.getByTestId("remote-control-takeover-btn"));
    expect(screen.getByTestId("remote-control-confirm-bar")).toBeTruthy();

    fireEvent.click(screen.getByTestId("remote-control-confirm-btn"));
    await waitFor(() => {
      expect(call).toHaveBeenCalledWith("session.takeoverControl", {
        sessionId: "sess-remote-1",
        clientId: "client-self",
        deviceLabel: "Web 工作台"
      });
    });

    await waitFor(() => {
      expect(screen.queryByTestId("remote-control-observer-banner")).toBeNull();
    });

    // 收到另一设备的 control.transferred 事件后立即切回只读「已在其他设备被接管」态
    act(() => {
      useHarnessStore.getState().applyEventEnvelope({
        sessionId: "sess-remote-1",
        runId: "run-remote-1",
        seq: 4,
        timestamp: now,
        event: {
          type: "control.transferred",
          controllerClientId: "client-c",
          controllerDeviceLabel: "设备 C · Edge",
          previousControllerClientId: "client-self",
          previousControllerDeviceLabel: "设备 B · Chrome",
          controlEpoch: 3,
          reason: "remote_takeover"
        }
      });
    });

    expect(screen.getByTestId("remote-control-taken-over-banner").textContent).toContain("设备 C · Edge");
    expect(screen.getByTestId("remote-control-reclaim-btn")).toBeTruthy();

    // 当处于只读被接管态时，PendingInterruptCard 也必须禁用所有决策提交按钮
    cleanup();
    useHarnessStore.setState({
      activeSessionId: "sess-remote-1",
      activeSessionStatus: "awaiting_clarification",
      pendingInterrupt: {
        kind: "clarification",
        interruptId: "int-remote-1",
        title: "Need format",
        questions: [
          {
            id: "fmt",
            question: "选择输出格式",
            multiSelect: false,
            allowFreeText: false,
            options: [{ id: "md", label: "Markdown" }]
          }
        ]
      }
    });
    render(<PendingInterruptCard platformBridge={bridge} />);
    expect(screen.getByTestId("interrupt-remote-readonly-notice")).toBeTruthy();
    expect((screen.getByRole("button", { name: "继续" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("非控制端拦截 steerRun/abortRun 并禁用 ApprovalCard 审批按钮；接管控制权后解锁并可提交审批 (#173)", async () => {
    const now = "2026-11-30T00:00:00.000Z";
    const remoteControl = {
      controllerClientId: "client-device-a",
      controllerDeviceLabel: "设备 A · Safari",
      controlledAt: now,
      controlEpoch: 1,
      allowRemoteControl: true
    };
    const approvalSession: SessionSummary = {
      id: "sess-173-approval",
      title: "Approval Handoff",
      status: "awaiting_approval",
      permissionMode: "manual",
      workspaceRoot: "/workspace",
      lastSeq: 4,
      createdAt: now,
      updatedAt: now,
      control: remoteControl
    };

    const call = vi.fn(async (method: string, params?: Record<string, unknown>) => {
      if (method === "session.takeoverControl") {
        return {
          sessionId: String(params?.sessionId ?? approvalSession.id),
          takenOver: true,
          control: {
            controllerClientId: "client-self",
            controllerDeviceLabel: "设备 B · Chrome",
            controlledAt: now,
            controlEpoch: 2,
            allowRemoteControl: true
          },
          previousController: remoteControl,
          session: {
            ...approvalSession,
            control: {
              controllerClientId: "client-self",
              controllerDeviceLabel: "设备 B · Chrome",
              controlledAt: now,
              controlEpoch: 2,
              allowRemoteControl: true
            }
          }
        };
      }
      if (method === "session.resumeApproval") {
        return { resumed: true };
      }
      if (method === "session.steer") {
        return { steerId: "steer-1", queued: true };
      }
      if (method === "session.abort") {
        return { aborted: true };
      }
      return {};
    });

    useHarnessStore.setState({
      init: vi.fn(async () => {}),
      bootstrapControlCenter: vi.fn(async () => {}),
      authStatus: "authenticated",
      connected: true,
      clientId: "client-self",
      deviceLabel: "设备 B · Chrome",
      client: { call, subscribe: () => () => {} } as never,
      sessions: [approvalSession],
      activeSessionId: approvalSession.id,
      activeSessionStatus: "awaiting_approval",
      activeSessionControl: remoteControl,
      sessionControlTakenOverBy: null,
      takingOverControl: false,
      pendingInterrupt: {
        kind: "approval",
        interruptId: "int-appr-173",
        toolName: "write_file",
        args: { file_path: "/demo-173.md", content: "hi" },
        description: "Approve writing /demo-173.md"
      }
    });

    // 非控制端调用 steerRun / abortRun 必须被门店守卫拦截
    await act(async () => {
      await useHarnessStore.getState().steerRun("未接管不应发出的纠偏");
      await useHarnessStore.getState().abortRun();
    });
    expect(call).not.toHaveBeenCalledWith("session.steer", expect.anything());
    expect(call).not.toHaveBeenCalledWith("session.abort", expect.anything());
    expect(useHarnessStore.getState().toastMessage?.text).toContain("当前会话正由其他设备控制");

    // 非控制端渲染 ApprovalCard 必须展示只读提示并禁用「批准执行」「拒绝」
    const bridge = createBrowserPlatformBridge({ isDesktop: false, platform: "web" });
    render(<PendingInterruptCard platformBridge={bridge} />);
    expect(screen.getByTestId("interrupt-remote-readonly-notice")).toBeTruthy();
    expect((screen.getByRole("button", { name: "批准执行" }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole("button", { name: "拒绝" }) as HTMLButtonElement).disabled).toBe(true);

    // 接管控制权后解锁审批卡片并成功提交 session.resumeApproval
    await act(async () => {
      const ok = await useHarnessStore.getState().takeoverSessionControl(approvalSession.id);
      expect(ok).toBe(true);
    });
    await waitFor(() => {
      expect(screen.queryByTestId("interrupt-remote-readonly-notice")).toBeNull();
    });
    const approveBtn = screen.getByRole("button", { name: "批准执行" }) as HTMLButtonElement;
    expect(approveBtn.disabled).toBe(false);
    fireEvent.click(approveBtn);
    await waitFor(() => {
      expect(call).toHaveBeenCalledWith("session.resumeApproval", {
        sessionId: approvalSession.id,
        interruptId: "int-appr-173",
        decision: "approve"
      });
    });

    // 成为控制端后允许在运行态调用 steerRun 与 abortRun
    act(() => {
      useHarnessStore.setState({ activeSessionStatus: "running", pendingInterrupt: null });
    });
    await act(async () => {
      await useHarnessStore.getState().steerRun("接管后合法纠偏");
      await useHarnessStore.getState().abortRun();
    });
    expect(call).toHaveBeenCalledWith("session.steer", {
      sessionId: approvalSession.id,
      content: "接管后合法纠偏"
    });
    expect(call).toHaveBeenCalledWith("session.abort", {
      sessionId: approvalSession.id
    });
  });

  it("Desktop 合并视图中运行中云端会话直接展示在时间线且移除旧运行中区块与切回本机按钮", () => {
    const now = "2026-11-29T00:00:00.000Z";
    const selectSession = vi.fn(async () => {});
    const cloudRunningSession: SessionSummary = {
      id: "sess-cloud-run-1",
      title: "云端后台分析任务",
      status: "running",
      permissionMode: "auto",
      modelId: "m-mock",
      workspaceRoot: "/workspace",
      lastSeq: 5,
      createdAt: now,
      updatedAt: now,
      control: {
        controllerClientId: "web-tab-1",
        controllerDeviceLabel: "Web 浏览器",
        controlledAt: now,
        controlEpoch: 1,
        allowRemoteControl: true
      }
    };

    useHarnessStore.setState({
      leftSidebarOpen: true,
      authStatus: "authenticated",
      clientId: "desktop-client-1",
      platformBridge: createBrowserPlatformBridge({
        isDesktop: true,
        runtimeMode: "local-daemon",
        supportsCloudSessions: true,
        defaultControlCenterUrl: "http://127.0.0.1:17721",
        localDaemonUrl: "http://127.0.0.1:14310",
        requireControlCenterAuth: true
      }),
      executionMode: "local-daemon",
      currentUser: {
        id: "u-1",
        email: "alice@example.com",
        displayName: "Alice",
        platformRole: "user",
        status: "active",
        createdAt: now
      },
      activeOrg: {
        id: "org-1",
        name: "Acme",
        slug: "acme",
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
      workspaces: [],
      activeCloudSessions: [],
      sessions: [cloudRunningSession],
      localSessions: [],
      cloudSessions: [cloudRunningSession],
      sessionOriginById: { [cloudRunningSession.id]: "cloud" },
      sessionGroups: [],
      selectSession
    });

    render(
      <ContextMenuProvider>
        <LeftSidebar />
      </ContextMenuProvider>
    );

    expect(screen.queryByTestId("sidebar-running-sessions")).toBeNull();
    expect(screen.queryByTestId("desktop-session-source-switch")).toBeNull();
    expect(screen.getByTestId("session-cloud-icon-sess-cloud-run-1")).toBeTruthy();
    const cloudRunBadge = screen.getByTestId("session-status-badge-sess-cloud-run-1");
    expect(cloudRunBadge.textContent?.trim()).toBe("运行中");
    expect(cloudRunBadge.getAttribute("title")).toContain("可接管");
    fireEvent.click(screen.getByText("云端后台分析任务"));
    expect(selectSession).toHaveBeenCalledWith("sess-cloud-run-1", true);

    // 账户菜单不包含云端工作区列表和旧「切回本地守护进程」按钮
    fireEvent.click(screen.getByTestId("sidebar-account-trigger"));
    expect(screen.queryByTestId("sidebar-desktop-cloud-workspaces")).toBeNull();
    expect(screen.queryByTestId("sidebar-switch-local-daemon-btn")).toBeNull();
  });

  it("会话 allowRemoteControl 为 false 时展示未开放接管态，隐藏接管按钮并拒绝接管与纠偏/中止 (#210)", async () => {
    const now = "2026-12-01T00:00:00.000Z";
    const closedControl = {
      controllerClientId: "client-device-a",
      controllerDeviceLabel: "设备 A · Safari",
      controlledAt: now,
      controlEpoch: 1,
      allowRemoteControl: false
    };
    const closedSession: SessionSummary = {
      id: "sess-remote-closed-210",
      title: "Closed Remote Control Task",
      status: "running",
      permissionMode: "auto",
      modelId: "m-mock",
      workspaceRoot: "/workspace",
      lastSeq: 3,
      createdAt: now,
      updatedAt: now,
      control: closedControl
    };

    const call = vi.fn(async (method: string) => {
      if (method === "session.takeoverControl") {
        throw new Error("该会话未开启远程接管，无法从其他窗口接手。");
      }
      if (method === "session.context") {
        return { categories: [], totalTokens: 128000, usedTokens: 1200, remainingTokens: 126800 };
      }
      return {};
    });

    useHarnessStore.setState({
      init: vi.fn(async () => {}),
      bootstrapControlCenter: vi.fn(async () => {}),
      leftSidebarOpen: true,
      authStatus: "authenticated",
      connected: true,
      clientId: "client-self",
      deviceLabel: "设备 B · Chrome",
      client: { call, subscribe: () => () => {} } as never,
      sessions: [closedSession],
      sessionGroups: [],
      activeSessionId: closedSession.id,
      activeSessionStatus: "running",
      activeSessionControl: closedControl,
      sessionControlTakenOverBy: null,
      takingOverControl: false,
      settings: {
        activeModelId: "m-mock",
        providers: [{ id: "p-mock", name: "Mock", type: "mock", enabled: true }],
        models: [
          {
            id: "m-mock",
            providerId: "p-mock",
            provider: "mock",
            model: "mock-echo-agent",
            label: "Mock",
            enabled: true,
            reasoningEffort: "medium",
            contextWindowTokens: 128_000,
            maxOutputTokens: 16_384,
            temperature: 0.2,
            fallbackModels: []
          }
        ],
        systemInstructions: "",
        permissionMode: "auto",
        toolPermissionRules: { allow: [], ask: [], deny: [] },
        autocompactThresholdRatio: 0.82,
        autocompactBufferRatio: 0.15,
        mcpServers: [],
        plugins: [],
        disabledSkillIds: [],
        disabledMemoryPaths: [],
        activeGatewayId: "cloud",
        gateways: [],
        worktreePreferences: {
          worktreeBranchPrefix: "th/",
          defaultUseWorktree: false,
          defaultAllowRemoteControl: false
        }
      }
    });

    const bridge = createBrowserPlatformBridge({ isDesktop: false, platform: "web" });
    render(<WorkbenchLayout platformBridge={bridge} />);

    const statusBadge = screen.getByTestId(`session-status-badge-${closedSession.id}`);
    expect(statusBadge.textContent?.trim()).toBe("运行中");
    expect(statusBadge.getAttribute("title")).toContain("运行中 · 未开放接管");
    expect(statusBadge.getAttribute("title")).not.toContain("可接管");

    const observerBanner = screen.getByTestId("remote-control-observer-banner");
    expect(observerBanner.textContent).toContain("未开放远程接管");
    expect(screen.queryByTestId("remote-control-takeover-btn")).toBeNull();
    expect(screen.queryByTestId("remote-control-confirm-bar")).toBeNull();
    expect(screen.queryByLabelText("向运行中的助手发送补充指令")).toBeNull();
    expect(screen.queryByRole("button", { name: "停止" })).toBeNull();

    const composerInput = screen.getByTestId("composer-input");
    expect(composerInput.getAttribute("data-placeholder")).toBe("当前为只读跟随态");
    setComposerInputValue(composerInput, "禁止跨端发送");
    expect((screen.getByRole("button", { name: "发送消息" }) as HTMLButtonElement).disabled).toBe(true);

    let ok = true;
    await act(async () => {
      ok = await useHarnessStore.getState().takeoverSessionControl(closedSession.id);
    });
    expect(ok).toBe(false);
    expect(useHarnessStore.getState().takingOverControl).toBe(false);
    expect(useHarnessStore.getState().toastMessage?.text).toContain(
      "该会话未开启远程接管，无法从其他窗口接手。"
    );
    expect(useHarnessStore.getState().activeSessionControl).toEqual(closedControl);

    await act(async () => {
      await useHarnessStore.getState().steerRun("被拒绝的纠偏");
    });
    expect(useHarnessStore.getState().toastMessage?.text).toBe(
      "该会话未开启远程接管，无法从其他窗口接手。"
    );
    await act(async () => {
      await useHarnessStore.getState().abortRun();
    });
    expect(useHarnessStore.getState().toastMessage?.text).toBe(
      "该会话未开启远程接管，无法从其他窗口接手。"
    );
    expect(call).not.toHaveBeenCalledWith("session.steer", expect.anything());
    expect(call).not.toHaveBeenCalledWith("session.abort", expect.anything());
  });

  it("被接管后原设备点击收回恢复唯一控制权并同步使原接管端退回只读跟随；拦截失权端 sendMessage 与乱序旧 epoch 回滚 (#212)", async () => {
    const now = "2026-12-01T00:00:00.000Z";
    const takenOverControl = {
      controllerClientId: "client-b",
      controllerDeviceLabel: "设备 B · Chrome",
      controlledAt: now,
      controlEpoch: 2,
      allowRemoteControl: true
    };
    const runningSession: SessionSummary = {
      id: "sess-reclaim-212",
      title: "Reclaim Control Task",
      status: "running",
      permissionMode: "auto",
      modelId: "m-mock",
      workspaceRoot: "/workspace",
      lastSeq: 5,
      createdAt: now,
      updatedAt: now,
      control: takenOverControl
    };

    const call = vi.fn(async (method: string, params?: Record<string, unknown>) => {
      if (method === "session.takeoverControl") {
        return {
          sessionId: String(params?.sessionId ?? runningSession.id),
          takenOver: true,
          control: {
            controllerClientId: "client-a",
            controllerDeviceLabel: "Web 工作台",
            controlledAt: now,
            controlEpoch: 3,
            allowRemoteControl: true
          },
          previousController: takenOverControl,
          session: {
            ...runningSession,
            control: {
              controllerClientId: "client-a",
              controllerDeviceLabel: "Web 工作台",
              controlledAt: now,
              controlEpoch: 3,
              allowRemoteControl: true
            }
          }
        };
      }
      if (method === "session.list") {
        // 模拟窗口聚焦迟到的旧 epoch=2 列表响应
        return [{ ...runningSession, control: takenOverControl }];
      }
      if (method === "session.context") {
        return { categories: [], totalTokens: 128000, usedTokens: 1200, remainingTokens: 126800 };
      }
      return {};
    });

    useHarnessStore.setState({
      init: vi.fn(async () => {}),
      bootstrapControlCenter: vi.fn(async () => {}),
      leftSidebarOpen: true,
      authStatus: "authenticated",
      connected: true,
      clientId: "client-a",
      deviceLabel: "设备 A · Safari",
      client: { call, subscribe: () => () => {} } as never,
      sessions: [runningSession],
      sessionGroups: [],
      activeSessionId: runningSession.id,
      activeSessionStatus: "running",
      activeSessionControl: takenOverControl,
      sessionControlTakenOverBy: {
        clientId: "client-b",
        deviceLabel: "设备 B · Chrome",
        takenOverAt: now
      },
      takingOverControl: false,
      settings: {
        activeModelId: "m-mock",
        providers: [{ id: "p-mock", name: "Mock", type: "mock", enabled: true }],
        models: [
          {
            id: "m-mock",
            providerId: "p-mock",
            provider: "mock",
            model: "mock-echo-agent",
            label: "Mock",
            enabled: true,
            reasoningEffort: "medium",
            contextWindowTokens: 128_000,
            maxOutputTokens: 16_384,
            temperature: 0.2,
            fallbackModels: []
          }
        ],
        systemInstructions: "",
        permissionMode: "auto",
        toolPermissionRules: { allow: [], ask: [], deny: [] },
        autocompactThresholdRatio: 0.82,
        autocompactBufferRatio: 0.15,
        mcpServers: [],
        plugins: [],
        disabledSkillIds: [],
        disabledMemoryPaths: [],
        activeGatewayId: "cloud",
        gateways: [],
        worktreePreferences: {
          worktreeBranchPrefix: "th/",
          defaultUseWorktree: false,
          defaultAllowRemoteControl: true
        }
      }
    });

    const bridge = createBrowserPlatformBridge({ isDesktop: false, platform: "web" });
    render(<WorkbenchLayout platformBridge={bridge} />);

    // 1. 原设备 A 处于被接管态：点「重新接管此会话」->「取消」不发 RPC -> 确认收回
    expect(screen.getByTestId("remote-control-taken-over-banner")).toBeTruthy();
    fireEvent.click(screen.getByTestId("remote-control-reclaim-btn"));
    expect(screen.getByTestId("remote-control-confirm-bar")).toBeTruthy();
    fireEvent.click(screen.getByTestId("remote-control-cancel-btn"));
    expect(call).not.toHaveBeenCalledWith("session.takeoverControl", expect.anything());
    expect(screen.getByTestId("remote-control-taken-over-banner")).toBeTruthy();

    fireEvent.click(screen.getByTestId("remote-control-reclaim-btn"));
    fireEvent.click(screen.getByTestId("remote-control-confirm-btn"));

    await waitFor(() => {
      expect(call).toHaveBeenCalledWith("session.takeoverControl", {
        sessionId: runningSession.id,
        clientId: "client-a",
        deviceLabel: "Web 工作台"
      });
    });

    await waitFor(() => {
      expect(screen.queryByTestId("remote-control-taken-over-banner")).toBeNull();
    });
    expect(useHarnessStore.getState().activeSessionControl?.controllerClientId).toBe("client-a");
    expect(useHarnessStore.getState().activeSessionControl?.controlEpoch).toBe(3);
    expect(useHarnessStore.getState().sessionControlTakenOverBy).toBeNull();
    expect(screen.getByLabelText("向运行中的助手发送补充指令")).toBeTruthy();
    expect(screen.getByRole("button", { name: "停止" })).toBeTruthy();

    // 2. 乱序旧 epoch=2 的 refreshSessions 与 control.transferred 不得回滚 epoch=3 控制权
    await act(async () => {
      await useHarnessStore.getState().refreshSessions();
      useHarnessStore.getState().applyEventEnvelope({
        sessionId: runningSession.id,
        runId: "run-stale-212",
        seq: 6,
        timestamp: now,
        event: {
          type: "control.transferred",
          controllerClientId: "client-b",
          controllerDeviceLabel: "设备 B · Chrome",
          previousControllerClientId: "client-a",
          previousControllerDeviceLabel: "设备 A · Safari",
          controlEpoch: 2,
          reason: "remote_takeover"
        }
      });
    });
    expect(useHarnessStore.getState().activeSessionControl?.controllerClientId).toBe("client-a");
    expect(useHarnessStore.getState().activeSessionControl?.controlEpoch).toBe(3);
    expect(useHarnessStore.getState().sessionControlTakenOverBy).toBeNull();
    expect(screen.queryByTestId("remote-control-taken-over-banner")).toBeNull();

    // 3. 切换为设备 B 视角接收 epoch=3 收回广播：实时切回只读被接管态并拦截 steerRun/abortRun/sendMessage
    cleanup();
    useHarnessStore.setState({
      clientId: "client-b",
      deviceLabel: "设备 B · Chrome",
      sessions: [runningSession],
      activeSessionId: runningSession.id,
      activeSessionStatus: "running",
      activeSessionControl: takenOverControl,
      sessionControlTakenOverBy: null,
      client: { call, subscribe: () => () => {} } as never
    });
    render(<WorkbenchLayout platformBridge={bridge} />);

    act(() => {
      useHarnessStore.getState().applyEventEnvelope({
        sessionId: runningSession.id,
        runId: "run-reclaim-212",
        seq: 7,
        timestamp: now,
        event: {
          type: "control.transferred",
          controllerClientId: "client-a",
          controllerDeviceLabel: "Web 工作台",
          previousControllerClientId: "client-b",
          previousControllerDeviceLabel: "设备 B · Chrome",
          controlEpoch: 3,
          reason: "remote_takeover"
        }
      });
    });

    expect(screen.getByTestId("remote-control-taken-over-banner").textContent).toContain("Web 工作台");
    expect(screen.getByTestId("remote-control-reclaim-btn")).toBeTruthy();
    expect(screen.queryByLabelText("向运行中的助手发送补充指令")).toBeNull();
    expect(screen.queryByRole("button", { name: "停止" })).toBeNull();

    await act(async () => {
      await useHarnessStore.getState().steerRun("被收回后非法纠偏");
      await useHarnessStore.getState().abortRun();
    });
    expect(call).not.toHaveBeenCalledWith("session.steer", expect.anything());
    expect(call).not.toHaveBeenCalledWith("session.abort", expect.anything());

    // 会话处于 paused 被接管只读态时，sendMessage 仍被控制权守卫拦截；回合完结进入 idle 后自动解除强制只读锁 (#717)
    act(() => {
      useHarnessStore.setState({ activeSessionStatus: "paused" });
    });
    let sentWhilePausedTakenOver = true;
    await act(async () => {
      sentWhilePausedTakenOver = await useHarnessStore.getState().sendMessage("被接管只读态非法发送");
    });
    expect(sentWhilePausedTakenOver).toBe(false);

    act(() => {
      useHarnessStore.setState({ activeSessionStatus: "idle" });
    });
    expect(screen.queryByTestId("remote-control-taken-over-banner")).toBeNull();
    expect(useHarnessStore.getState().toastMessage?.text).toBe("当前会话正由其他设备控制，请先接管此会话。");
    expect(call).not.toHaveBeenCalledWith("session.send", expect.anything());
  });
});
