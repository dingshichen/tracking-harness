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
  selectCustomSelectOption,
  setComposerInputValue
} from "./helpers/ui-test-helpers.js";
import { buildMessagesFromEvents } from "../store/helpers/history-event-replay.js";
import type { HarnessEventEnvelope } from "@tracking-harness/protocol";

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

  it("shows mode labels with concise descriptions, focus-visible ring, policy lock state, and digit quick-select (#446, #679)", () => {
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

    const trigger = screen.getByTestId("composer-permission-mode-trigger");
    expect(trigger.title).toBe("权限模式（Shift+Tab）");
    expect(trigger.textContent).toBe("Auto - 自动");
    expect(trigger.className).toContain("focus-visible:ring-2");
    expect(trigger.className).toContain("focus-visible:ring-accent");

    const menu = screen.getByTestId("permission-mode-menu");
    const expectedModes = [
      { value: "auto", label: "Auto - 自动", desc: "由智能体自动判断权限" },
      { value: "manual", label: "Manual - 手动确认", desc: "变更前始终询问确认" },
      { value: "accept_edits", label: "Accept Edits - 自动接受编辑", desc: "自动放行所有文件编辑" },
      { value: "plan", label: "Plan - 规划", desc: "先制定计划再进行变更" },
      { value: "bypass_permissions", label: "Bypass Permissions - 跳过权限（策略已锁定）", desc: "自动放行全部权限检查" }
    ];

    const options = within(menu).getAllByRole("option");
    expect(options.map((el) => el.getAttribute("data-value"))).toEqual(
      expectedModes.map((m) => m.value)
    );
    expectedModes.forEach((m, idx) => {
      expect(options[idx]?.textContent).toContain(m.label);
      expect(options[idx]?.textContent).toContain(m.desc);
    });
    const selected = within(menu).getByRole("option", { selected: true });
    expect(selected.textContent).toContain("Auto - 自动");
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
    expect(screen.getByTestId("slash-mode-item-bypass_permissions").getAttribute("data-policy-locked")).toBe("true");
    expect(screen.getByTestId("slash-mode-locked-bypass_permissions").textContent).toBe("策略已锁定");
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

  it("renders compact PlanApprovalCard with restrained styling, target mode dropdown, WYSIWYG feedback guard, and Enter submit", async () => {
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
      planContent: "## 实施步骤\n\n- 升级协议枚举\n- 落地分类器\n- 补充回归测试\n- 灰度验收\n- 文档更新",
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
    // 外观收敛：不使用强调色外框
    expect(card.className).toContain("border-subtle");
    expect(card.className).not.toContain("border-accent");
    expect(within(card).getByTestId("plan-approval-title").textContent).toBe("权限系统重构");
    expect(within(card).getByTestId("plan-approval-file-path").textContent).toBe("/plans/permissions.md");
    expect(within(card).getByTestId("plan-approval-content").textContent).toContain("升级协议枚举");

    // 切换批准后的执行模式为「自动接受编辑」并批准
    const modeSelect = within(card).getByTestId("plan-target-mode-select");
    selectCustomSelectOption(modeSelect, "accept_edits");
    expect(modeSelect.textContent).toContain("自动接受编辑");

    const rejectBtn = within(card).getByTestId("plan-reject-btn");
    const approveBtn = within(card).getByTestId("plan-approve-btn") as HTMLButtonElement;
    expect(rejectBtn.textContent).toBe("直接退回");
    expect(approveBtn.textContent).toBe("批准执行");
    expect(approveBtn.disabled).toBe(false);

    fireEvent.click(approveBtn);
    await waitFor(() => {
      expect(submitApproval).toHaveBeenCalledWith("approve", {
        switchPermissionMode: "accept_edits"
      });
    });

    // 输入修改意见后：退回按钮变为「发送修改意见」，批准按钮暂禁防误触，按 Enter 提交退回
    const feedbackInput = within(card).getByTestId("plan-revision-feedback-input") as HTMLInputElement;
    fireEvent.change(feedbackInput, {
      target: { value: "请补充数据库回滚方案" }
    });
    expect(within(card).getByTestId("plan-reject-btn").textContent).toBe("发送修改意见");
    expect((within(card).getByTestId("plan-approve-btn") as HTMLButtonElement).disabled).toBe(true);

    fireEvent.keyDown(feedbackInput, { key: "Enter" });
    await waitFor(() => {
      expect(submitApproval).toHaveBeenCalledWith("reject", { note: "请补充数据库回滚方案" });
    });

    // 点击清空图标后恢复「直接退回」并重新启用「批准执行」
    fireEvent.click(within(card).getByTestId("plan-clear-feedback-btn"));
    expect(feedbackInput.value).toBe("");
    expect(within(card).getByTestId("plan-reject-btn").textContent).toBe("直接退回");
    expect((within(card).getByTestId("plan-approve-btn") as HTMLButtonElement).disabled).toBe(false);
  });

  it("opens PlanPreviewPane on right side with bidirectional draft sync, source toggle, expand/exit on approve, and revision auto-refresh", async () => {
    const rpcCall = vi
      .spyOn(realClient, "call")
      .mockImplementation((async (method: string) => {
        if (method === "session.resumeApproval") return { ok: true };
        return {};
      }) as typeof realClient.call);

    try {
    const planInterruptV1: PendingInterruptState = {
      kind: "approval",
      approvalKind: "plan",
      interruptId: "int_plan_v1",
      toolName: "exit_plan_mode",
      args: { title: "搜索索引升级", plan_file_path: "/plans/search-index.md" },
      description: "请审阅实施计划",
      planTitle: "搜索索引升级",
      planFilePath: "/plans/search-index.md",
      planContent: "# 搜索索引升级\n\n## 第一阶段\n- 建立倒排索引\n\n## 第二阶段\n- 双写切换与灰度验证",
      canAllowForSession: false,
      suggestSwitchMode: "auto",
      availableTargetModes: ["auto", "accept_edits", "manual"]
    };

    useHarnessStore.setState({
      client: realClient,
      init: vi.fn(async () => {}),
      authStatus: "authenticated",
      currentUser: {
        id: "u_plan",
        email: "plan@test.local",
        displayName: "PlanUser",
        platformRole: "user",
        status: "active",
        createdAt: "2026-12-22T00:00:00.000Z"
      },
      sessions: [
        {
          id: "sess_plan_flow",
          title: "搜索索引升级会话",
          status: "awaiting_approval",
          permissionMode: "plan",
          workspaceRoot: "/workspace",
          createdAt: "2026-12-22T00:00:00.000Z",
          updatedAt: "2026-12-22T00:00:00.000Z",
          lastSeq: 3
        }
      ],
      activeSessionId: "sess_plan_flow",
      activeSessionStatus: "awaiting_approval",
      messages: [
        {
          id: "msg_ast_plan_1",
          role: "assistant",
          text: "已完成调研并整理实施计划。",
          toolCalls: [
            {
              toolCallId: "tc_plan_1",
              toolName: "exit_plan_mode",
              args: { title: "搜索索引升级", plan_file_path: "/plans/search-index.md" },
              category: "system",
              status: "running"
            }
          ],
          diffs: [],
          artifacts: [],
          createdAt: "2026-12-22T00:00:01.000Z"
        }
      ],
      pendingInterrupt: planInterruptV1,
      rightInspectorOpen: false
    });

    render(<WorkbenchLayout platformBridge={bridge} />);

    // 默认不自动弹开右侧分屏，点击对话内预览区后才在右侧展示更大阅读窗口
    expect(screen.queryByTestId("plan-preview-pane")).toBeNull();
    fireEvent.click(screen.getByTestId("plan-approval-preview-trigger"));

    const pane = screen.getByTestId("plan-preview-pane");
    expect(within(pane).getByTestId("plan-pane-title").textContent).toBe("搜索索引升级");
    expect(within(pane).getByTestId("plan-pane-status-badge").textContent).toBe("待确认");
    expect(within(pane).getByTestId("plan-pane-markdown").textContent).toContain("双写切换与灰度验证");

    // 预览 / 源码切换
    fireEvent.click(within(pane).getByTestId("plan-pane-mode-source"));
    expect(within(pane).getByTestId("plan-pane-source").textContent).toContain("# 搜索索引升级");
    fireEvent.click(within(pane).getByTestId("plan-pane-mode-rendered"));
    expect(within(pane).getByTestId("plan-pane-markdown")).toBeTruthy();

    // 左右双向状态同步：在右侧修改执行模式与意见，左侧紧凑卡片同步反映
    selectCustomSelectOption(within(pane).getByTestId("plan-pane-target-mode-select"), "manual");
    expect(screen.getByTestId("plan-target-mode-select").textContent).toContain("手动确认");

    fireEvent.change(within(pane).getByTestId("plan-pane-revision-feedback-input"), {
      target: { value: "请补充降级开关设计" }
    });
    expect(
      (screen.getByTestId("plan-revision-feedback-input") as HTMLInputElement).value
    ).toBe("请补充降级开关设计");

    // 在右侧点击「发送修改意见」退回：右侧保持打开并转为「修订中」只读态，底部审批栏隐藏
    fireEvent.click(within(pane).getByTestId("plan-pane-reject-btn"));
    await waitFor(() => {
      expect(rpcCall).toHaveBeenCalledWith("session.resumeApproval", {
        sessionId: "sess_plan_flow",
        interruptId: "int_plan_v1",
        decision: "reject",
        note: "请补充降级开关设计"
      });
    });

    await waitFor(() => {
      const updatedPane = screen.getByTestId("plan-preview-pane");
      expect(updatedPane.getAttribute("data-plan-status")).toBe("revising");
      expect(within(updatedPane).getByTestId("plan-pane-status-badge").textContent).toBe("修订中");
      expect(within(updatedPane).queryByTestId("plan-pane-approval-footer")).toBeNull();
    });

    // 新版计划到达时，右侧分屏原地自动刷新为 v2 并恢复底部审批栏
    act(() => {
      useHarnessStore.getState().applyEventEnvelope({
        sessionId: "sess_plan_flow",
        runId: "run_plan_1",
        seq: 10,
        timestamp: "2026-12-22T00:01:00.000Z",
        event: {
          type: "approval.requested",
          interruptId: "int_plan_v2",
          toolName: "exit_plan_mode",
          kind: "plan",
          args: { title: "搜索索引升级 v2" },
          description: "请审阅修订后的实施计划",
          allowedDecisions: ["approve", "reject"],
          planTitle: "搜索索引升级 v2",
          planFilePath: "/plans/search-index.md",
          planContent: "# 搜索索引升级 v2\n\n- 新增降级开关\n- 分阶段双写上线",
          suggestSwitchMode: "accept_edits",
          availableTargetModes: ["auto", "accept_edits", "manual"]
        }
      });
    });

    await waitFor(() => {
      const refreshedPane = screen.getByTestId("plan-preview-pane");
      expect(within(refreshedPane).getByTestId("plan-pane-title").textContent).toBe("搜索索引升级 v2");
      expect(within(refreshedPane).getByTestId("plan-pane-status-badge").textContent).toBe("待确认");
      expect(within(refreshedPane).getByTestId("plan-pane-markdown").textContent).toContain("新增降级开关");
      expect(within(refreshedPane).getByTestId("plan-pane-approval-footer")).toBeTruthy();
    });

    // 将右侧分屏展开至全宽后点击「批准执行」：自动退出全宽退回分屏并保持「已批准」只读对照
    fireEvent.click(screen.getByTestId("pane-expand-toggle-plan"));
    expect(screen.getByTestId("plan-preview-pane").getAttribute("data-pane-expanded")).toBe("true");

    fireEvent.click(screen.getByTestId("plan-pane-approve-btn"));
    await waitFor(() => {
      expect(rpcCall).toHaveBeenCalledWith("session.resumeApproval", {
        sessionId: "sess_plan_flow",
        interruptId: "int_plan_v2",
        decision: "approve",
        switchPermissionMode: "accept_edits"
      });
    });

    await waitFor(() => {
      const approvedPane = screen.getByTestId("plan-preview-pane");
      expect(approvedPane.getAttribute("data-pane-expanded")).toBe("false");
      expect(approvedPane.getAttribute("data-plan-status")).toBe("approved");
      expect(within(approvedPane).getByTestId("plan-pane-status-badge").textContent).toBe("已批准");
      expect(within(approvedPane).getByTestId("plan-pane-approved-mode").textContent).toContain(
        "自动接受编辑"
      );
      expect(within(approvedPane).queryByTestId("plan-pane-approval-footer")).toBeNull();
    });

    // 关闭右侧分屏后，仍可通过助手消息底部的轻量「已批准」回看入口一键重新打开
    fireEvent.click(screen.getByTestId("plan-pane-close-btn"));
    expect(screen.queryByTestId("plan-preview-pane")).toBeNull();

    const reopenBtn = screen.getByTestId("chat-plan-reopen-int_plan_v2");
    expect(reopenBtn.textContent).toContain("搜索索引升级 v2");
    expect(reopenBtn.textContent).toContain("已批准");
    fireEvent.click(reopenBtn);

    const reopenedPane = screen.getByTestId("plan-preview-pane");
    expect(within(reopenedPane).getByTestId("plan-pane-title").textContent).toBe("搜索索引升级 v2");
    expect(reopenedPane.getAttribute("data-plan-status")).toBe("approved");
    } finally {
      rpcCall.mockRestore();
    }
  });

  it("reconstructs approved plan records from history replay for post-session reopening", () => {
    const events: HarnessEventEnvelope[] = [
      {
        sessionId: "sess_hist_plan",
        runId: "run_hist_1",
        seq: 1,
        timestamp: "2026-12-22T00:00:00.000Z",
        event: { type: "message.user", messageId: "u1", content: "规划重构方案", attachments: [] }
      },
      {
        sessionId: "sess_hist_plan",
        runId: "run_hist_1",
        seq: 2,
        timestamp: "2026-12-22T00:00:01.000Z",
        event: {
          type: "tool.started",
          toolCallId: "tc_exit_1",
          toolName: "exit_plan_mode",
          args: { title: "认证服务拆分", plan_file_path: "/plans/auth-split.md", summary: "摘要" },
          category: "system"
        }
      },
      {
        sessionId: "sess_hist_plan",
        runId: "run_hist_1",
        seq: 3,
        timestamp: "2026-12-22T00:00:02.000Z",
        event: {
          type: "approval.requested",
          interruptId: "int_hist_1",
          toolName: "exit_plan_mode",
          kind: "plan",
          args: { title: "认证服务拆分" },
          description: "请审阅计划",
          allowedDecisions: ["approve", "reject"],
          planTitle: "认证服务拆分",
          planFilePath: "/plans/auth-split.md",
          planContent: "## 拆分步骤\n1. 抽离签发模块\n2. 灰度切流"
        }
      },
      {
        sessionId: "sess_hist_plan",
        runId: "run_hist_1",
        seq: 4,
        timestamp: "2026-12-22T00:00:05.000Z",
        event: {
          type: "tool.completed",
          toolCallId: "tc_exit_1",
          toolName: "exit_plan_mode",
          result: "计划「认证服务拆分」已获用户批准，当前执行模式已切换为「自动」（auto）。",
          durationMs: 1200,
          isError: false
        }
      },
      {
        sessionId: "sess_hist_plan",
        runId: "run_hist_1",
        seq: 5,
        timestamp: "2026-12-22T00:00:08.000Z",
        event: { type: "session.status", status: "idle" }
      }
    ];

    const built = buildMessagesFromEvents(events, "idle");
    expect(built.pendingInterrupt).toBeNull();
    expect(built.planRecords).toHaveLength(1);
    expect(built.planRecords[0]).toMatchObject({
      planId: "int_hist_1",
      toolCallId: "tc_exit_1",
      title: "认证服务拆分",
      filePath: "/plans/auth-split.md",
      status: "approved",
      approvedMode: "auto"
    });
    expect(built.planRecords[0]?.messageId).toBeTruthy();
  });
});
