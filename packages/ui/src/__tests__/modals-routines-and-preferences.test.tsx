// @vitest-environment happy-dom
import React from "react";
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
import type { HarnessSettings, RoutineDefinition, SessionSummary } from "@tracking-harness/protocol";
import { createBrowserPlatformBridge } from "../bridge/platform-bridge.js";
import { WorkbenchLayout } from "../components/WorkbenchLayout.js";
import { CustomizeModal, RoutinesModal, SettingsModal } from "../components/Modals.js";
import { useHarnessStore } from "../store/useHarnessStore.js";
import {
  registerUiWorkbenchHooks,
  setComposerInputValue
} from "./helpers/ui-test-helpers.js";

registerUiWorkbenchHooks();

describe("packages/ui form state sync & feedback", () => {
  const baseSettings: HarnessSettings = {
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
  };

  it("Customize 回显服务端已保存的系统指令，并给出保存结果", async () => {
    const call = vi.fn(async (method: string, params?: unknown) => {
      if (method === "settings.update") {
        return { ...baseSettings, ...(params as Partial<HarnessSettings>) };
      }
      return {};
    });
    useHarnessStore.setState({
      client: { call } as never,
      settings: { ...baseSettings, systemInstructions: "Always answer in concise Chinese." },
      customizeModalOpen: true,
      skills: [],
      memories: []
    });

    render(<CustomizeModal />);
    const textarea = screen.getByDisplayValue("Always answer in concise Chinese.");
    expect(textarea).toBeTruthy();
    const saveBtn = screen.getByText("保存指令") as HTMLButtonElement;
    // 未修改时禁用保存按钮 (#635)
    expect(saveBtn.disabled).toBe(true);

    fireEvent.change(textarea, { target: { value: "Always answer in concise Chinese v2." } });
    expect(saveBtn.disabled).toBe(false);
    fireEvent.click(saveBtn);
    await waitFor(() => {
      expect(useHarnessStore.getState().toastMessage?.text).toBe("已保存自定义系统指令");
    });
    expect(call).toHaveBeenCalledWith("settings.update", {
      systemInstructions: "Always answer in concise Chinese v2."
    });
  });

  it("Routines 空表单提交按钮禁用且不调用保存 (#703)", () => {
    const upsertRoutine = vi.fn(async () => {});
    useHarnessStore.setState({ routinesModalOpen: true, routines: [], upsertRoutine });

    render(<RoutinesModal />);
    const submitBtn = screen.getByRole("button", { name: "添加例行任务" }) as HTMLButtonElement;
    expect(submitBtn.disabled).toBe(true);
    fireEvent.click(submitBtn);

    expect(upsertRoutine).not.toHaveBeenCalled();
  });

  it("Routines 非法 Cron 报错位于右列 Cron 容器下方、禁用提交键且不发送 RPC (#703)", () => {
    const upsertRoutine = vi.fn(async () => {});
    useHarnessStore.setState({ routinesModalOpen: true, routines: [], upsertRoutine });

    render(<RoutinesModal />);
    const nameLabel = screen.getByText("任务名称");
    const cronLabel = screen.getByText("定时 Cron（可选）");
    const promptLabel = screen.getByText("任务提示词");
    const nameInput = screen.getByLabelText("例行任务名称");
    const cronInput = screen.getByLabelText("Cron 表达式");
    const promptInput = screen.getByLabelText("例行任务提示词");
    const submitBtn = screen.getByRole("button", { name: "添加例行任务" }) as HTMLButtonElement;

    expect(nameLabel.getAttribute("for")).toBe("routine-name-input");
    expect(nameInput.id).toBe("routine-name-input");
    expect(cronLabel.getAttribute("for")).toBe("routine-cron-input");
    expect(cronInput.id).toBe("routine-cron-input");
    expect(promptLabel.getAttribute("for")).toBe("routine-prompt-input");
    expect(promptInput.id).toBe("routine-prompt-input");

    fireEvent.change(nameInput, {
      target: { value: "Invalid Cron Probe" }
    });
    fireEvent.change(cronInput, {
      target: { value: "not a cron at all" }
    });
    fireEvent.blur(cronInput);
    fireEvent.change(promptInput, {
      target: { value: "Should be blocked" }
    });

    const errorEl = screen.getByTestId("routine-cron-error");
    expect(errorEl.textContent).toContain("Cron 表达式格式无效");
    expect(errorEl.textContent).toContain("0 9 * * *");
    expect(errorEl.textContent).toContain("手动/Webhook 触发");
    expect(errorEl.textContent).not.toContain("Invalid cron expression");
    expect(errorEl.textContent).not.toMatch(/configuration entry|illegal characters|CronPattern/i);
    // 错误提示位于右列 Cron 容器内，紧贴 Cron 输入框 (#703)
    expect(nameInput.closest(".grid-cols-2")).toBeTruthy();
    expect(nameInput.closest(".grid-cols-2")).toBe(cronInput.closest(".grid-cols-2"));
    expect(errorEl.parentElement).toBe(cronInput.parentElement);
    expect(cronInput.getAttribute("aria-invalid")).toBe("true");
    expect(submitBtn.disabled).toBe(true);
    fireEvent.click(submitBtn);
    expect(screen.queryByText("例行任务已添加。")).toBeNull();
    expect(upsertRoutine).not.toHaveBeenCalled();

    // 修正为合法 Cron 后应立即清除行内错误并解除提交键禁用
    fireEvent.change(cronInput, { target: { value: "0 9 * * *" } });
    expect(screen.queryByTestId("routine-cron-error")).toBeNull();
    expect(cronInput.getAttribute("aria-invalid")).toBe("false");
    expect(submitBtn.disabled).toBe(false);
  });

  it("Routines 修正非法 Cron 或清空为手动触发后可正常保存", async () => {
    const upsertRoutine = vi.fn(async () => {});
    useHarnessStore.setState({ routinesModalOpen: true, routines: [], upsertRoutine });

    render(<RoutinesModal />);
    fireEvent.change(screen.getByLabelText("例行任务名称"), {
      target: { value: "Recovered Routine" }
    });
    const cronInput = screen.getByLabelText("Cron 表达式");
    fireEvent.change(cronInput, {
      target: { value: "99 * * * *" }
    });
    fireEvent.change(screen.getByLabelText("例行任务提示词"), {
      target: { value: "Run check" }
    });
    fireEvent.click(screen.getByText("添加例行任务"));
    expect(screen.getByTestId("routine-cron-error")).toBeTruthy();
    expect(upsertRoutine).not.toHaveBeenCalled();

    fireEvent.change(cronInput, { target: { value: "*/5 * * * *" } });
    expect(screen.queryByTestId("routine-cron-error")).toBeNull();
    expect(cronInput.getAttribute("aria-invalid")).toBe("false");

    fireEvent.click(screen.getByText("添加例行任务"));
    await waitFor(() => {
      expect(useHarnessStore.getState().toastMessage?.text).toBe("例行任务已添加。");
    });
    expect(upsertRoutine).toHaveBeenCalledWith(
      expect.objectContaining({
        name: "Recovered Routine",
        prompt: "Run check",
        scheduleCron: "*/5 * * * *",
        scheduleTimezone: "Asia/Shanghai"
      })
    );

    // 创建成功后表单自动收起 (#555)，再次点开「新建例行任务」并清空 Cron 作为手动例行任务应放行并传 undefined
    fireEvent.click(screen.getByTestId("routine-toggle-form-btn"));
    fireEvent.change(screen.getByLabelText("例行任务名称"), {
      target: { value: "Manual Routine" }
    });
    fireEvent.change(screen.getByLabelText("Cron 表达式"), { target: { value: "" } });
    fireEvent.change(screen.getByLabelText("例行任务提示词"), {
      target: { value: "Manual run" }
    });
    fireEvent.click(screen.getByText("添加例行任务"));
    await waitFor(() => {
      expect(upsertRoutine).toHaveBeenCalledTimes(2);
    });
    expect(upsertRoutine).toHaveBeenLastCalledWith(
      expect.objectContaining({
        name: "Manual Routine",
        scheduleCron: undefined,
        scheduleTimezone: undefined
      })
    );
  });

  it("Routines 新建表单默认不勾选 Webhook，仅在显式勾选后提交 webhookEnabled: true，并在关闭重开后恢复默认关闭", async () => {
    const realUpsertRoutine = useHarnessStore.getState().upsertRoutine;
    const upsertRoutine = vi.fn(async () => {});
    useHarnessStore.setState({ routinesModalOpen: true, routines: [], upsertRoutine });

    try {
      render(<RoutinesModal />);
      const getWebhookSwitch = () => screen.getByRole("switch", { name: "启用 Webhook 触发" });
      const isWebhookOn = () => getWebhookSwitch().getAttribute("aria-checked") === "true";

      expect(isWebhookOn()).toBe(false);

      fireEvent.change(screen.getByLabelText("例行任务名称"), {
        target: { value: "Daily Summary" }
      });
      fireEvent.change(screen.getByLabelText("例行任务提示词"), {
        target: { value: "Summarize commits" }
      });
      fireEvent.click(screen.getByText("添加例行任务"));

      await waitFor(() => {
        expect(upsertRoutine).toHaveBeenCalledTimes(1);
      });
      expect(upsertRoutine).toHaveBeenCalledWith(
        expect.objectContaining({
          name: "Daily Summary",
          prompt: "Summarize commits",
          webhookEnabled: false
        })
      );

      // 首次提交后表单自动收起 (#555)，重新展开后勾选并通过关闭按钮关闭再打开，应重置为未勾选
      fireEvent.click(screen.getByTestId("routine-toggle-form-btn"));
      fireEvent.click(getWebhookSwitch());
      expect(isWebhookOn()).toBe(true);
      fireEvent.click(screen.getByLabelText("关闭弹窗"));
      expect(useHarnessStore.getState().routinesModalOpen).toBe(false);

      act(() => {
        useHarnessStore.getState().setModalOpen("routines", true);
      });
      expect(isWebhookOn()).toBe(false);

      // 勾选后经 store 直接关闭（如 Esc / 遮罩 / triggerRoutine）再打开，同样应重置为未勾选
      fireEvent.click(getWebhookSwitch());
      expect(isWebhookOn()).toBe(true);
      act(() => {
        useHarnessStore.getState().setModalOpen("routines", false);
      });
      act(() => {
        useHarnessStore.getState().setModalOpen("routines", true);
      });
      expect(isWebhookOn()).toBe(false);

      // 显式勾选并提交后，payload 的 webhookEnabled 为 true；提交后自动收起，重新展开后开关恢复默认关闭
      fireEvent.click(getWebhookSwitch());
      expect(isWebhookOn()).toBe(true);
      fireEvent.change(screen.getByLabelText("例行任务名称"), {
        target: { value: "Webhook Release Watch" }
      });
      fireEvent.change(screen.getByLabelText("例行任务提示词"), {
        target: { value: "Deploy preview on webhook" }
      });
      fireEvent.click(screen.getByText("添加例行任务"));

      await waitFor(() => {
        expect(upsertRoutine).toHaveBeenCalledTimes(2);
      });
      expect(upsertRoutine).toHaveBeenLastCalledWith(
        expect.objectContaining({
          name: "Webhook Release Watch",
          prompt: "Deploy preview on webhook",
          webhookEnabled: true
        })
      );
      expect(screen.queryByTestId("routine-editor-form")).toBeNull();
      fireEvent.click(screen.getByTestId("routine-toggle-form-btn"));
      expect(isWebhookOn()).toBe(false);
    } finally {
      useHarnessStore.setState({ upsertRoutine: realUpsertRoutine });
    }
  });

  it("Routines 列表行区分 Webhook 开启状态并展示一行提示词摘要", () => {
    useHarnessStore.setState({
      routinesModalOpen: true,
      routines: [
        {
          id: "r-cron-only",
          name: "Cron Only Job",
          prompt: "Run nightly lint\nand unit tests",
          scheduleCron: "0 2 * * *",
          webhookEnabled: false,
          enabled: true,
          workspaceId: "default",
          lastStatus: "idle"
        },
        {
          id: "r-webhook-on",
          name: "External Webhook Job",
          prompt: "Handle external CI dispatch",
          scheduleCron: "0 9 * * *",
          webhookEnabled: true,
          enabled: true,
          workspaceId: "default",
          lastStatus: "success"
        }
      ]
    });

    render(<RoutinesModal />);
    // 已有例行任务时表单默认收起 (#555)，点开「新建例行任务」后可核对时区标注
    expect(screen.queryByTestId("routine-editor-form")).toBeNull();
    fireEvent.click(screen.getByTestId("routine-toggle-form-btn"));
    expect(screen.getByTestId("routine-cron-timezone").textContent).toBe("北京时间");

    const offRow = within(screen.getByTestId("routine-item-r-cron-only"));
    expect(offRow.getByText("Cron Only Job")).toBeTruthy();
    expect(offRow.queryByTestId("routine-webhook-badge")).toBeNull();
    expect(offRow.queryByText("Webhook 已启用")).toBeNull();
    expect(offRow.getByTestId("routine-prompt-summary").textContent).toBe(
      "Run nightly lint and unit tests"
    );
    expect(offRow.getByText("Cron：0 2 * * *（北京时间） · 状态：空闲")).toBeTruthy();

    const onRow = within(screen.getByTestId("routine-item-r-webhook-on"));
    expect(onRow.getByText("External Webhook Job")).toBeTruthy();
    expect(onRow.getByTestId("routine-webhook-badge").textContent).toBe("Webhook 已启用");
    expect(onRow.getByTestId("routine-prompt-summary").textContent).toBe(
      "Handle external CI dispatch"
    );
    expect(onRow.getByText("Cron：0 9 * * *（北京时间） · 状态：成功")).toBeTruthy();
  });

  it("Routines 弹窗保留自定义时区标注与存量任务默认北京时间展示 (#409)", async () => {
    const prev = useHarnessStore.getState();
    const upsertRoutine = vi.fn(async () => {});
    useHarnessStore.setState({
      routinesModalOpen: true,
      routines: [
        {
          id: "r-utc-custom",
          name: "UTC Cron Job",
          prompt: "Run in UTC",
          scheduleCron: "0 9 * * *",
          scheduleTimezone: "UTC",
          webhookEnabled: false,
          enabled: true,
          workspaceId: "default",
          lastStatus: "idle"
        }
      ],
      upsertRoutine
    });

    try {
      render(<RoutinesModal />);
      const utcRow = within(screen.getByTestId("routine-item-r-utc-custom"));
      expect(utcRow.getByText("Cron：0 9 * * *（UTC） · 状态：空闲")).toBeTruthy();

      fireEvent.click(utcRow.getByRole("button", { name: "编辑例行任务 UTC Cron Job" }));
      expect(screen.getByTestId("routine-cron-timezone").textContent).toBe("UTC");
      fireEvent.click(screen.getByRole("button", { name: "保存修改" }));

      await waitFor(() => {
        expect(upsertRoutine).toHaveBeenCalledWith(
          expect.objectContaining({
            id: "r-utc-custom",
            scheduleCron: "0 9 * * *",
            scheduleTimezone: "UTC"
          })
        );
      });
    } finally {
      useHarnessStore.setState({
        routinesModalOpen: prev.routinesModalOpen,
        routines: prev.routines,
        upsertRoutine: prev.upsertRoutine
      });
    }
  });

  it("Routines 弹窗支持启停切换、保留原 ID 编辑更新、Webhook URL 复制与报错告警 (#77)", async () => {
    const prev = useHarnessStore.getState();
    const origClipboard = navigator.clipboard;
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText }
    });

    try {
      const routinesState: RoutineDefinition[] = [
        {
          id: "rtn-edit-1",
          name: "Release Gate",
          prompt: "Check CI and release tags",
          scheduleCron: "0 */6 * * *",
          webhookEnabled: true,
          enabled: true,
          workspaceId: "ws-prod",
          lastStatus: "idle"
        }
      ];
      let currentRoutines: RoutineDefinition[] = [...routinesState];
      const upsertRoutine = vi.fn(async (next: RoutineDefinition) => {
        currentRoutines = currentRoutines.map((r) => (r.id === next.id ? next : r));
        useHarnessStore.setState({ routines: currentRoutines });
      });
      const triggerRoutine = vi.fn(async () => {
        throw new Error("No enabled model configured");
      });
      const deleteRoutine = vi.fn(async () => {});

      useHarnessStore.setState({
        routinesModalOpen: true,
        activeWorkspaceId: "ws-prod",
        client: { getBaseUrl: () => "http://127.0.0.1:17721" } as never,
        routines: currentRoutines,
        upsertRoutine,
        triggerRoutine,
        deleteRoutine
      });

      render(<RoutinesModal />);
      const row = within(screen.getByTestId("routine-item-rtn-edit-1"));

      // 1) Webhook URL 展示与一键复制
      const expectedUrl = "http://127.0.0.1:17721/webhooks/rtn-edit-1?workspaceId=ws-prod";
      expect(row.getByTestId("routine-webhook-url").textContent).toBe(expectedUrl);
      fireEvent.click(row.getByRole("button", { name: "复制 Release Gate 的 Webhook URL" }));
      await waitFor(() => {
        expect(writeText).toHaveBeenCalledWith(expectedUrl);
        expect(row.getByText("已复制")).toBeTruthy();
      });

      // 2) 暂停与恢复切换即时调用 upsertRoutine 并展示 paused 徽章与弱化态
      fireEvent.click(row.getByRole("switch", { name: "暂停例行任务 Release Gate" }));
      await waitFor(() => {
        expect(upsertRoutine).toHaveBeenCalledWith(
          expect.objectContaining({ id: "rtn-edit-1", enabled: false })
        );
        expect(row.getByTestId("routine-paused-badge").textContent).toBe("已暂停");
        expect(screen.getByTestId("routine-item-rtn-edit-1").style.opacity).toBe("0.72");
      });

      // 3) 编辑模式：回填字段、修改名称与 Cron 并保留原 id 与 enabled: false 状态
      fireEvent.click(row.getByRole("button", { name: "编辑例行任务 Release Gate" }));
      expect(screen.getByText("编辑例行任务")).toBeTruthy();
      expect((screen.getByLabelText("例行任务名称") as HTMLInputElement).value).toBe("Release Gate");
      fireEvent.change(screen.getByLabelText("例行任务名称"), {
        target: { value: "Release Gate v2" }
      });
      fireEvent.change(screen.getByLabelText("Cron 表达式"), {
        target: { value: "0 */4 * * *" }
      });
      fireEvent.click(screen.getByRole("button", { name: "保存修改" }));

      await waitFor(() => {
        expect(upsertRoutine).toHaveBeenLastCalledWith(
          expect.objectContaining({
            id: "rtn-edit-1",
            name: "Release Gate v2",
            scheduleCron: "0 */4 * * *",
            scheduleTimezone: "Asia/Shanghai",
            enabled: false,
            webhookEnabled: true
          })
        );
        expect(useHarnessStore.getState().toastMessage?.text).toBe("例行任务已更新。");
      });

      // 4) 编辑模式 Cancel 重置并收起表单 (#555)；恢复启用并检验操作失败时以 role="alert" 提示
      const updatedRow = within(screen.getByTestId("routine-item-rtn-edit-1"));
      fireEvent.click(updatedRow.getByRole("button", { name: "编辑例行任务 Release Gate v2" }));
      expect(screen.getByText("编辑例行任务")).toBeTruthy();
      fireEvent.click(screen.getByRole("button", { name: "取消编辑例行任务" }));
      expect(screen.queryByTestId("routine-editor-form")).toBeNull();

      fireEvent.click(updatedRow.getByRole("switch", { name: "启用例行任务 Release Gate v2" }));
      await waitFor(() => {
        expect(updatedRow.queryByTestId("routine-paused-badge")).toBeNull();
      });

      expect(updatedRow.getByRole("button", { name: "删除例行任务 Release Gate v2" })).toBeTruthy();
      fireEvent.click(updatedRow.getByRole("button", { name: "运行例行任务 Release Gate v2" }));
      const alertBox = await screen.findByRole("alert");
      expect(alertBox.textContent).toContain("No enabled model configured");
    } finally {
      Object.defineProperty(navigator, "clipboard", { configurable: true, value: origClipboard });
      useHarnessStore.setState({
        routinesModalOpen: prev.routinesModalOpen,
        activeWorkspaceId: prev.activeWorkspaceId,
        client: prev.client,
        routines: prev.routines,
        upsertRoutine: prev.upsertRoutine,
        triggerRoutine: prev.triggerRoutine,
        deleteRoutine: prev.deleteRoutine
      });
    }
  });

  it("Routines 弹窗在 upsert 返回一次性 webhookSecret 时展示密钥卡片、支持复制与隐藏并在关闭时清除 (#431)", async () => {
    const prev = useHarnessStore.getState();
    const origClipboard = navigator.clipboard;
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText }
    });

    try {
      const issuedSecret = `whs_${"a".repeat(48)}`;
      const upsertRoutine = vi.fn(async (next: RoutineDefinition) => ({
        ...next,
        webhookSecret: next.webhookEnabled ? issuedSecret : undefined
      }));
      useHarnessStore.setState({
        routinesModalOpen: true,
        routines: [],
        upsertRoutine
      });

      render(<RoutinesModal />);
      fireEvent.click(screen.getByLabelText("启用 Webhook 触发"));
      fireEvent.change(screen.getByLabelText("例行任务名称"), {
        target: { value: "Secret Notice Job" }
      });
      fireEvent.change(screen.getByLabelText("例行任务提示词"), {
        target: { value: "Verify webhook secret banner" }
      });
      fireEvent.click(screen.getByText("添加例行任务"));

      const banner = await screen.findByTestId("routine-webhook-secret-banner");
      expect(banner.textContent).toContain("Secret Notice Job");
      expect(screen.getByTestId("routine-webhook-secret-value").textContent).toBe(issuedSecret);

      fireEvent.click(screen.getByTestId("routine-copy-webhook-secret-btn"));
      await waitFor(() => {
        expect(writeText).toHaveBeenCalledWith(issuedSecret);
        expect(screen.getByTestId("routine-copy-webhook-secret-btn").textContent).toContain("已复制");
      });

      fireEvent.click(screen.getByTestId("routine-dismiss-webhook-secret-btn"));
      expect(screen.queryByTestId("routine-webhook-secret-banner")).toBeNull();

      // 再次展开新建表单触发生成密钥后关闭弹窗并重开，不应残留旧密钥卡片
      fireEvent.click(screen.getByTestId("routine-toggle-form-btn"));
      fireEvent.click(screen.getByLabelText("启用 Webhook 触发"));
      fireEvent.change(screen.getByLabelText("例行任务名称"), {
        target: { value: "Secret Reset Job" }
      });
      fireEvent.change(screen.getByLabelText("例行任务提示词"), {
        target: { value: "Ensure banner clears on close" }
      });
      fireEvent.click(screen.getByText("添加例行任务"));
      await screen.findByTestId("routine-webhook-secret-banner");

      fireEvent.click(screen.getByLabelText("关闭弹窗"));
      act(() => {
        useHarnessStore.getState().setModalOpen("routines", true);
      });
      expect(screen.queryByTestId("routine-webhook-secret-banner")).toBeNull();
    } finally {
      Object.defineProperty(navigator, "clipboard", { configurable: true, value: origClipboard });
      useHarnessStore.setState({
        routinesModalOpen: prev.routinesModalOpen,
        routines: prev.routines,
        upsertRoutine: prev.upsertRoutine
      });
    }
  });

  it("Settings 连接失败时在弹窗内展示错误，即使未加载 settings 也可见网关输入", async () => {
    useHarnessStore.setState({
      settingsModalOpen: true,
      settings: null,
      connected: false,
      connectionError: null,
      setServerUrl: vi.fn(async () => {
        useHarnessStore.setState({ connected: false, connectionError: "Failed to fetch" });
      })
    });

    render(<SettingsModal />);
    fireEvent.change(screen.getByPlaceholderText(/http:\/\/127\.0\.0\.1:14310 或/), {
      target: { value: "http://127.0.0.1:19999" }
    });
    fireEvent.click(screen.getByText("连接"));

    expect(await screen.findByText("连接失败：Failed to fetch")).toBeTruthy();
  });

  it("断线顶部状态条提供 Retry 按钮，以当前网关地址重新初始化", async () => {
    const init = vi.fn(async () => {});
    const bridge = createBrowserPlatformBridge({ isDesktop: true, platform: "windows" });
    useHarnessStore.setState({
      init,
      connected: false,
      connectionError: "Failed to fetch",
      client: { getBaseUrl: () => "http://127.0.0.1:19999", call: vi.fn(async () => ({})) } as never,
      sessions: [],
      activeSessionId: null,
      settings: baseSettings
    });

    render(<WorkbenchLayout platformBridge={bridge} />);
    init.mockClear();
    fireEvent.click(screen.getByText("重试"));

    expect(init).toHaveBeenCalledWith("http://127.0.0.1:19999");
  });
});

describe("packages/ui 模态弹窗 aria-modal、初始焦点、Tab 焦点圈定与关闭归还 (#25)", () => {
  const setupWorkbench = () => {
    useHarnessStore.setState({
      init: vi.fn(async () => {}),
      connected: true,
      openPanels: [],
      sideChatOpen: false,
      searchModalOpen: false,
      customizeModalOpen: false,
      routinesModalOpen: false,
      settingsModalOpen: false,
      routines: [],
      skills: [],
      memories: [],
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
      sessions: [
        {
          id: "sess-modal-1",
          title: "Modal Focus Trap Session",
          status: "idle",
          permissionMode: "auto",
          workspaceRoot: "/repo",
          lastSeq: 1,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString()
        }
      ],
      activeSessionId: "sess-modal-1",
      messages: []
    });
    const bridge = createBrowserPlatformBridge({ isDesktop: false, platform: "web" });
    return render(<WorkbenchLayout platformBridge={bridge} />);
  };

  it("Search / Customize / Routines / Settings 均声明 aria-modal=true、打开移入初始焦点、隔离背景并在关闭后归还焦点", () => {
    const { container } = setupWorkbench();

    const cases: Array<{
      getTrigger: () => HTMLElement;
      dialogName: string;
      checkInitialFocus: (dialog: HTMLElement) => void;
    }> = [
      {
        getTrigger: () => screen.getByRole("button", { name: "搜索" }),
        dialogName: "搜索对话",
        checkInitialFocus: (dialog) => {
          expect(document.activeElement).toBe(
            within(dialog).getByRole("textbox", { name: "搜索对话" })
          );
        }
      },
      {
        getTrigger: () => screen.getByRole("button", { name: "自定义" }),
        dialogName: "自定义指令、Skills 与记忆",
        checkInitialFocus: (dialog) => {
          expect(document.activeElement).toBe(
            within(dialog).getByPlaceholderText(/定义编码规范/)
          );
        }
      },
      {
        getTrigger: () => screen.getByRole("button", { name: "例行任务" }),
        dialogName: "后台例行任务与自动化",
        checkInitialFocus: (dialog) => {
          expect(document.activeElement).toBe(within(dialog).getByLabelText("例行任务名称"));
        }
      },
      {
        getTrigger: () => screen.getByTitle("设置"),
        dialogName: "设置",
        checkInitialFocus: (dialog) => {
          expect(document.activeElement).toBe(within(dialog).getByLabelText("搜索设置"));
        }
      }
    ];

    for (const c of cases) {
      const trigger = c.getTrigger();
      trigger.focus();
      expect(document.activeElement).toBe(trigger);

      fireEvent.click(trigger);

      const dialog = screen.getByRole("dialog", { name: c.dialogName });
      expect(dialog.getAttribute("aria-modal")).toBe("true");
      expect(dialog.contains(document.activeElement)).toBe(true);
      expect(document.activeElement).not.toBe(trigger);
      c.checkInitialFocus(dialog);

      // 背景工作台容器必须被 inert + aria-hidden 隔离
      expect(container.hasAttribute("inert")).toBe(true);
      expect(container.getAttribute("aria-hidden")).toBe("true");

      // Esc 关闭后恢复背景可交互性，并将焦点归还触发按钮
      fireEvent.keyDown(window, { key: "Escape" });
      expect(screen.queryByRole("dialog", { name: c.dialogName })).toBeNull();
      expect(container.hasAttribute("inert")).toBe(false);
      expect(container.getAttribute("aria-hidden")).toBeNull();
      expect(document.activeElement).toBe(trigger);
    }
  });

  it("Routines 弹窗圈定 Tab / Shift+Tab 循环并拦截 focusin 逃逸，右键菜单仍保持可交互", () => {
    const { container } = setupWorkbench();
    const routinesBtn = screen.getByRole("button", { name: "例行任务" });
    routinesBtn.focus();
    fireEvent.click(routinesBtn);

    const dialog = screen.getByRole("dialog", { name: "后台例行任务与自动化" });
    // 表单展开时顶栏不渲染冗余「收起表单」按钮 (#703)
    expect(within(dialog).queryByTestId("routine-toggle-form-btn")).toBeNull();
    const closeBtn = within(dialog).getByRole("button", { name: "关闭弹窗" });
    const routineNameInput = within(dialog).getByLabelText("例行任务名称");
    const cancelBtn = within(dialog).getByRole("button", { name: "取消新建例行任务" });

    expect(document.activeElement).toBe(routineNameInput);

    // 首控件（header 关闭弹窗按钮）按 Shift+Tab 回绕到尾控件（空表单下提交键禁用，尾控件为取消按钮）
    closeBtn.focus();
    fireEvent.keyDown(window, { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(cancelBtn);

    // 尾控件按 Tab 回绕到首控件，连续循环不逃逸
    for (let i = 0; i < 6; i++) {
      fireEvent.keyDown(window, { key: "Tab" });
      expect(dialog.contains(document.activeElement)).toBe(true);
      expect(document.activeElement).toBe(closeBtn);

      fireEvent.keyDown(window, { key: "Tab", shiftKey: true });
      expect(dialog.contains(document.activeElement)).toBe(true);
      expect(document.activeElement).toBe(cancelBtn);
    }

    // 即使外部尝试 focusin 到背景按钮，也必须被立刻拉回 dialog 内
    const browserToggle = container.querySelector(
      'button[title="打开/关闭内置浏览器 / noVNC"]'
    ) as HTMLElement;
    expect(browserToggle).toBeTruthy();
    fireEvent.focusIn(browserToggle);
    expect(dialog.contains(document.activeElement)).toBe(true);

    // 弹窗内打开右键菜单不应被标记为 inert
    fireEvent.contextMenu(routineNameInput, { clientX: 200, clientY: 200 });
    const menu = screen.getByRole("menu", { name: "上下文菜单" });
    expect(menu.closest("[inert]")).toBeNull();
    // 先按 Esc 关闭右键菜单，弹窗仍保持打开；再按 Esc 才关闭弹窗
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("menu")).toBeNull();
    expect(screen.getByRole("dialog", { name: "后台例行任务与自动化" })).toBeTruthy();

    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(routinesBtn);
  });

  it("LeftSidebar 删除确认弹窗在 StrictMode 下保留确认按钮 autoFocus 并隔离背景侧栏", () => {
    useHarnessStore.setState({
      init: vi.fn(async () => {}),
      connected: true,
      sessions: [
        {
          id: "sess-del-focus",
          title: "Delete Focus Guard",
          status: "idle",
          permissionMode: "auto",
          workspaceRoot: "/repo",
          lastSeq: 1,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString()
        }
      ],
      activeSessionId: "sess-del-focus",
      sessionGroups: [],
      settings: null
    });

    const bridge = createBrowserPlatformBridge({ isDesktop: false, platform: "web" });
    const { container } = render(
      <React.StrictMode>
        <WorkbenchLayout platformBridge={bridge} />
      </React.StrictMode>
    );

    const sidebar = screen.getByLabelText("左侧导航栏");
    const sessionRowBtn = within(sidebar).getByRole("button", { name: "Delete Focus Guard" });
    sessionRowBtn.focus();
    // 使用键盘快捷键 d 触发删除确认弹窗
    fireEvent.keyDown(sessionRowBtn, { key: "d" });

    const delDialog = screen.getByRole("dialog", { name: "删除对话" });
    expect(delDialog.getAttribute("aria-modal")).toBe("true");
    expect(document.activeElement).toBe(within(delDialog).getByRole("button", { name: "确认删除" }));
    expect(container.hasAttribute("inert")).toBe(true);

    // 取消关闭后焦点归还原会话行按钮
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "删除对话" })).toBeNull();
    expect(container.hasAttribute("inert")).toBe(false);
    expect(document.activeElement).toBe(sessionRowBtn);
  });
});

describe("packages/ui 外观与交互偏好、异步任务通知与 Desktop 防休眠（Issue #97）", () => {
  const PREFS_KEY = "tracking-harness:ui-prefs";
  const realMatchMedia = window.matchMedia;
  const realNotification = window.Notification;
  const realInit = useHarnessStore.getState().init;
  const realSendMessage = useHarnessStore.getState().sendMessage;

  afterEach(() => {
    cleanup();
    localStorage.clear();
    document.documentElement.classList.remove("dark");
    document.documentElement.style.removeProperty("--prose-font-scale");
    delete document.documentElement.dataset.fontScale;
    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      writable: true,
      value: realMatchMedia
    });
    Object.defineProperty(window, "Notification", {
      configurable: true,
      writable: true,
      value: realNotification
    });
    useHarnessStore.setState({
      init: realInit,
      sendMessage: realSendMessage,
      platformBridge: null,
      themePreference: "light",
      theme: "light",
      fontSizePreset: "md",
      viewDensity: "normal",
      sendShortcut: "enter",
      notificationsEnabled: true,
      preventSleepEnabled: true,
      preventSleepActive: false,
      activeSessionId: null,
      activeSessionStatus: "idle",
      pendingInterrupt: null,
      sessionError: null,
      sessions: [],
      messages: [],
      settings: null
    });
    vi.restoreAllMocks();
  });

  const baseSettings: HarnessSettings = {
    activeModelId: "m-pref",
    providers: [{ id: "p-pref", name: "Mock", type: "mock", enabled: true }],
    models: [
      {
        id: "m-pref",
        providerId: "p-pref",
        provider: "mock",
        model: "mock-1",
        label: "Mock 1",
        enabled: true,
        reasoningEffort: "medium",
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
  };

  it("支持 Settings 主题三态（light/dark/system）、正文字号缩放、持久化，并在 Web 端隐藏 Desktop 防休眠开关", async () => {
    let mediaMatches = false;
    const listeners = new Set<(e: MediaQueryListEvent) => void>();
    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      writable: true,
      value: vi.fn().mockImplementation((query: string) => ({
        matches: query.includes("dark") ? mediaMatches : false,
        media: query,
        onchange: null,
        addEventListener: (_type: string, cb: (e: MediaQueryListEvent) => void) => listeners.add(cb),
        removeEventListener: (_type: string, cb: (e: MediaQueryListEvent) => void) => listeners.delete(cb),
        addListener: (cb: (e: MediaQueryListEvent) => void) => listeners.add(cb),
        removeListener: (cb: (e: MediaQueryListEvent) => void) => listeners.delete(cb),
        dispatchEvent: vi.fn()
      }))
    });

    const ts = new Date().toISOString();
    useHarnessStore.setState({
      init: vi.fn(async () => {}),
      connected: true,
      settings: baseSettings,
      sessions: [
        {
          id: "sess-pref-web",
          title: "Pref Web",
          status: "idle",
          permissionMode: "auto",
          workspaceRoot: "/repo",
          lastSeq: 1,
          createdAt: ts,
          updatedAt: ts
        }
      ],
      activeSessionId: "sess-pref-web",
      messages: [
        {
          id: "ast-pref-1",
          role: "assistant",
          text: "Hello typography scale",
          toolCalls: [],
          diffs: [],
          artifacts: [],
          createdAt: ts
        }
      ]
    });

    const webBridge = createBrowserPlatformBridge({ isDesktop: false, platform: "web" });
    render(<WorkbenchLayout platformBridge={webBridge} />);

    // 打开 Settings：Web 端应隐藏 Desktop 防休眠选项，但显示外观与偏好分区
    fireEvent.click(screen.getByTitle("设置"));
    const appearanceSection = await screen.findByTestId("settings-appearance-section");
    expect(within(appearanceSection).queryByTestId("desktop-prevent-sleep-row")).toBeNull();

    // 切换主题为 system（此时系统为浅色，应保持浅色），随后模拟系统切为深色
    fireEvent.click(within(appearanceSection).getByTestId("theme-option-system"));
    expect(useHarnessStore.getState().themePreference).toBe("system");
    expect(useHarnessStore.getState().theme).toBe("light");
    expect(document.documentElement.classList.contains("dark")).toBe(false);

    mediaMatches = true;
    // 同步重新通过 setThemePreference("system") 触发系统偏好解析，验证 system -> dark 跟随生效
    act(() => {
      useHarnessStore.getState().setThemePreference("system");
    });
    expect(useHarnessStore.getState().theme).toBe("dark");
    expect(document.documentElement.classList.contains("dark")).toBe(true);

    // 正文字号默认选中「标准」(14px / 0.875)，切换各档位并校验 CSS 变量与持久化
    const fontSmBtn = within(appearanceSection).getByTestId("font-size-option-sm");
    const fontMdBtn = within(appearanceSection).getByTestId("font-size-option-md");
    const fontLgBtn = within(appearanceSection).getByTestId("font-size-option-lg");
    const fontXlBtn = within(appearanceSection).getByTestId("font-size-option-xl");
    expect(fontSmBtn.textContent).toBe("小");
    expect(fontSmBtn.getAttribute("title")).toContain("12px");
    expect(fontMdBtn.textContent).toBe("标准");
    expect(fontMdBtn.getAttribute("title")).toContain("14px");
    expect(fontMdBtn.getAttribute("aria-checked")).toBe("true");
    expect(fontLgBtn.textContent).toBe("大");
    expect(fontLgBtn.getAttribute("title")).toContain("16px");
    expect(fontXlBtn.textContent).toBe("特大");
    expect(fontXlBtn.getAttribute("title")).toContain("18px");

    fireEvent.click(fontSmBtn);
    expect(document.documentElement.style.getPropertyValue("--prose-font-scale")).toBe("0.75");
    expect(document.documentElement.dataset.fontScale).toBe("sm");

    fireEvent.click(fontXlBtn);
    expect(document.documentElement.style.getPropertyValue("--prose-font-scale")).toBe("1.125");
    expect(document.documentElement.dataset.fontScale).toBe("xl");

    fireEvent.click(fontLgBtn);
    expect(document.documentElement.style.getPropertyValue("--prose-font-scale")).toBe("1");
    expect(document.documentElement.dataset.fontScale).toBe("lg");

    // 对话视图密度默认选中「标准」，切换为「详细」并校验 store 与持久化
    expect(
      within(appearanceSection).getByTestId("view-density-option-normal").getAttribute("aria-checked")
    ).toBe("true");
    fireEvent.click(within(appearanceSection).getByTestId("view-density-option-verbose"));
    expect(useHarnessStore.getState().viewDensity).toBe("verbose");

    const saved = JSON.parse(localStorage.getItem(PREFS_KEY) ?? "{}") as Record<string, unknown>;
    expect(saved.themePreference).toBe("system");
    expect(saved.theme).toBe("dark");
    expect(saved.fontSizePreset).toBe("lg");
    expect(saved.viewDensity).toBe("verbose");

    // 侧栏账户菜单内包含三档主题切换且与设置页双向同步 (#345)
    fireEvent.click(screen.getByRole("button", { name: "关闭弹窗" }));
    fireEvent.click(screen.getByTestId("sidebar-account-trigger"));
    expect(screen.getByTestId("sidebar-theme-option-system").getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(screen.getByTestId("sidebar-theme-option-light"));
    expect(useHarnessStore.getState().theme).toBe("light");
    expect(useHarnessStore.getState().themePreference).toBe("light");
  });

  it("发送键支持 Enter 与 Ctrl+Enter 切换，并拦截中文 IME 组合态回车误发送", async () => {
    const sentContents: string[] = [];
    const sendSpy = vi.fn(async (content: string) => {
      sentContents.push(content);
      return true;
    });
    const ts = new Date().toISOString();
    useHarnessStore.setState({
      init: vi.fn(async () => {}),
      connected: true,
      settings: baseSettings,
      sendMessage: sendSpy,
      sessions: [
        {
          id: "sess-ime-97",
          title: "IME Check",
          status: "idle",
          permissionMode: "auto",
          workspaceRoot: "/repo",
          lastSeq: 0,
          createdAt: ts,
          updatedAt: ts
        }
      ],
      activeSessionId: "sess-ime-97",
      activeSessionStatus: "idle"
    });

    const bridge = createBrowserPlatformBridge({ isDesktop: false, platform: "web" });
    render(<WorkbenchLayout platformBridge={bridge} />);

    const textarea = screen.getByTestId("composer-input");

    // 1. 默认 Enter 模式：IME 组合态回车（isComposing / compositionStart / keyCode=229）不得触发发送
    setComposerInputValue(textarea, "nihao");
    fireEvent.keyDown(textarea, { key: "Enter", isComposing: true });
    fireEvent.compositionStart(textarea);
    fireEvent.keyDown(textarea, { key: "Enter" });
    fireEvent.keyDown(textarea, { key: "Enter", keyCode: 229 });
    expect(sentContents).toEqual([]);

    // 2. 结束组合后按 Enter 正常发送
    fireEvent.compositionEnd(textarea);
    setComposerInputValue(textarea, "你好");
    fireEvent.keyDown(textarea, { key: "Enter" });
    await waitFor(() => expect(sentContents).toEqual(["你好"]));

    // 3. 在 Settings 切换发送键为 Ctrl+Enter：普通 Enter 不发送，Ctrl+Enter 正常发送（且组词期间仍拦截）
    fireEvent.click(screen.getByTitle("设置"));
    const appearanceSection = await screen.findByTestId("settings-appearance-section");
    expect(appearanceSection.textContent).not.toContain("IME 输入法候选回车保护");
    fireEvent.click(within(appearanceSection).getByTestId("send-shortcut-option-ctrl_enter"));
    fireEvent.click(screen.getByRole("button", { name: "关闭弹窗" }));

    expect(screen.queryByTestId("composer-send-shortcut-hint")).toBeNull();
    expect(screen.getByRole("button", { name: "发送消息" }).getAttribute("title")).toContain("Ctrl+Enter");
    expect(textarea.getAttribute("data-send-shortcut")).toBe("ctrl_enter");

    setComposerInputValue(textarea, "Line 1");
    fireEvent.keyDown(textarea, { key: "Enter" });
    await act(async () => {
      await Promise.resolve();
    });
    expect(sentContents).toEqual(["你好"]);

    // IME 组合态下按 Ctrl+Enter 也不得误发送
    fireEvent.compositionStart(textarea);
    fireEvent.keyDown(textarea, { key: "Enter", ctrlKey: true });
    expect(sentContents).toEqual(["你好"]);
    fireEvent.compositionEnd(textarea);

    fireEvent.keyDown(textarea, { key: "Enter", ctrlKey: true });
    await waitFor(() => expect(sentContents).toEqual(["你好", "Line 1"]));
  });

  it("浏览器通知仅在待授权时显示授权按钮，授权成功后保留开关但不显示状态徽章 (#447)", async () => {
    const notification = {
      permission: "default" as NotificationPermission,
      requestPermission: vi.fn(async () => {
        notification.permission = "granted";
        return "granted";
      })
    };
    Object.defineProperty(window, "Notification", {
      configurable: true,
      writable: true,
      value: notification
    });
    useHarnessStore.setState({
      platformBridge: createBrowserPlatformBridge({ isDesktop: false, platform: "web" }),
      notificationsEnabled: true,
      settings: baseSettings,
      settingsModalOpen: true,
      settingsFocusSection: "appearance"
    });

    render(<SettingsModal />);
    const toggle = screen.getByRole("switch", { name: "开启系统通知" });
    const row = toggle.closest('[data-setting-anchor="appearance-notifications"]') as HTMLElement;
    expect(row.textContent).toBe("系统通知允许浏览器通知");

    fireEvent.click(within(row).getByRole("button", { name: "允许浏览器通知" }));

    await waitFor(() => expect(row.textContent).toBe("系统通知"));
    expect(notification.requestPermission).toHaveBeenCalledTimes(1);
    expect(toggle.getAttribute("aria-checked")).toBe("true");
  });

  it("窗口失焦时触发双端异步任务通知（聚焦静默、可开关控制），并验证 Desktop 运行中防休眠启停闭环", async () => {
    const browserNotifications: Array<{ title: string; body?: string; tag?: string }> = [];
    class MockNotification {
      static permission: NotificationPermission = "granted";
      static requestPermission = vi.fn(async () => "granted" as NotificationPermission);
      onclick: (() => void) | null = null;
      close = vi.fn();
      constructor(title: string, options?: NotificationOptions) {
        browserNotifications.push({ title, body: options?.body, tag: options?.tag });
      }
    }
    Object.defineProperty(window, "Notification", {
      configurable: true,
      writable: true,
      value: MockNotification
    });

    const ts = new Date().toISOString();
    const sess: SessionSummary = {
      id: "sess-notify-97",
      title: "Long Build Task",
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "/repo",
      lastSeq: 0,
      createdAt: ts,
      updatedAt: ts
    };

    // A. Web 端：窗口聚焦时不发通知；失焦时发 Browser Notification；关闭开关后不发
    const webBridge = createBrowserPlatformBridge({ isDesktop: false, platform: "web" });
    useHarnessStore.setState({
      init: vi.fn(async () => {}),
      connected: true,
      platformBridge: webBridge,
      settings: baseSettings,
      sessions: [sess],
      activeSessionId: sess.id,
      activeSessionStatus: "idle",
      lastSeenSeq: 0,
      notificationsEnabled: true
    });

    const hasFocusSpy = vi.spyOn(document, "hasFocus").mockReturnValue(true);

    // 聚焦期间完成任务 -> 不发系统通知
    act(() => {
      useHarnessStore.getState().applyEventEnvelope({
        seq: 1,
        sessionId: sess.id,
        runId: "r1",
        timestamp: ts,
        event: { type: "session.status", status: "running" }
      });
      useHarnessStore.getState().applyEventEnvelope({
        seq: 2,
        sessionId: sess.id,
        runId: "r1",
        timestamp: ts,
        event: { type: "session.status", status: "idle" }
      });
    });
    expect(browserNotifications).toHaveLength(0);

    // 窗口失焦期间：进入审批 / 澄清 / 接管 / 完成 / 异常均只发送一次去重通知
    hasFocusSpy.mockReturnValue(false);
    act(() => {
      useHarnessStore.getState().applyEventEnvelope({
        seq: 3,
        sessionId: sess.id,
        runId: "r2",
        timestamp: ts,
        event: { type: "session.status", status: "running" }
      });
      useHarnessStore.getState().applyEventEnvelope({
        seq: 4,
        sessionId: sess.id,
        runId: "r2",
        timestamp: ts,
        event: { type: "session.status", status: "awaiting_approval", reason: "Approve bash" }
      });
      // 紧接着的 approval.requested 不应重复弹通知
      useHarnessStore.getState().applyEventEnvelope({
        seq: 5,
        sessionId: sess.id,
        runId: "r2",
        timestamp: ts,
        event: {
          type: "approval.requested",
          interruptId: "int-1",
          toolName: "bash",
          args: {},
          description: "Approve bash",
          allowedDecisions: ["approve", "reject"]
        }
      });
      useHarnessStore.getState().applyEventEnvelope({
        seq: 6,
        sessionId: sess.id,
        runId: "r2",
        timestamp: ts,
        event: { type: "session.status", status: "error", reason: "Quota exceeded" }
      });
    });
    await waitFor(() => expect(browserNotifications).toHaveLength(2));
    expect(browserNotifications[0]!.title).toContain("需要工具审批");
    expect(browserNotifications[1]!.title).toContain("任务执行失败");

    // 关闭通知开关后不再触发
    useHarnessStore.getState().setNotificationsEnabled(false);
    act(() => {
      useHarnessStore.getState().applyEventEnvelope({
        seq: 7,
        sessionId: sess.id,
        runId: "r3",
        timestamp: ts,
        event: { type: "session.status", status: "running" }
      });
      useHarnessStore.getState().applyEventEnvelope({
        seq: 8,
        sessionId: sess.id,
        runId: "r3",
        timestamp: ts,
        event: { type: "session.status", status: "idle" }
      });
    });
    expect(browserNotifications).toHaveLength(2);

    // B. Desktop 端：通过 IPlatformBridge 调用原生通知与防休眠（仅 running 激活，结束后释放）
    const desktopNotifySpy = vi.fn(async (_payload: { title: string; body: string; tag?: string }) => {});
    const preventSleepSpy = vi.fn(async (_enabled: boolean, _reason?: string) => {});
    const desktopBridge = createBrowserPlatformBridge({
      isDesktop: true,
      platform: "windows",
      sendNotification: desktopNotifySpy,
      setPreventSleep: preventSleepSpy
    });

    useHarnessStore.setState({
      init: vi.fn(async () => {}),
      notificationsEnabled: true,
      preventSleepEnabled: true,
      activeSessionStatus: "idle"
    });
    render(<WorkbenchLayout platformBridge={desktopBridge} />);

    // Settings 弹窗在 Desktop 端显示防休眠开关
    fireEvent.click(screen.getByTitle("设置"));
    expect(await screen.findByTestId("desktop-prevent-sleep-row")).toBeTruthy();

    // 任务启动 -> 激活防休眠
    act(() => {
      useHarnessStore.getState().applyEventEnvelope({
        seq: 9,
        sessionId: sess.id,
        runId: "r4",
        timestamp: ts,
        event: { type: "session.status", status: "running" }
      });
    });
    expect(useHarnessStore.getState().preventSleepActive).toBe(true);
    expect(preventSleepSpy).toHaveBeenLastCalledWith(true, "Tracking Harness agent task running");
    const preventSleepRow = await screen.findByTestId("desktop-prevent-sleep-row");
    expect(within(preventSleepRow).getByRole("switch").getAttribute("aria-checked")).toBe("true");
    expect(preventSleepRow.textContent).toBe("运行时防止系统休眠");

    // 等待澄清 -> 释放防休眠，并发送 Desktop 原生通知
    act(() => {
      useHarnessStore.getState().applyEventEnvelope({
        seq: 10,
        sessionId: sess.id,
        runId: "r4",
        timestamp: ts,
        event: { type: "session.status", status: "awaiting_clarification", reason: "Pick framework" }
      });
    });
    expect(useHarnessStore.getState().preventSleepActive).toBe(false);
    expect(preventSleepSpy).toHaveBeenLastCalledWith(false, undefined);
    await waitFor(() => expect(desktopNotifySpy).toHaveBeenCalledTimes(1));
    expect(desktopNotifySpy.mock.calls[0]![0]).toMatchObject({
      title: expect.stringContaining("需要你补充信息"),
      body: expect.stringContaining("Pick framework")
    });

    // 恢复运行 -> 重新激活防休眠；中止（paused）-> 释放防休眠
    act(() => {
      useHarnessStore.getState().applyEventEnvelope({
        seq: 11,
        sessionId: sess.id,
        runId: "r4",
        timestamp: ts,
        event: { type: "session.status", status: "running" }
      });
    });
    expect(useHarnessStore.getState().preventSleepActive).toBe(true);

    act(() => {
      useHarnessStore.getState().applyEventEnvelope({
        seq: 12,
        sessionId: sess.id,
        runId: "r4",
        timestamp: ts,
        event: { type: "session.status", status: "paused", reason: "Aborted by user" }
      });
    });
    expect(useHarnessStore.getState().preventSleepActive).toBe(false);
    expect(preventSleepSpy).toHaveBeenLastCalledWith(false, undefined);
  });
});
