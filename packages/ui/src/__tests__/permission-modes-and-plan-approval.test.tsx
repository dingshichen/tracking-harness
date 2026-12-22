// @vitest-environment happy-dom
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createBrowserPlatformBridge } from "../bridge/platform-bridge.js";
import { PendingInterruptCard } from "../components/ChatThread.js";
import { PermissionModeMenu } from "../components/PermissionModeMenu.js";
import { WorkbenchLayout } from "../components/WorkbenchLayout.js";
import { useHarnessStore, type PendingInterruptState } from "../store/useHarnessStore.js";
import {
  REAL_INIT,
  REAL_SHOW_TOAST,
  registerUiWorkbenchHooks,
  setComposerInputValue
} from "./helpers/ui-test-helpers.js";

registerUiWorkbenchHooks();

describe("packages/ui Claude Desktop 5-mode selector, shortcuts & enhanced approval/plan cards (#414)", () => {
  const realClient = useHarnessStore.getState().client;
  const realSubmitApproval = useHarnessStore.getState().submitApproval;
  const realSetPermissionMode = useHarnessStore.getState().setPermissionMode;

  afterEach(() => {
    useHarnessStore.setState({
      client: realClient,
      activeSessionId: null,
      pendingInterrupt: null,
      interruptSubmitting: false,
      interruptError: null,
      submitApproval: realSubmitApproval,
      setPermissionMode: realSetPermissionMode,
      init: REAL_INIT,
      showToast: REAL_SHOW_TOAST
    });
  });

  const bridge = createBrowserPlatformBridge({ isDesktop: false, platform: "web" });

  it("shows only mode labels and selection or policy state, without removing digit quick-select (#446)", () => {
    const onValueChange = vi.fn();
    const onOpenChange = vi.fn();

    render(
      <PermissionModeMenu
        value="auto"
        open={true}
        onOpenChange={onOpenChange}
        onValueChange={onValueChange}
        allowedModes={["auto", "manual", "accept_edits", "plan"]}
      />
    );

    const menu = screen.getByTestId("permission-mode-menu");
    const labels = [
      "Auto - 自动",
      "Manual - 手动确认",
      "Accept Edits - 自动接受编辑",
      "Plan - 规划",
      "Bypass Permissions - 跳过权限（策略已锁定）"
    ];
    expect(screen.getByTestId("composer-permission-mode-trigger").title).toBe("权限模式（Shift+Tab）");
    expect(screen.getByTestId("composer-permission-mode-trigger").textContent).toBe("Auto - 自动");
    expect(menu.textContent).toBe(labels.join(""));

    const options = within(menu).getAllByRole("option");
    expect(options.map((el) => el.textContent)).toEqual(labels);
    expect(options.map((el) => el.getAttribute("data-value"))).toEqual([
      "auto",
      "manual",
      "accept_edits",
      "plan",
      "bypass_permissions"
    ]);
    const selected = within(menu).getByRole("option", { selected: true });
    expect(selected.textContent).toBe("Auto - 自动");
    expect(selected.querySelector("svg[aria-hidden='true']")).toBeTruthy();

    // 组织禁用 bypass_permissions 时应置灰禁用并展示策略已锁定
    const bypassOpt = screen.getByTestId("permission-mode-option-bypass_permissions") as HTMLButtonElement;
    expect(bypassOpt.disabled).toBe(true);
    expect(bypassOpt.textContent).toContain("策略已锁定");

    // 按数字键 5（已锁定）不应触发切换
    fireEvent.keyDown(window, { key: "5" });
    expect(onValueChange).not.toHaveBeenCalled();

    // 按数字键 3 快速选中「自动接受编辑」
    fireEvent.keyDown(window, { key: "3" });
    expect(onValueChange).toHaveBeenCalledWith("accept_edits");
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it("cycles allowed modes via Shift+Tab and handles /mode slash commands including legacy aliases ask/code", async () => {
    const setPermissionMode = vi.fn(async (mode) => {
      if (mode === "plan") throw new Error("该会话无法切换到规划模式");
      useHarnessStore.setState({ pendingSessionPermissionMode: mode });
    });
    const showToast = vi.fn();

    useHarnessStore.setState({
      init: vi.fn(async () => {}),
      authStatus: "authenticated",
      currentUser: {
        id: "u_1",
        email: "dev@test.local",
        displayName: "Dev",
        platformRole: "user",
        status: "active",
        createdAt: "2026-12-06T00:00:00.000Z"
      },
      effectiveCatalog: {
        models: [],
        policy: {
          defaultPermissionMode: "auto",
          allowedPermissionModes: ["auto", "manual", "accept_edits", "plan"],
          deniedTools: [],
          systemInstructionsPrefix: ""
        }
      },
      settings: {
        activeModelId: "m1",
        providers: [{ id: "p1", name: "Mock", type: "mock", enabled: true }],
        models: [
          {
            id: "m1",
            providerId: "p1",
            provider: "mock",
            model: "mock-echo-agent",
            label: "Mock",
            enabled: true,
            reasoningEffort: "high",
            contextWindowTokens: 128_000,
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
      },
      pendingSessionPermissionMode: "auto",
      setPermissionMode,
      showToast
    });

    render(<WorkbenchLayout platformBridge={bridge} />);

    // 1. Shift+Tab 循环切换：auto -> manual -> accept_edits，不提示成功。
    await act(async () => {
      fireEvent.keyDown(window, { key: "Tab", shiftKey: true });
    });
    expect(setPermissionMode).toHaveBeenLastCalledWith("manual");
    expect(showToast).not.toHaveBeenCalled();

    await act(async () => {
      fireEvent.keyDown(window, { key: "Tab", shiftKey: true });
    });
    expect(setPermissionMode).toHaveBeenLastCalledWith("accept_edits");
    expect(showToast).not.toHaveBeenCalled();

    // 菜单切换失败仍显示错误，不改变当前模式。
    const trigger = screen.getByTestId("composer-permission-mode-trigger");
    fireEvent.click(trigger);
    fireEvent.click(screen.getByTestId("permission-mode-option-plan"));
    await waitFor(() => {
      expect(showToast).toHaveBeenLastCalledWith("切换权限模式失败：该会话无法切换到规划模式");
    });
    expect(trigger.getAttribute("data-value")).toBe("accept_edits");

    // 2. 精简直连命令 /auto 与旧语法 /mode ask 均可生效；被组织禁用的 bypass_permissions 弹窗提示拒绝
    const input = screen.getByRole("textbox");
    setComposerInputValue(input, "/auto");
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => {
      expect(setPermissionMode).toHaveBeenLastCalledWith("auto");
    });

    setComposerInputValue(input, "/mode ask");
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => {
      expect(setPermissionMode).toHaveBeenLastCalledWith("manual");
    });

    setComposerInputValue(input, "/bypass_permissions");
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => {
      expect(showToast).toHaveBeenLastCalledWith("权限模式「跳过权限」已被组织策略禁用。");
    });

    setComposerInputValue(input, "/mode bypass_permissions");
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => {
      expect(showToast).toHaveBeenLastCalledWith("权限模式「跳过权限」已被组织策略禁用。");
    });
  });

  it("renders enhanced ApprovalCard with riskReason, session-allow, switch-to-accept-edits, and reject feedback", async () => {
    const submitApproval = vi.fn(async () => {});
    const interrupt: PendingInterruptState = {
      kind: "approval",
      approvalKind: "tool",
      interruptId: "int_tool_1",
      toolName: "write_file",
      args: { file_path: "/src/app.ts", content: "hello" },
      description: "Approve execution of write_file?",
      riskReason: "检测到向敏感路径写入操作，需要人工确认。",
      riskSource: "llm_classifier",
      canAllowForSession: true,
      suggestSwitchMode: "accept_edits"
    };

    useHarnessStore.setState({
      activeSessionId: "sess_ap_1",
      pendingInterrupt: interrupt,
      submitApproval
    });

    render(<PendingInterruptCard platformBridge={bridge} />);

    const card = screen.getByTestId("chat-approval-card");
    expect(within(card).getByTestId("approval-risk-source-badge").textContent).toBe("自动模式风险拦截");
    expect(within(card).getByTestId("approval-risk-reason").textContent).toContain("敏感路径");

    // 本会话始终允许
    fireEvent.click(within(card).getByTestId("approval-allow-session-btn"));
    await waitFor(() => {
      expect(submitApproval).toHaveBeenCalledWith("approve", { rememberForSession: true });
    });

    // 允许并切至自动接受编辑
    fireEvent.click(within(card).getByTestId("approval-switch-accept-edits-btn"));
    await waitFor(() => {
      expect(submitApproval).toHaveBeenCalledWith("approve", {
        switchPermissionMode: "accept_edits"
      });
    });

    // 填写拒绝理由后点击拒绝
    fireEvent.change(within(card).getByTestId("approval-reject-note-input"), {
      target: { value: "请改用环境变量注入" }
    });
    fireEvent.click(within(card).getByRole("button", { name: "拒绝" }));
    await waitFor(() => {
      expect(submitApproval).toHaveBeenCalledWith("reject", { note: "请改用环境变量注入" });
    });
  });

  it("renders PlanApprovalCard with Markdown plan content, target execution mode selection, and revision rejection", async () => {
    const submitApproval = vi.fn(async () => {});
    const interrupt: PendingInterruptState = {
      kind: "approval",
      approvalKind: "plan",
      interruptId: "int_plan_1",
      toolName: "exit_plan_mode",
      args: { title: "权限系统重构", summary: "步骤概览" },
      description: "请审阅实施计划",
      planTitle: "权限系统重构",
      planFilePath: "/plans/permissions.md",
      planContent: "## 实施步骤\n\n- 升级协议枚举\n- 落地分类器",
      canAllowForSession: false,
      suggestSwitchMode: "auto",
      availableTargetModes: ["auto", "accept_edits", "manual"]
    };

    useHarnessStore.setState({
      activeSessionId: "sess_plan_1",
      pendingInterrupt: interrupt,
      submitApproval
    });

    render(<PendingInterruptCard platformBridge={bridge} />);

    const card = screen.getByTestId("chat-plan-approval-card");
    expect(within(card).getByText("实施计划待确认：权限系统重构")).toBeTruthy();
    expect(within(card).getByTestId("plan-approval-file-path").textContent).toBe("/plans/permissions.md");
    expect(within(card).getByTestId("plan-approval-content").textContent).toContain("升级协议枚举");

    // 切换批准后的执行模式为「自动接受编辑」并批准
    fireEvent.click(within(card).getByTestId("plan-target-mode-accept_edits"));
    const approveBtn = within(card).getByTestId("plan-approve-btn");
    expect(approveBtn.textContent).toContain("自动接受编辑");
    fireEvent.click(approveBtn);
    await waitFor(() => {
      expect(submitApproval).toHaveBeenCalledWith("approve", {
        switchPermissionMode: "accept_edits"
      });
    });

    // 输入修改意见后退回继续规划
    fireEvent.change(within(card).getByTestId("plan-revision-feedback-input"), {
      target: { value: "请补充数据库回滚方案" }
    });
    fireEvent.click(within(card).getByTestId("plan-reject-btn"));
    await waitFor(() => {
      expect(submitApproval).toHaveBeenCalledWith("reject", { note: "请补充数据库回滚方案" });
    });
  });
});
