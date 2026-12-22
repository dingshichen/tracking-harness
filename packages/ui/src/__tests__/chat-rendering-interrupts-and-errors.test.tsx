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
import type { HarnessEventEnvelope, HarnessSettings, SessionSummary } from "@tracking-harness/protocol";
import { createBrowserPlatformBridge } from "../bridge/platform-bridge.js";
import { WorkbenchLayout } from "../components/WorkbenchLayout.js";
import { PendingInterruptCard } from "../components/ChatThread.js";
import { CodeBlock, MarkdownContent } from "../components/MarkdownContent.js";
import { useHarnessStore, type PendingInterruptState } from "../store/useHarnessStore.js";
import {
  getComposerInputValue,
  getComposerPlaceholder,
  REAL_INIT,
  REAL_SHOW_TOAST,
  registerUiWorkbenchHooks,
  setComposerInputValue
} from "./helpers/ui-test-helpers.js";

registerUiWorkbenchHooks();

describe("packages/ui PendingInterruptCard 校验、无障碍语义、状态重置与防重提交", () => {
  const realClient = useHarnessStore.getState().client;
  const realClientId = useHarnessStore.getState().clientId;
  const realSubmitClarification = useHarnessStore.getState().submitClarification;
  const realSubmitApproval = useHarnessStore.getState().submitApproval;
  const realSubmitTakeover = useHarnessStore.getState().submitTakeover;

  afterEach(() => {
    useHarnessStore.setState({
      client: realClient,
      clientId: realClientId,
      activeSessionId: null,
      activeSessionStatus: "idle",
      activeSessionControl: null,
      sessionControlTakenOverBy: null,
      pendingInterrupt: null,
      interruptSubmitting: false,
      interruptError: null,
      submitClarification: realSubmitClarification,
      submitApproval: realSubmitApproval,
      submitTakeover: realSubmitTakeover
    });
  });

  const bridge = createBrowserPlatformBridge({ isDesktop: false, platform: "web" });

  it("未选态及纯空白输入时禁止盲目提交空答案，选中预设或输入文本后可提交", async () => {
    const submitClarification = vi.fn(async () => {});
    const interrupt: PendingInterruptState = {
      kind: "clarification",
      interruptId: "int-clarify-1",
      title: "Clarify task scope",
      description: "Please confirm how you want me to proceed.",
      questions: [
        {
          id: "output_format",
          question: "Which output format should be generated?",
          multiSelect: false,
          allowFreeText: true,
          options: [
            { id: "md", label: "Markdown Report", recommended: true },
            { id: "json", label: "Structured JSON" }
          ]
        }
      ]
    };

    useHarnessStore.setState({
      activeSessionId: "sess-clarify-1",
      pendingInterrupt: interrupt,
      interruptSubmitting: false,
      interruptError: null,
      submitClarification
    });

    render(<PendingInterruptCard platformBridge={bridge} />);

    // 1. 初始未选态：单选组、未勾选态、Recommended 徽章存在，Continue 禁用
    expect(screen.getByRole("radiogroup", { name: "Which output format should be generated?" })).toBeTruthy();
    const mdRadio = screen.getByRole("radio", { name: /Markdown Report/ });
    const jsonRadio = screen.getByRole("radio", { name: /Structured JSON/ });
    expect(mdRadio.getAttribute("aria-checked")).toBe("false");
    expect(jsonRadio.getAttribute("aria-checked")).toBe("false");
    expect(within(mdRadio).getByText("推荐")).toBeTruthy();

    const continueBtn = screen.getByRole("button", { name: "继续" }) as HTMLButtonElement;
    expect(continueBtn.disabled).toBe(true);
    fireEvent.click(continueBtn);
    expect(submitClarification).not.toHaveBeenCalled();

    // 2. 纯空格输入依然禁用，按 Enter 不得提交
    const customInput = screen.getByPlaceholderText("或输入自定义偏好...");
    fireEvent.change(customInput, { target: { value: "   " } });
    expect(continueBtn.disabled).toBe(true);
    fireEvent.keyDown(customInput, { key: "Enter" });
    expect(submitClarification).not.toHaveBeenCalled();

    // 3. 点选单选项后，aria-checked 更新、Continue 解锁并提交对应答案
    fireEvent.click(mdRadio);
    expect(mdRadio.getAttribute("aria-checked")).toBe("true");
    expect(jsonRadio.getAttribute("aria-checked")).toBe("false");
    expect(continueBtn.disabled).toBe(false);

    // 4. 在单选输入有效自定义文本会清除预设选中，按 Enter 可直接提交
    fireEvent.change(customInput, { target: { value: "YAML Summary" } });
    expect(mdRadio.getAttribute("aria-checked")).toBe("false");
    fireEvent.keyDown(customInput, { key: "Enter" });
    await waitFor(() => {
      expect(submitClarification).toHaveBeenCalledWith({ output_format: "YAML Summary" });
    });

    // 5. 切回点击预设选项会清空自由文本，并点击 Continue 提交预设选项
    submitClarification.mockClear();
    fireEvent.click(jsonRadio);
    expect((customInput as HTMLInputElement).value).toBe("");
    fireEvent.click(continueBtn);
    await waitFor(() => {
      expect(submitClarification).toHaveBeenCalledWith({ output_format: "json" });
    });
  });

  it("支持多选题提示、逐题澄清、校验及合并预设与自定义答案提交", async () => {
    const submitClarification = vi.fn(async () => {});
    useHarnessStore.setState({
      activeSessionId: "sess-clarify-multi",
      pendingInterrupt: {
        kind: "clarification",
        interruptId: "int-clarify-multi",
        title: "Audit Scope",
        questions: [
          {
            id: "targets",
            question: "Which surfaces should be audited?",
            multiSelect: true,
            allowFreeText: true,
            options: [
              { id: "web", label: "Web Workbench" },
              { id: "desktop", label: "Desktop Shell" }
            ]
          },
          {
            id: "depth",
            question: "Select depth",
            multiSelect: false,
            allowFreeText: false,
            options: [
              { id: "quick", label: "Quick" },
              { id: "full", label: "Full" }
            ]
          }
        ]
      },
      submitClarification
    });

    render(<PendingInterruptCard platformBridge={bridge} />);

    // 1. 初始仅渲染第 1 题，不渲染第 2 题；展示第 1/2 题、下一题（禁用），不展示上一题和继续
    expect(screen.getByText("Which surfaces should be audited?")).toBeTruthy();
    expect(screen.queryByText("Select depth")).toBeNull();
    expect(screen.getByText("可多选")).toBeTruthy();
    expect(screen.getByTestId("clarification-step-counter").textContent).toBe("第 1/2 题");
    expect(screen.queryByTestId("clarification-prev-btn")).toBeNull();
    expect(screen.queryByTestId("clarification-submit-btn")).toBeNull();

    const webCheckbox = screen.getByRole("checkbox", { name: "Web Workbench" });
    const desktopCheckbox = screen.getByRole("checkbox", { name: "Desktop Shell" });
    const nextBtn = screen.getByTestId("clarification-next-btn") as HTMLButtonElement;
    expect(nextBtn.disabled).toBe(true);

    // 2. 勾选第 1 题后解锁「下一题」，取消勾选后再次禁用
    fireEvent.click(webCheckbox);
    expect(webCheckbox.getAttribute("aria-checked")).toBe("true");
    expect(nextBtn.disabled).toBe(false);

    fireEvent.click(webCheckbox);
    expect(webCheckbox.getAttribute("aria-checked")).toBe("false");
    expect(nextBtn.disabled).toBe(true);

    // 3. 勾选两项并填写自由文本后点击「下一题」进入第 2 题
    fireEvent.click(webCheckbox);
    fireEvent.click(desktopCheckbox);
    fireEvent.change(screen.getByPlaceholderText("或输入自定义偏好..."), {
      target: { value: "CLI" }
    });
    fireEvent.click(nextBtn);

    expect(screen.queryByText("Which surfaces should be audited?")).toBeNull();
    expect(screen.getByText("Select depth")).toBeTruthy();
    expect(screen.getByTestId("clarification-step-counter").textContent).toBe("第 2/2 题");
    expect(screen.getByTestId("clarification-prev-btn")).toBeTruthy();
    expect(screen.queryByTestId("clarification-next-btn")).toBeNull();

    const continueBtn = screen.getByTestId("clarification-submit-btn") as HTMLButtonElement;
    expect(continueBtn.disabled).toBe(true);

    // 4. 完成第 2 题后「继续」解锁并合并提交所有答案
    fireEvent.click(screen.getByRole("radio", { name: "Full" }));
    expect(continueBtn.disabled).toBe(false);

    fireEvent.click(continueBtn);
    await waitFor(() => {
      expect(submitClarification).toHaveBeenCalledWith({
        targets: ["web", "desktop", "CLI"],
        depth: "full"
      });
    });
  });

  it("支持三题逐题澄清、未作答回退、修改后进度条跳转与最终答案提交", async () => {
    const submitClarification = vi.fn(async () => {});
    useHarnessStore.setState({
      activeSessionId: "sess-clarify-3steps",
      pendingInterrupt: {
        kind: "clarification",
        interruptId: "int-clarify-3steps",
        title: "Plan Clarification",
        questions: [
          {
            id: "framework",
            question: "Pick framework",
            multiSelect: false,
            allowFreeText: true,
            options: [
              { id: "react", label: "React" },
              { id: "vue", label: "Vue" }
            ]
          },
          {
            id: "styling",
            question: "Pick styling",
            multiSelect: false,
            allowFreeText: false,
            options: [
              { id: "tailwind", label: "Tailwind" },
              { id: "css", label: "CSS Modules" }
            ]
          },
          {
            id: "testing",
            question: "Pick test runner",
            multiSelect: false,
            allowFreeText: false,
            options: [
              { id: "vitest", label: "Vitest" },
              { id: "jest", label: "Jest" }
            ]
          }
        ]
      },
      submitClarification
    });

    render(<PendingInterruptCard platformBridge={bridge} />);

    // 第 1 题选 React 并前进到第 2 题
    fireEvent.click(screen.getByRole("radio", { name: "React" }));
    fireEvent.click(screen.getByTestId("clarification-next-btn"));
    expect(screen.getByTestId("clarification-step-counter").textContent).toBe("第 2/3 题");
    expect(screen.getByText("Pick styling")).toBeTruthy();

    // 第 2 题尚未作答时直接点「上一题」回退，验证第 1 题原答案仍保留
    fireEvent.click(screen.getByTestId("clarification-prev-btn"));
    expect(screen.getByTestId("clarification-step-counter").textContent).toBe("第 1/3 题");
    expect(screen.getByRole("radio", { name: "React" }).getAttribute("aria-checked")).toBe("true");

    // 修改第 1 题为 Vue 后前进到第 2 题并作答、再到第 3 题并作答
    fireEvent.click(screen.getByRole("radio", { name: "Vue" }));
    fireEvent.click(screen.getByTestId("clarification-next-btn"));
    fireEvent.click(screen.getByRole("radio", { name: "Tailwind" }));
    fireEvent.click(screen.getByTestId("clarification-next-btn"));
    expect(screen.getByTestId("clarification-step-counter").textContent).toBe("第 3/3 题");
    fireEvent.click(screen.getByRole("radio", { name: "Vitest" }));

    // 在第 3 题点「上一题」回到第 2 题，修改为 CSS Modules，再通过进度条点第 1 题确认，再直接点进度条第 3 题
    fireEvent.click(screen.getByTestId("clarification-prev-btn"));
    expect(screen.getByTestId("clarification-step-counter").textContent).toBe("第 2/3 题");
    expect(screen.getByRole("radio", { name: "Tailwind" }).getAttribute("aria-checked")).toBe("true");
    fireEvent.click(screen.getByRole("radio", { name: "CSS Modules" }));

    fireEvent.click(screen.getByTestId("clarification-step-dot-0"));
    expect(screen.getByTestId("clarification-step-counter").textContent).toBe("第 1/3 题");
    expect(screen.getByRole("radio", { name: "Vue" }).getAttribute("aria-checked")).toBe("true");

    fireEvent.click(screen.getByTestId("clarification-step-dot-2"));
    expect(screen.getByTestId("clarification-step-counter").textContent).toBe("第 3/3 题");
    expect(screen.getByRole("radio", { name: "Vitest" }).getAttribute("aria-checked")).toBe("true");

    fireEvent.click(screen.getByTestId("clarification-submit-btn"));
    await waitFor(() => {
      expect(submitClarification).toHaveBeenCalledWith({
        framework: "vue",
        styling: "css",
        testing: "vitest"
      });
    });
  });

  it("回退清空第 1 题答案后阻断前进与进度条前跳，重新作答后恢复", () => {
    useHarnessStore.setState({
      activeSessionId: "sess-clarify-clear-back",
      pendingInterrupt: {
        kind: "clarification",
        interruptId: "int-clarify-clear-back",
        title: "Scope Check",
        questions: [
          {
            id: "targets",
            question: "Select targets",
            multiSelect: true,
            allowFreeText: true,
            options: [{ id: "web", label: "Web" }]
          },
          {
            id: "mode",
            question: "Select mode",
            multiSelect: false,
            allowFreeText: false,
            options: [{ id: "fast", label: "Fast" }]
          }
        ]
      }
    });

    render(<PendingInterruptCard platformBridge={bridge} />);

    fireEvent.click(screen.getByRole("checkbox", { name: "Web" }));
    fireEvent.click(screen.getByTestId("clarification-next-btn"));
    expect(screen.getByTestId("clarification-step-counter").textContent).toBe("第 2/2 题");

    // 回退到第 1 题并取消勾选，验证「下一题」和第 2 题进度条均被禁用
    fireEvent.click(screen.getByTestId("clarification-prev-btn"));
    fireEvent.click(screen.getByRole("checkbox", { name: "Web" }));

    const nextBtn = screen.getByTestId("clarification-next-btn") as HTMLButtonElement;
    const dot1 = screen.getByTestId("clarification-step-dot-1") as HTMLButtonElement;
    expect(nextBtn.disabled).toBe(true);
    expect(dot1.disabled).toBe(true);

    // 填写自由文本重新作答后恢复可前进
    fireEvent.change(screen.getByPlaceholderText("或输入自定义偏好..."), {
      target: { value: "Admin" }
    });
    expect(nextBtn.disabled).toBe(false);
    expect(dot1.disabled).toBe(false);
  });

  it("非最后一题在自由文本按 Enter 前进到下一题且不触发提交，只读态全局禁用并拦截翻页与提交", () => {
    const submitClarification = vi.fn(async () => {});
    const questions = [
      {
        id: "q1",
        question: "First question",
        multiSelect: false,
        allowFreeText: true,
        options: [{ id: "a", label: "Option A" }]
      },
      {
        id: "q2",
        question: "Second question",
        multiSelect: false,
        allowFreeText: true,
        options: [{ id: "b", label: "Option B" }]
      }
    ];

    // 1. 控制端（非只读态）：第 1 题自由文本按 Enter 前进到第 2 题且不提交
    useHarnessStore.setState({
      activeSessionId: "sess-clarify-enter",
      activeSessionStatus: "awaiting_clarification",
      activeSessionControl: {
        controllerClientId: "self-client",
        controllerDeviceLabel: "Self",
        controlledAt: "2026-12-07T00:00:00.000Z",
        controlEpoch: 1,
        allowRemoteControl: true
      },
      clientId: "self-client",
      pendingInterrupt: {
        kind: "clarification",
        interruptId: "int-clarify-enter",
        title: "Enter Behavior",
        questions
      },
      submitClarification
    });

    const { unmount } = render(<PendingInterruptCard platformBridge={bridge} />);
    const input1 = screen.getByPlaceholderText("或输入自定义偏好...") as HTMLInputElement;
    expect(input1.disabled).toBe(false);
    fireEvent.change(input1, { target: { value: "Custom A" } });
    fireEvent.keyDown(input1, { key: "Enter" });

    expect(submitClarification).not.toHaveBeenCalled();
    expect(screen.getByTestId("clarification-step-counter").textContent).toBe("第 2/2 题");
    expect(screen.getByText("Second question")).toBeTruthy();
    unmount();

    // 2. 远端只读态（#657）：全局禁用选项、自由输入框、步骤点与翻页/提交按钮，按 Enter 拦截
    useHarnessStore.setState({
      activeSessionControl: {
        controllerClientId: "other-client",
        controllerDeviceLabel: "Other",
        controlledAt: "2026-12-07T00:00:00.000Z",
        controlEpoch: 2,
        allowRemoteControl: true
      },
      pendingInterrupt: {
        kind: "clarification",
        interruptId: "int-clarify-enter-readonly",
        title: "Enter Behavior Readonly",
        questions
      }
    });

    render(<PendingInterruptCard platformBridge={bridge} />);
    const roRadio = screen.getByRole("radio", { name: "Option A" }) as HTMLButtonElement;
    const roInput = screen.getByPlaceholderText("或输入自定义偏好...") as HTMLInputElement;
    const roNext = screen.getByTestId("clarification-next-btn") as HTMLButtonElement;
    expect(roRadio.disabled).toBe(true);
    expect(roInput.disabled).toBe(true);
    expect(roNext.disabled).toBe(true);

    fireEvent.change(roInput, { target: { value: "Custom Readonly" } });
    fireEvent.keyDown(roInput, { key: "Enter" });
    expect(screen.getByTestId("clarification-step-counter").textContent).toBe("第 1/2 题");
    expect(submitClarification).not.toHaveBeenCalled();
  });

  it("多题切换到新 interruptId 时步骤索引与表单状态一并重置", () => {
    useHarnessStore.setState({
      activeSessionId: "sess-clarify-step-reset",
      pendingInterrupt: {
        kind: "clarification",
        interruptId: "int-multi-1",
        title: "First Multi",
        questions: [
          {
            id: "q1",
            question: "Step one",
            multiSelect: false,
            allowFreeText: false,
            options: [{ id: "a", label: "Alpha" }]
          },
          {
            id: "q2",
            question: "Step two",
            multiSelect: false,
            allowFreeText: false,
            options: [{ id: "b", label: "Beta" }]
          }
        ]
      }
    });

    render(<PendingInterruptCard platformBridge={bridge} />);
    fireEvent.click(screen.getByRole("radio", { name: "Alpha" }));
    fireEvent.click(screen.getByTestId("clarification-next-btn"));
    expect(screen.getByTestId("clarification-step-counter").textContent).toBe("第 2/2 题");

    act(() => {
      useHarnessStore.setState({
        pendingInterrupt: {
          kind: "clarification",
          interruptId: "int-multi-2",
          title: "Second Multi",
          questions: [
            {
              id: "q1",
              question: "New step one",
              multiSelect: false,
              allowFreeText: false,
              options: [{ id: "x", label: "X-Ray" }]
            },
            {
              id: "q2",
              question: "New step two",
              multiSelect: false,
              allowFreeText: false,
              options: [{ id: "y", label: "Yankee" }]
            }
          ]
        }
      });
    });

    expect(screen.getByText("Second Multi")).toBeTruthy();
    expect(screen.getByTestId("clarification-step-counter").textContent).toBe("第 1/2 题");
    expect(screen.getByText("New step one")).toBeTruthy();
    expect(screen.getByRole("radio", { name: "X-Ray" }).getAttribute("aria-checked")).toBe("false");
  });

  it("切换 interruptId 时自动重置已选答案与自定义输入", () => {
    useHarnessStore.setState({
      activeSessionId: "sess-clarify-reset",
      pendingInterrupt: {
        kind: "clarification",
        interruptId: "int-first",
        title: "First Step",
        questions: [
          {
            id: "fmt",
            question: "Pick format",
            multiSelect: false,
            allowFreeText: true,
            options: [{ id: "md", label: "Markdown" }]
          }
        ]
      }
    });

    render(<PendingInterruptCard platformBridge={bridge} />);

    fireEvent.click(screen.getByRole("radio", { name: "Markdown" }));
    const input = screen.getByPlaceholderText("或输入自定义偏好...") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "Old custom text" } });
    expect(input.value).toBe("Old custom text");

    // 切换到新中断 ID，本地表单必须完全重置
    act(() => {
      useHarnessStore.setState({
        pendingInterrupt: {
          kind: "clarification",
          interruptId: "int-second",
          title: "Second Step",
          questions: [
            {
              id: "fmt",
              question: "Pick format",
              multiSelect: false,
              allowFreeText: true,
              options: [{ id: "md", label: "Markdown" }]
            }
          ]
        }
      });
    });

    expect(screen.getByText("Second Step")).toBeTruthy();
    const nextRadio = screen.getByRole("radio", { name: "Markdown" });
    const nextInput = screen.getByPlaceholderText("或输入自定义偏好...") as HTMLInputElement;
    const nextContinue = screen.getByRole("button", { name: "继续" }) as HTMLButtonElement;
    expect(nextRadio.getAttribute("aria-checked")).toBe("false");
    expect(nextInput.value).toBe("");
    expect(nextContinue.disabled).toBe(true);
  });

  it("澄清/审批/接管卡片在提交期间禁用按钮防重复点击，且失败时保留卡片并提示错误", async () => {
    let resolveRpc!: () => void;
    let rejectNext = true;
    const fakeCall = vi.fn(
      () =>
        new Promise<{ resumed: boolean }>((resolve, reject) => {
          resolveRpc = () => {
            if (rejectNext) {
              reject(new Error("RPC connection lost"));
            } else {
              resolve({ resumed: true });
            }
          };
        })
    );

    useHarnessStore.setState({
      client: { call: fakeCall } as never,
      activeSessionId: "sess-interrupt-guard",
      pendingInterrupt: {
        kind: "approval",
        interruptId: "int-approval-1",
        toolName: "run_shell",
        args: { command: "pnpm test" },
        description: "Run test suite"
      },
      interruptSubmitting: false,
      interruptError: null
    });

    render(<PendingInterruptCard platformBridge={bridge} />);

    const approveBtn = screen.getByRole("button", { name: "批准执行" }) as HTMLButtonElement;
    const rejectBtn = screen.getByRole("button", { name: "拒绝" }) as HTMLButtonElement;

    // 1. 连续快速点击 Approve Execution，只发出一次 RPC 且两个按钮均进入禁用加载态
    fireEvent.click(approveBtn);
    fireEvent.click(approveBtn);
    fireEvent.click(rejectBtn);

    expect(fakeCall).toHaveBeenCalledTimes(1);
    expect(approveBtn.disabled).toBe(true);
    expect(rejectBtn.disabled).toBe(true);
    expect(approveBtn.getAttribute("aria-busy")).toBe("true");
    expect(useHarnessStore.getState().pendingInterrupt).not.toBeNull();

    // 2. 模拟 RPC 失败：卡片不丢失、显示错误信息并恢复可点击
    await act(async () => {
      resolveRpc();
    });
    await waitFor(() => {
      expect(screen.getByRole("alert").textContent).toContain("RPC connection lost");
    });
    expect(approveBtn.disabled).toBe(false);
    expect(rejectBtn.disabled).toBe(false);
    expect(useHarnessStore.getState().pendingInterrupt?.interruptId).toBe("int-approval-1");

    // 3. 重试成功后自动清空 pendingInterrupt
    rejectNext = false;
    fireEvent.click(approveBtn);
    await act(async () => {
      resolveRpc();
    });
    await waitFor(() => {
      expect(useHarnessStore.getState().pendingInterrupt).toBeNull();
    });

    // 4. 验证 Takeover 卡片同样具备提交中防重与成功后关闭行为（#537 交还继续由右栏统一承担，卡片保留打开与取消）
    act(() => {
      useHarnessStore.setState({
        pendingInterrupt: {
          kind: "takeover",
          interruptId: "int-takeover-1",
          reason: "captcha",
          url: "https://example.com/login",
          message: "Please solve verification"
        },
        interruptSubmitting: false,
        interruptError: null
      });
    });

    expect(screen.queryByRole("button", { name: "交还继续" })).toBeNull();
    const abortBtn = screen.getByRole("button", { name: "取消接管" }) as HTMLButtonElement;

    fireEvent.click(abortBtn);
    fireEvent.click(abortBtn);
    expect(fakeCall).toHaveBeenCalledTimes(3);
    expect(abortBtn.disabled).toBe(true);

    await act(async () => {
      resolveRpc();
    });
    await waitFor(() => {
      expect(useHarnessStore.getState().pendingInterrupt).toBeNull();
    });
  });

  it("澄清卡片在提交中禁用选项与 Continue 防重复点击，失败时保留答案并支持重试", async () => {
    let resolveRpc!: () => void;
    let shouldFail = true;
    const fakeCall = vi.fn(
      () =>
        new Promise<{ resumed: boolean }>((resolve, reject) => {
          resolveRpc = () => {
            if (shouldFail) reject(new Error("Temporary network timeout"));
            else resolve({ resumed: true });
          };
        })
    );

    useHarnessStore.setState({
      client: { call: fakeCall } as never,
      activeSessionId: "sess-clarify-retry",
      pendingInterrupt: {
        kind: "clarification",
        interruptId: "int-clarify-retry",
        title: "Clarify scope",
        questions: [
          {
            id: "fmt",
            question: "Pick output",
            multiSelect: false,
            allowFreeText: false,
            options: [{ id: "md", label: "Markdown Report", recommended: true }]
          }
        ]
      },
      interruptSubmitting: false,
      interruptError: null
    });

    render(<PendingInterruptCard platformBridge={bridge} />);
    const mdRadio = screen.getByRole("radio", { name: /Markdown Report/ }) as HTMLButtonElement;
    const continueBtn = screen.getByRole("button", { name: "继续" }) as HTMLButtonElement;

    fireEvent.click(mdRadio);
    fireEvent.click(continueBtn);
    fireEvent.click(continueBtn);

    expect(fakeCall).toHaveBeenCalledTimes(1);
    expect(continueBtn.disabled).toBe(true);
    expect(continueBtn.getAttribute("aria-busy")).toBe("true");
    expect(mdRadio.disabled).toBe(true);

    await act(async () => {
      resolveRpc();
    });
    await waitFor(() => {
      expect(screen.getByRole("alert").textContent).toContain("Temporary network timeout");
    });
    expect(continueBtn.disabled).toBe(false);
    expect(mdRadio.disabled).toBe(false);
    expect(mdRadio.getAttribute("aria-checked")).toBe("true");

    shouldFail = false;
    fireEvent.click(continueBtn);
    await act(async () => {
      resolveRpc();
    });
    await waitFor(() => {
      expect(useHarnessStore.getState().pendingInterrupt).toBeNull();
    });
  });

  it("无论服务端/历史事件顺序如何，澄清卡片始终将推荐选项排在最上方并保留其余相对顺序 (#481)", async () => {
    const submitClarification = vi.fn(async () => {});
    useHarnessStore.setState({
      activeSessionId: "sess-clarify-order-481",
      pendingInterrupt: {
        kind: "clarification",
        interruptId: "int-order-481",
        title: "选择技术方案",
        questions: [
          {
            id: "db",
            question: "数据库选型",
            multiSelect: false,
            allowFreeText: false,
            options: [
              { id: "sqlite", label: "SQLite" },
              { id: "mysql", label: "MySQL" },
              { id: "pg", label: "PostgreSQL", recommended: true }
            ]
          },
          {
            id: "checks",
            question: "验证范围",
            multiSelect: true,
            allowFreeText: false,
            options: [
              { id: "lint", label: "静态检查" },
              { id: "unit", label: "单元测试", recommended: true },
              { id: "manual", label: "人工回归" },
              { id: "e2e", label: "端到端测试", recommended: true }
            ]
          }
        ]
      },
      submitClarification
    });

    render(<PendingInterruptCard platformBridge={bridge} />);

    // 1. 单选题推荐项排首位，其余选项保持原始顺序
    const radios = screen.getAllByRole("radio");
    expect(radios.map((el) => el.textContent)).toEqual([
      "PostgreSQL推荐",
      "SQLite",
      "MySQL"
    ]);
    fireEvent.click(radios[0]!);
    fireEvent.click(screen.getByTestId("clarification-next-btn"));

    // 2. 多选题多个推荐项均置顶并保持各自相对顺序
    const checkboxes = screen.getAllByRole("checkbox");
    expect(checkboxes.map((el) => el.textContent)).toEqual([
      "单元测试推荐",
      "端到端测试推荐",
      "静态检查",
      "人工回归"
    ]);
    fireEvent.click(checkboxes[0]!);
    fireEvent.click(checkboxes[2]!);
    fireEvent.click(screen.getByTestId("clarification-submit-btn"));

    await waitFor(() => {
      expect(submitClarification).toHaveBeenCalledWith({
        db: "pg",
        checks: ["unit", "lint"]
      });
    });

    // 3. 实时流与历史回放收到乱序 clarification.requested 事件时均规范化排序
    const ts = "2026-12-09T03:00:00.000Z";
    const sessReplay: SessionSummary = {
      id: "sess-clarify-replay-481",
      title: "Replay Order 481",
      status: "awaiting_clarification",
      permissionMode: "auto",
      modelId: "prov-mock::mock-echo-agent",
      workspaceRoot: "/workspace",
      lastSeq: 2,
      createdAt: ts,
      updatedAt: ts
    };
    const unsortedEvents: HarnessEventEnvelope[] = [
      {
        seq: 1,
        sessionId: sessReplay.id,
        runId: "run-481",
        timestamp: ts,
        event: { type: "session.status", status: "awaiting_clarification" }
      },
      {
        seq: 2,
        sessionId: sessReplay.id,
        runId: "run-481",
        timestamp: ts,
        event: {
          type: "clarification.requested",
          interruptId: "int-replay-481",
          title: "历史澄清回放",
          questions: [
            {
              id: "fmt",
              question: "输出格式",
              multiSelect: false,
              allowFreeText: true,
              options: [
                { id: "json", label: "Structured JSON" },
                { id: "md", label: "Markdown Report", recommended: true }
              ]
            }
          ]
        }
      }
    ];

    useHarnessStore.setState({
      sessions: [sessReplay],
      activeSessionId: sessReplay.id,
      pendingInterrupt: null,
      client: {
        call: vi.fn(async (method: string) => {
          if (method === "session.get") {
            return { session: sessReplay, events: unsortedEvents, todos: [], diffs: [], artifacts: [] };
          }
          return {};
        }),
        subscribe: vi.fn(() => () => {})
      } as never
    });

    // 实时流归约
    act(() => {
      useHarnessStore.getState().applyEventEnvelope(unsortedEvents[1]!);
    });
    const livePending = useHarnessStore.getState().pendingInterrupt;
    expect(livePending?.kind).toBe("clarification");
    if (livePending?.kind === "clarification") {
      expect(livePending.questions[0]?.options.map((o) => o.id)).toEqual(["md", "json"]);
    }

    // 历史回放归约
    act(() => {
      useHarnessStore.setState({ pendingInterrupt: null });
    });
    await act(async () => {
      await useHarnessStore.getState().selectSession(sessReplay.id, false);
    });
    const replayedPending = useHarnessStore.getState().pendingInterrupt;
    expect(replayedPending?.kind).toBe("clarification");
    if (replayedPending?.kind === "clarification") {
      expect(replayedPending.questions[0]?.options.map((o) => o.id)).toEqual(["md", "json"]);
    }
  });

  it("未作答时澄清卡片底部不显示多余引导文案，同时保留选项、推荐标记、自定义输入与禁用提交行为 (#490)", async () => {
    const submitClarification = vi.fn(async () => {});

    // 分支 A：单题且允许自定义回答
    useHarnessStore.setState({
      activeSessionId: "sess-clarify-490-a",
      pendingInterrupt: {
        kind: "clarification",
        interruptId: "int-clarify-490-a",
        title: "Clarify task scope",
        questions: [
          {
            id: "output_format",
            question: "Which output format should be generated?",
            multiSelect: false,
            allowFreeText: true,
            options: [
              { id: "json", label: "Structured JSON" },
              { id: "md", label: "Markdown Report", recommended: true }
            ]
          }
        ]
      },
      interruptSubmitting: false,
      interruptError: null,
      submitClarification
    });

    render(<PendingInterruptCard platformBridge={bridge} />);
    const cardA = screen.getByTestId("chat-clarification-card");
    expect(cardA.textContent).not.toContain("请选择一个选项");
    expect(cardA.textContent).not.toContain("请选择一个选项或输入自定义回答");
    const radiosA = within(cardA).getAllByRole("radio");
    expect(radiosA[0]?.textContent).toContain("Markdown Report");
    expect(radiosA[0]?.textContent).toContain("推荐");
    const customInputA = within(cardA).getByPlaceholderText("或输入自定义偏好...");
    const submitBtnA = within(cardA).getByTestId("clarification-submit-btn") as HTMLButtonElement;
    expect(submitBtnA.disabled).toBe(true);

    fireEvent.change(customInputA, { target: { value: "HTML" } });
    expect(submitBtnA.disabled).toBe(false);

    cleanup();

    // 分支 B：多题且禁止自定义回答
    useHarnessStore.setState({
      activeSessionId: "sess-clarify-490-b",
      pendingInterrupt: {
        kind: "clarification",
        interruptId: "int-clarify-490-b",
        title: "Clarify constraints",
        questions: [
          {
            id: "q1",
            question: "Step 1",
            multiSelect: false,
            allowFreeText: false,
            options: [
              { id: "a", label: "Option A", recommended: true },
              { id: "b", label: "Option B" }
            ]
          },
          {
            id: "q2",
            question: "Step 2",
            multiSelect: false,
            allowFreeText: false,
            options: [
              { id: "c", label: "Option C" },
              { id: "d", label: "Option D" }
            ]
          }
        ]
      },
      interruptSubmitting: false,
      interruptError: null,
      submitClarification
    });

    render(<PendingInterruptCard platformBridge={bridge} />);
    const cardB = screen.getByTestId("chat-clarification-card");
    expect(cardB.textContent).not.toContain("请选择一个选项");
    const nextBtnB = within(cardB).getByTestId("clarification-next-btn") as HTMLButtonElement;
    expect(nextBtnB.disabled).toBe(true);

    fireEvent.click(within(cardB).getByRole("radio", { name: /Option A/ }));
    expect(nextBtnB.disabled).toBe(false);
    fireEvent.click(nextBtnB);

    expect(cardB.textContent).not.toContain("请选择一个选项");
    const submitBtnB = within(cardB).getByTestId("clarification-submit-btn") as HTMLButtonElement;
    expect(submitBtnB.disabled).toBe(true);
  });
});

describe("packages/ui 对话代码块与 Verbose 工具参数长行可见横滑（Issue #21）", () => {
  // 与 Issue #21 截图一致的单行超长工具 JSON：结尾必须能读到 "structure" 剩余部分与闭合结构
  const LONG_LINE = `Updated todo list to ${JSON.stringify([
    { content: "Inspect workspace structure", status: "completed" },
    { content: "Prepare summary artifact", status: "in_progress" }
  ])}`;
  const LONG_LINE_TAIL = 'workspace structure","status":"completed"}';

  const realInit = useHarnessStore.getState().init;

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    useHarnessStore.setState({
      init: realInit,
      messages: [],
      pendingInterrupt: null,
      viewDensity: "normal",
      activeSessionStatus: "idle"
    });
  });

  /**
   * happy-dom 不做真实排版，scrollWidth/clientWidth 恒为 0。
   * 这里按 Issue 验收标准在 320px 容器上模拟排版结果：不折行的长行内容宽 1600px。
   * 断言仍走真实 DOM 的 className / overflow / textContent / scrollLeft 通路。
   */
  const stubViewportMetrics = (pre: HTMLElement) => {
    vi.spyOn(pre, "scrollWidth", "get").mockReturnValue(1600);
    vi.spyOn(pre, "clientWidth", "get").mockReturnValue(320);
  };

  const renderNarrowCodeBlock = (compact = false) => {
    useHarnessStore.setState({ init: vi.fn(async () => {}) });
    const { container } = render(
      <div style={{ width: 320 }}>
        <CodeBlock code={LONG_LINE} language="json" compact={compact} />
      </div>
    );
    const pre = container.querySelector("pre");
    expect(pre).toBeTruthy();
    return pre as HTMLPreElement;
  };

  /** 未换行分支的公共断言：slim-scroll + 可横滑 + 行尾完整保留在 DOM 中 */
  const expectScrollableLongLine = (pre: HTMLPreElement) => {
    expect(pre.className).toContain("slim-scroll");
    expect(pre.className).toMatch(/overflow-(x-)?auto/);
    expect(getComputedStyle(pre).overflowX).not.toBe("hidden");
    expect(getComputedStyle(pre).whiteSpace).not.toMatch(/pre-wrap|normal/);
    // 全文（含行尾子串与闭合结构）必须完整存在，而不是被截断渲染
    expect(pre.textContent).toContain(LONG_LINE_TAIL);
    expect(pre.textContent?.endsWith("]")).toBe(true);

    stubViewportMetrics(pre);
    expect(pre.scrollWidth).toBeGreaterThan(pre.clientWidth);
    // scrollLeft 可以滚到行尾
    pre.scrollLeft = pre.scrollWidth - pre.clientWidth;
    expect(pre.scrollLeft).toBe(1280);
    pre.scrollLeft = 0;
  };

  it("对话代码块（Result summary）长行挂 slim-scroll 且可滚到行尾", () => {
    expectScrollableLongLine(renderNarrowCodeBlock());
  });

  it("compact 代码块同样保留可见横滑", () => {
    expectScrollableLongLine(renderNarrowCodeBlock(true));
  });

  it("MarkdownContent 围栏代码块（工具结果 Result summary）同样可横滑读全", () => {
    useHarnessStore.setState({ init: vi.fn(async () => {}) });
    const { container } = render(
      <div style={{ width: 320 }}>
        <MarkdownContent content={`Completed step using tool \`write_todos\`.\n\nResult summary:\n\`\`\`\n${LONG_LINE}\n\`\`\``} />
      </div>
    );
    const pre = container.querySelector("pre");
    expect(pre).toBeTruthy();
    expectScrollableLongLine(pre as HTMLPreElement);
  });

  const renderVerboseToolCapsule = () => {
    useHarnessStore.setState({
      init: vi.fn(async () => {}),
      viewDensity: "verbose",
      activeSessionStatus: "idle",
      pendingInterrupt: null,
      messages: [
        {
          id: "msg-longline-1",
          role: "assistant",
          text: "Completed step using tool `write_file`.",
          toolCalls: [
            {
              toolCallId: "tc-longline-1",
              toolName: "write_file",
              args: {
                file_path: "/autopilot/notes.md",
                content: `Prompt: [write:/autopilot/notes.md] ${"x".repeat(220)}`
              },
              category: "editing",
              result: LONG_LINE,
              status: "complete"
            }
          ],
          diffs: [],
          artifacts: [],
          createdAt: new Date().toISOString()
        }
      ]
    });
    const bridge = createBrowserPlatformBridge({ isDesktop: true, platform: "windows" });
    const { container } = render(<WorkbenchLayout platformBridge={bridge} />);
    // 步骤行标题展示可读中文动作，不再渲染内部 toolName 的 font-code 胶囊 (#353)
    expect(
      Array.from(container.querySelectorAll("span.font-code")).some(
        (el) => el.textContent === "write_file"
      )
    ).toBe(false);
    const step = container.querySelector('[data-tool-name="write_file"]') as HTMLElement;
    expect(step).toBeTruthy();
    expect(step.textContent).toContain("写入了 autopilot/notes.md");
    return step;
  };

  it("Verbose 工具参数与结果 <pre> 均挂 slim-scroll 且可滚到行尾", () => {
    const step = renderVerboseToolCapsule();
    expect(step).toBeTruthy();
    // 展开步骤后先展示可读摘要，不先铺原始 JSON，点击「查看原始参数」才进入原始参数与结果层 (#353)
    expect(step.querySelectorAll("pre")).toHaveLength(0);
    expect(step.textContent).toContain("文件：/autopilot/notes.md");
    fireEvent.click(within(step).getByTestId("tool-step-raw-toggle"));
    const pres = Array.from(step.querySelectorAll("pre"));
    // 进入原始参数层后应有参数与结果两个 <pre>
    expect(pres).toHaveLength(2);
    for (const pre of pres) {
      expect(pre.className).toContain("slim-scroll");
      expect(getComputedStyle(pre).overflowX).not.toBe("hidden");
      stubViewportMetrics(pre);
      expect(pre.scrollWidth).toBeGreaterThan(pre.clientWidth);
      pre.scrollLeft = pre.scrollWidth - pre.clientWidth;
      expect(pre.scrollLeft).toBe(1280);
      pre.scrollLeft = 0;
    }
    // 结果行尾（structure 剩余部分与闭合结构）完整保留
    expect(pres[1]!.textContent).toContain(LONG_LINE_TAIL);
  });

  it("审批卡片参数 <pre> 展开后同样保留可见横滑", () => {
    useHarnessStore.setState({
      init: vi.fn(async () => {}),
      viewDensity: "normal",
      messages: [],
      pendingInterrupt: {
        kind: "approval",
        interruptId: "int-longline-1",
        toolName: "execute",
        args: { command: LONG_LINE },
        description: "Run long command"
      }
    });
    const bridge = createBrowserPlatformBridge({ isDesktop: true, platform: "windows" });
    render(<PendingInterruptCard platformBridge={bridge} />);
    // #657：原始 JSON 默认折叠，优先展示可读动作摘要，点击「查看原始参数」展开后 <pre> 保留可见横滑
    expect(document.querySelector("pre")).toBeNull();
    expect(screen.getByTestId("approval-readable-summary").textContent).toContain("执行命令");
    fireEvent.click(screen.getByTestId("approval-raw-args-toggle"));
    const pre = document.querySelector("pre");
    expect(pre).toBeTruthy();
    expect(pre!.className).toContain("slim-scroll");
    stubViewportMetrics(pre as HTMLPreElement);
    expect((pre as HTMLPreElement).scrollWidth).toBeGreaterThan((pre as HTMLPreElement).clientWidth);
  });
});

describe("packages/ui 错误事件双路径展示、失败工具胶囊区分与 sendMessage 附件保护 (#64)", () => {
  const realClient = useHarnessStore.getState().client;

  const makeSessionSummary = (id: string, title: string, status: SessionSummary["status"] = "idle"): SessionSummary => ({
    id,
    title,
    status,
    permissionMode: "auto",
    workspaceRoot: "/repo",
    lastSeq: 0,
    createdAt: "2026-11-23T09:00:00.000Z",
    updatedAt: "2026-11-23T09:00:00.000Z"
  });

  const makeMockSettings = (): HarnessSettings => ({
    activeModelId: "prov-mock::mock-echo-agent",
    providers: [
      {
        id: "prov-mock",
        type: "mock",
        name: "Mock Provider",
        enabled: true
      }
    ],
    models: [
      {
        id: "prov-mock::mock-echo-agent",
        providerId: "prov-mock",
        provider: "mock",
        model: "mock-echo-agent",
        label: "Mock Agent",
        enabled: true,
        supportsVision: true,
        reasoningEffort: "medium",
        contextWindowTokens: 128_000,
        maxOutputTokens: 8192,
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
  });

  const makeAttachment = (id: string, name: string) => ({
    id,
    kind: "file" as const,
    name,
    path: `/.tracking-harness/uploads/${name}`,
    mimeType: "text/plain",
    sizeBytes: 256
  });

  afterEach(() => {
    cleanup();
    useHarnessStore.setState({
      client: realClient,
      init: REAL_INIT,
      showToast: REAL_SHOW_TOAST,
      sessions: [],
      activeSessionId: null,
      activeSessionStatus: "idle",
      messages: [],
      pendingAttachments: [],
      todos: [],
      diffs: [],
      artifacts: [],
      settings: null,
      viewDensity: "normal",
      sessionError: null,
      pendingInterrupt: null,
      sessionDrafts: {},
      lastSeenSeq: 0,
      toastMessage: null,
      settingsModalOpen: false,
      settingsFocusSection: null
    });
    vi.restoreAllMocks();
  });

  it("实时 error 事件与刷新回放均渲染 role=\"alert\" 错误卡片、结束 isStreaming，并在恢复或打开设置时正常交互", async () => {
    const sessLive = makeSessionSummary("sess-64-live", "Live Error");
    const sessReplay = makeSessionSummary("sess-64-replay", "Replay Error", "error");
    const sessRecovered = makeSessionSummary("sess-64-recovered", "Recovered Session", "idle");

    const replayEvents: HarnessEventEnvelope[] = [
      {
        seq: 1,
        sessionId: sessReplay.id,
        runId: "run-r1",
        timestamp: "2026-11-23T09:10:00.000Z",
        event: {
          type: "message.user",
          messageId: "u-r1",
          content: "Inspect model quota",
          attachments: []
        }
      },
      {
        seq: 2,
        sessionId: sessReplay.id,
        runId: "run-r1",
        timestamp: "2026-11-23T09:10:01.000Z",
        event: {
          type: "token.delta",
          messageId: "ast-r1",
          delta: "Partial response before crash..."
        }
      },
      {
        seq: 3,
        sessionId: sessReplay.id,
        runId: "run-r1",
        timestamp: "2026-11-23T09:10:02.000Z",
        event: {
          type: "error",
          code: "ENGINE_EXECUTION_ERROR",
          message: "Rate limit exceeded (429)",
          recoverable: true
        }
      },
      {
        seq: 4,
        sessionId: sessReplay.id,
        runId: "run-r1",
        timestamp: "2026-11-23T09:10:03.000Z",
        event: {
          type: "session.status",
          status: "error",
          reason: "Rate limit exceeded (429)"
        }
      }
    ];

    const recoveredEvents: HarnessEventEnvelope[] = [
      {
        seq: 1,
        sessionId: sessRecovered.id,
        runId: "run-rec-1",
        timestamp: "2026-11-23T09:11:00.000Z",
        event: {
          type: "error",
          code: "ENGINE_EXECUTION_ERROR",
          message: "Old transient failure",
          recoverable: true
        }
      },
      {
        seq: 2,
        sessionId: sessRecovered.id,
        runId: "run-rec-2",
        timestamp: "2026-11-23T09:12:00.000Z",
        event: {
          type: "session.status",
          status: "running"
        }
      },
      {
        seq: 3,
        sessionId: sessRecovered.id,
        runId: "run-rec-2",
        timestamp: "2026-11-23T09:12:01.000Z",
        event: {
          type: "message.completed",
          messageId: "ast-rec-2",
          content: "All good now."
        }
      },
      {
        seq: 4,
        sessionId: sessRecovered.id,
        runId: "run-rec-2",
        timestamp: "2026-11-23T09:12:02.000Z",
        event: {
          type: "session.status",
          status: "idle"
        }
      }
    ];

    const call = vi.fn(async (method: string, params?: Record<string, unknown>) => {
      if (method === "session.get") {
        const id = String(params?.sessionId);
        const session =
          id === sessReplay.id ? sessReplay : id === sessRecovered.id ? sessRecovered : sessLive;
        const events =
          id === sessReplay.id ? replayEvents : id === sessRecovered.id ? recoveredEvents : [];
        return { session, events, todos: [], diffs: [], artifacts: [], context: null };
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
      sessions: [sessLive, sessReplay, sessRecovered],
      activeSessionId: sessLive.id,
      activeSessionStatus: "running",
      settings: makeMockSettings(),
      lastSeenSeq: 0
    });

    const bridge = createBrowserPlatformBridge({ isDesktop: false, platform: "web" });
    render(<WorkbenchLayout platformBridge={bridge} />);

    // 1. 实时推送流式片段与未完成工具，随后推送 error 与 session.status: "error"
    act(() => {
      const apply = useHarnessStore.getState().applyEventEnvelope;
      apply({
        seq: 1,
        sessionId: sessLive.id,
        runId: "run-1",
        timestamp: "2026-11-23T09:00:01.000Z",
        event: { type: "message.user", messageId: "u-1", content: "Run check", attachments: [] }
      });
      apply({
        seq: 2,
        sessionId: sessLive.id,
        runId: "run-1",
        timestamp: "2026-11-23T09:00:02.000Z",
        event: { type: "token.delta", messageId: "ast-1", delta: "Checking provider..." }
      });
      apply({
        seq: 3,
        sessionId: sessLive.id,
        runId: "run-1",
        timestamp: "2026-11-23T09:00:03.000Z",
        event: {
          type: "tool.started",
          toolCallId: "tc-hanging",
          toolName: "read_file",
          args: { file_path: "/secret" },
          category: "filesystem"
        }
      });
      apply({
        seq: 4,
        sessionId: sessLive.id,
        runId: "run-1",
        timestamp: "2026-11-23T09:00:04.000Z",
        event: {
          type: "error",
          code: "ENGINE_EXECUTION_ERROR",
          message: "Invalid API key (401)",
          recoverable: true
        }
      });
      apply({
        seq: 5,
        sessionId: sessLive.id,
        runId: "run-1",
        timestamp: "2026-11-23T09:00:05.000Z",
        event: { type: "session.status", status: "error", reason: "Invalid API key (401)" }
      });
    });

    let state = useHarnessStore.getState();
    expect(state.activeSessionStatus).toBe("error");
    expect(state.messages[1]?.isStreaming).toBe(false);
    expect(state.messages[1]?.toolCalls[0]).toMatchObject({ status: "complete", isError: true });
    expect(state.sessionError).toMatchObject({
      code: "ENGINE_EXECUTION_ERROR",
      message: "Invalid API key (401)"
    });

    const alertCard = await screen.findByTestId("session-error-card");
    expect(alertCard.getAttribute("role")).toBe("alert");
    // 主文案展示中文可读原因，不裸露内部错误码；展开「详情」后可查看错误码与原始报文 (#548)
    expect(within(alertCard).getByTestId("session-error-message").textContent).toBe(
      "模型鉴权失败，请检查 API Key 或访问权限"
    );
    expect(within(alertCard).queryByTestId("session-error-code")).toBeNull();
    fireEvent.click(within(alertCard).getByTestId("session-error-detail-toggle"));
    expect(within(alertCard).getByTestId("session-error-code").textContent).toBe("ENGINE_EXECUTION_ERROR");
    expect(within(alertCard).getByTestId("session-error-raw-message").textContent).toBe("Invalid API key (401)");

    // 点击 Open Settings 非侵入式引导进入设置弹窗
    fireEvent.click(within(alertCard).getByRole("button", { name: /打开设置/ }));
    expect(useHarnessStore.getState().settingsModalOpen).toBe(true);
    act(() => {
      useHarnessStore.getState().setModalOpen("settings", false);
    });

    // 下一轮收到 session.status: "running" 或 "idle" 时自动清除错误卡片
    act(() => {
      useHarnessStore.getState().applyEventEnvelope({
        seq: 6,
        sessionId: sessLive.id,
        runId: "run-2",
        timestamp: "2026-11-23T09:01:00.000Z",
        event: { type: "session.status", status: "running" }
      });
    });
    expect(screen.queryByTestId("session-error-card")).toBeNull();

    // 2. 历史回放路径：选中包含未收尾流式片段与 error 事件的会话
    await act(async () => {
      await useHarnessStore.getState().selectSession(sessReplay.id, false);
    });
    state = useHarnessStore.getState();
    expect(state.messages.find((m) => m.id === "ast-r1")?.isStreaming).toBe(false);
    expect(state.sessionError).toMatchObject({
      code: "ENGINE_EXECUTION_ERROR",
      message: "Rate limit exceeded (429)"
    });
    const replayAlert = await screen.findByTestId("session-error-card");
    expect(within(replayAlert).getByTestId("session-error-message").textContent).toBe(
      "模型服务请求过于频繁，请稍后重试"
    );
    fireEvent.click(within(replayAlert).getByTestId("session-error-detail-toggle"));
    expect(within(replayAlert).getByTestId("session-error-raw-message").textContent).toBe(
      "Rate limit exceeded (429)"
    );

    // 3. 历史已恢复到 running -> idle 的会话不保留旧错误卡片
    await act(async () => {
      await useHarnessStore.getState().selectSession(sessRecovered.id, false);
    });
    expect(useHarnessStore.getState().sessionError).toBeNull();
    expect(screen.queryByTestId("session-error-card")).toBeNull();
  });

  it("tool.completed (isError: true) 在胶囊与 Summary 密度下展示明确失败图标、Failed 徽章及错误输出底色", async () => {
    const sess = makeSessionSummary("sess-64-tools", "Tool Failure");
    useHarnessStore.setState({
      client: {
        call: vi.fn(async () => ({})),
        subscribe: vi.fn(() => () => {}),
        uploadFile: vi.fn(),
        getBaseUrl: () => "http://127.0.0.1:14310"
      } as never,
      init: vi.fn(async () => {}),
      connected: true,
      sessions: [sess],
      activeSessionId: sess.id,
      activeSessionStatus: "idle",
      viewDensity: "normal",
      settings: makeMockSettings(),
      lastSeenSeq: 0
    });

    const bridge = createBrowserPlatformBridge({ isDesktop: false, platform: "web" });
    const { container } = render(<WorkbenchLayout platformBridge={bridge} />);

    act(() => {
      const apply = useHarnessStore.getState().applyEventEnvelope;
      apply({
        seq: 1,
        sessionId: sess.id,
        runId: "run-t1",
        timestamp: "2026-11-23T09:20:00.000Z",
        event: { type: "message.user", messageId: "u-t1", content: "Check files", attachments: [] }
      });
      apply({
        seq: 2,
        sessionId: sess.id,
        runId: "run-t1",
        timestamp: "2026-11-23T09:20:01.000Z",
        event: {
          type: "tool.started",
          toolCallId: "tc-ok",
          toolName: "ls",
          args: { path: "/" },
          category: "filesystem"
        }
      });
      apply({
        seq: 3,
        sessionId: sess.id,
        runId: "run-t1",
        timestamp: "2026-11-23T09:20:02.000Z",
        event: {
          type: "tool.completed",
          toolCallId: "tc-ok",
          toolName: "ls",
          result: "README.md",
          durationMs: 12,
          isError: false
        }
      });
      apply({
        seq: 4,
        sessionId: sess.id,
        runId: "run-t1",
        timestamp: "2026-11-23T09:20:03.000Z",
        event: {
          type: "tool.started",
          toolCallId: "tc-err",
          toolName: "write_file",
          args: { file_path: "/readonly/out.txt", content: "hi" },
          category: "filesystem"
        }
      });
      apply({
        seq: 5,
        sessionId: sess.id,
        runId: "run-t1",
        timestamp: "2026-11-23T09:20:04.000Z",
        event: {
          type: "tool.completed",
          toolCallId: "tc-err",
          toolName: "write_file",
          result: "Error: EACCES permission denied writing /readonly/out.txt",
          durationMs: 18,
          isError: true
        }
      });
      apply({
        seq: 6,
        sessionId: sess.id,
        runId: "run-t1",
        timestamp: "2026-11-23T09:20:05.000Z",
        event: {
          type: "message.completed",
          messageId: "ast_run-t1",
          content: "Write failed due to permissions."
        }
      });
    });

    // 默认态不叠红色边框卡片栈，而是直接在无边框单行过程中体现失败并可点开展开处理 (#353)
    expect(screen.queryByTestId("agent-activity-surfaced-tools")).toBeNull();
    expect(container.querySelector('[data-tool-name="ls"]')).toBeNull();
    expect(container.querySelector('[data-tool-name="write_file"]')).toBeNull();
    const activityBar = screen.getByTestId("agent-activity-bar");
    expect(activityBar.getAttribute("data-activity-error")).toBe("true");
    const toggleBtn = screen.getByTestId("agent-activity-toggle");
    expect(toggleBtn.className).not.toContain("border");
    expect(toggleBtn.className).not.toContain("bg-sidebar");
    expect(screen.getByTestId("agent-activity-label").textContent).toBe("写入 readonly/out.txt 失败");

    // 展开单行过程查看全部步骤，失败步骤可进一步点开阅读错误输出（先看错误摘要，再按需展开原始参数）
    fireEvent.click(toggleBtn);
    const errStep = container.querySelector('[data-tool-name="write_file"]') as HTMLElement;
    expect(errStep).toBeTruthy();
    expect(errStep.getAttribute("data-tool-status")).toBe("error");
    expect(within(errStep).getByTestId("tool-call-failed-badge").textContent).toBe("失败");
    expect((errStep.querySelector("svg") as SVGElement).classList).toContain("text-diff-del-fg");

    fireEvent.click(within(errStep).getByRole("button"));
    const errorOutput = within(errStep).getByTestId("tool-call-error-output");
    expect(errorOutput.textContent).toContain("EACCES permission denied");
    expect(errorOutput.className).toContain("slim-scroll");
    expect(errorOutput.classList).toContain("bg-diff-del-bg");
    expect(errorOutput.classList).toContain("border-diff-del-fg");
    expect(errorOutput.style.backgroundColor).toBe("");
    expect(within(errStep).queryByTestId("tool-step-raw-toggle")).toBeTruthy();

    const okStep = container.querySelector('[data-tool-name="ls"]') as HTMLElement;
    expect(okStep).toBeTruthy();
    expect(okStep.getAttribute("data-tool-status")).toBe("complete");
    expect(within(okStep).queryByTestId("tool-call-failed-badge")).toBeNull();
    expect((okStep.querySelector("svg") as SVGElement).classList).toContain("text-diff-add-fg");

    // 切换到 Summary 视图密度：成功步骤隐藏，失败过程行仍保留并可展开查看错误步骤
    act(() => {
      useHarnessStore.getState().setViewDensity("summary");
    });
    expect(container.querySelector('[data-tool-name="ls"]')).toBeNull();
    expect(container.querySelector('[data-tool-name="write_file"][data-tool-status="error"]')).toBeTruthy();
  });

  it("过程合并摘要在中间步骤失败后继续运行或成功完成时不再粘滞显示失败，仅在展开列表中保留失败标记 (#483)", () => {
    const sess = makeSessionSummary("sess-483-mid-fail", "Mid Failure Recovery");
    useHarnessStore.setState({
      client: {
        call: vi.fn(async () => ({})),
        subscribe: vi.fn(() => () => {}),
        uploadFile: vi.fn(),
        getBaseUrl: () => "http://127.0.0.1:14310"
      } as never,
      init: vi.fn(async () => {}),
      connected: true,
      sessions: [sess],
      activeSessionId: sess.id,
      activeSessionStatus: "running",
      viewDensity: "normal",
      settings: makeMockSettings(),
      lastSeenSeq: 0
    });

    const bridge = createBrowserPlatformBridge({ isDesktop: false, platform: "web" });
    const { container } = render(<WorkbenchLayout platformBridge={bridge} />);

    // 1. 中间 task 子任务失败后，当前正在执行后续 ls：摘要跟当前动作走，不被更早失败盖住
    act(() => {
      const apply = useHarnessStore.getState().applyEventEnvelope;
      apply({
        seq: 1,
        sessionId: sess.id,
        runId: "run-483-ok",
        timestamp: "2026-12-09T09:00:00.000Z",
        event: { type: "message.user", messageId: "u-483-ok", content: "Inspect repo", attachments: [] }
      });
      apply({
        seq: 2,
        sessionId: sess.id,
        runId: "run-483-ok",
        timestamp: "2026-12-09T09:00:01.000Z",
        event: {
          type: "tool.started",
          toolCallId: "tc-483-sub-fail",
          toolName: "task",
          args: { description: "探索代码结构" },
          category: "system"
        }
      });
      apply({
        seq: 3,
        sessionId: sess.id,
        runId: "run-483-ok",
        timestamp: "2026-12-09T09:00:02.000Z",
        event: {
          type: "tool.completed",
          toolCallId: "tc-483-sub-fail",
          toolName: "task",
          result: "Subagent timeout while scanning workspace",
          durationMs: 120,
          isError: true
        }
      });
      apply({
        seq: 4,
        sessionId: sess.id,
        runId: "run-483-ok",
        timestamp: "2026-12-09T09:00:03.000Z",
        event: {
          type: "tool.started",
          toolCallId: "tc-483-ls",
          toolName: "ls",
          args: { path: "." },
          category: "filesystem"
        }
      });
    });

    const liveBar = screen.getByTestId("agent-activity-bar");
    const liveToggle = screen.getByTestId("agent-activity-toggle");
    expect(liveBar.getAttribute("data-activity-state")).toBe("running");
    expect(liveBar.getAttribute("data-activity-error")).toBeNull();
    expect(screen.getByTestId("agent-activity-label").textContent).toBe("正在浏览目录 .");
    expect(liveToggle.className).not.toContain("text-diff-del-fg");
    expect(liveToggle.querySelector("svg.animate-spin")).toBeTruthy();
    expect(liveToggle.querySelector("svg.text-diff-del-fg")).toBeNull();

    // 2. 后续步骤陆续成功并结束本段：合并摘要按成功动作展示，不显示「步骤执行失败」、不标红、无警告图标
    act(() => {
      const apply = useHarnessStore.getState().applyEventEnvelope;
      apply({
        seq: 5,
        sessionId: sess.id,
        runId: "run-483-ok",
        timestamp: "2026-12-09T09:00:04.000Z",
        event: {
          type: "tool.completed",
          toolCallId: "tc-483-ls",
          toolName: "ls",
          result: "packages/\napps/",
          durationMs: 15,
          isError: false
        }
      });
      apply({
        seq: 6,
        sessionId: sess.id,
        runId: "run-483-ok",
        timestamp: "2026-12-09T09:00:05.000Z",
        event: {
          type: "tool.started",
          toolCallId: "tc-483-todos",
          toolName: "write_todos",
          args: { todos: [{ id: "1", content: "检查文件", status: "in_progress" }] },
          category: "system"
        }
      });
      apply({
        seq: 7,
        sessionId: sess.id,
        runId: "run-483-ok",
        timestamp: "2026-12-09T09:00:06.000Z",
        event: {
          type: "tool.completed",
          toolCallId: "tc-483-todos",
          toolName: "write_todos",
          result: "ok",
          durationMs: 10,
          isError: false
        }
      });
      apply({
        seq: 8,
        sessionId: sess.id,
        runId: "run-483-ok",
        timestamp: "2026-12-09T09:00:07.000Z",
        event: {
          type: "tool.started",
          toolCallId: "tc-483-glob",
          toolName: "glob",
          args: { pattern: "packages/**/*.tsx" },
          category: "filesystem"
        }
      });
      apply({
        seq: 9,
        sessionId: sess.id,
        runId: "run-483-ok",
        timestamp: "2026-12-09T09:00:08.000Z",
        event: {
          type: "tool.completed",
          toolCallId: "tc-483-glob",
          toolName: "glob",
          result: "packages/ui/src/components/AgentActivityBar.tsx",
          durationMs: 18,
          isError: false
        }
      });
      apply({
        seq: 10,
        sessionId: sess.id,
        runId: "run-483-ok",
        timestamp: "2026-12-09T09:00:09.000Z",
        event: {
          type: "message.completed",
          messageId: "ast_run-483-ok",
          content: "已完成目录检查与文件定位。"
        }
      });
      apply({
        seq: 11,
        sessionId: sess.id,
        runId: "run-483-ok",
        timestamp: "2026-12-09T09:00:10.000Z",
        event: { type: "session.status", status: "idle" }
      });
    });

    const doneBar = screen.getByTestId("agent-activity-bar");
    const doneToggle = screen.getByTestId("agent-activity-toggle");
    expect(doneBar.getAttribute("data-activity-state")).toBe("complete");
    expect(doneBar.getAttribute("data-activity-error")).toBeNull();
    expect(screen.getByTestId("agent-activity-label").textContent).toBe(
      "浏览了目录 · 匹配了文件"
    );
    expect(doneToggle.className).not.toContain("text-diff-del-fg");
    expect(doneToggle.querySelector("svg.text-diff-del-fg")).toBeNull();

    // 3. 展开步骤列表：失败的子任务仍保留失败标记，且可点开查看错误输出；后续步骤保持成功态
    fireEvent.click(doneToggle);
    const failedStep = container.querySelector('[data-tool-call-id="tc-483-sub-fail"]') as HTMLElement;
    expect(failedStep).toBeTruthy();
    expect(failedStep.getAttribute("data-tool-status")).toBe("error");
    expect(within(failedStep).getByTestId("tool-call-failed-badge").textContent).toBe("失败");

    fireEvent.click(within(failedStep).getByRole("button"));
    expect(within(failedStep).getByTestId("tool-call-error-output").textContent).toContain(
      "Subagent timeout while scanning workspace"
    );

    expect(
      container.querySelector('[data-tool-call-id="tc-483-ls"]')?.getAttribute("data-tool-status")
    ).toBe("complete");
    // normal 密度下 write_todos 隐藏于过程区，仅在 verbose 排障视图中可见
    expect(container.querySelector('[data-tool-call-id="tc-483-todos"]')).toBeNull();
    expect(
      container.querySelector('[data-tool-call-id="tc-483-glob"]')?.getAttribute("data-tool-status")
    ).toBe("complete");

    act(() => {
      useHarnessStore.setState({ viewDensity: "verbose" });
    });
    expect(
      container.querySelector('[data-tool-call-id="tc-483-todos"]')?.getAttribute("data-tool-status")
    ).toBe("complete");
  });

  it("过程合并摘要仅在整段最终停在失败上时显示失败态并反映末尾失败步骤 (#483)", () => {
    const sess = makeSessionSummary("sess-483-term-fail", "Terminal Failure");
    useHarnessStore.setState({
      client: {
        call: vi.fn(async () => ({})),
        subscribe: vi.fn(() => () => {}),
        uploadFile: vi.fn(),
        getBaseUrl: () => "http://127.0.0.1:14310"
      } as never,
      init: vi.fn(async () => {}),
      connected: true,
      sessions: [sess],
      activeSessionId: sess.id,
      activeSessionStatus: "idle",
      viewDensity: "normal",
      settings: makeMockSettings(),
      lastSeenSeq: 0
    });

    const bridge = createBrowserPlatformBridge({ isDesktop: false, platform: "web" });
    const { container } = render(<WorkbenchLayout platformBridge={bridge} />);

    // 1. 中间 task 失败 -> ls 成功 -> 最终 write_file 失败收尾：摘要报最终停在的失败而非更早失败
    act(() => {
      const apply = useHarnessStore.getState().applyEventEnvelope;
      apply({
        seq: 1,
        sessionId: sess.id,
        runId: "run-483-term-1",
        timestamp: "2026-12-09T09:10:00.000Z",
        event: { type: "message.user", messageId: "u-483-t1", content: "Write output", attachments: [] }
      });
      apply({
        seq: 2,
        sessionId: sess.id,
        runId: "run-483-term-1",
        timestamp: "2026-12-09T09:10:01.000Z",
        event: {
          type: "tool.started",
          toolCallId: "tc-483-t1-sub",
          toolName: "task",
          args: { description: "前期分析" },
          category: "system"
        }
      });
      apply({
        seq: 3,
        sessionId: sess.id,
        runId: "run-483-term-1",
        timestamp: "2026-12-09T09:10:02.000Z",
        event: {
          type: "tool.completed",
          toolCallId: "tc-483-t1-sub",
          toolName: "task",
          result: "Subtask failed early",
          durationMs: 40,
          isError: true
        }
      });
      apply({
        seq: 4,
        sessionId: sess.id,
        runId: "run-483-term-1",
        timestamp: "2026-12-09T09:10:03.000Z",
        event: {
          type: "tool.started",
          toolCallId: "tc-483-t1-ls",
          toolName: "ls",
          args: { path: "/readonly" },
          category: "filesystem"
        }
      });
      apply({
        seq: 5,
        sessionId: sess.id,
        runId: "run-483-term-1",
        timestamp: "2026-12-09T09:10:04.000Z",
        event: {
          type: "tool.completed",
          toolCallId: "tc-483-t1-ls",
          toolName: "ls",
          result: "out.txt",
          durationMs: 12,
          isError: false
        }
      });
      apply({
        seq: 6,
        sessionId: sess.id,
        runId: "run-483-term-1",
        timestamp: "2026-12-09T09:10:05.000Z",
        event: {
          type: "tool.started",
          toolCallId: "tc-483-t1-write",
          toolName: "write_file",
          args: { file_path: "/readonly/out.txt", content: "x" },
          category: "filesystem"
        }
      });
      apply({
        seq: 7,
        sessionId: sess.id,
        runId: "run-483-term-1",
        timestamp: "2026-12-09T09:10:06.000Z",
        event: {
          type: "tool.completed",
          toolCallId: "tc-483-t1-write",
          toolName: "write_file",
          result: "Error: EACCES permission denied",
          durationMs: 15,
          isError: true
        }
      });
      apply({
        seq: 8,
        sessionId: sess.id,
        runId: "run-483-term-1",
        timestamp: "2026-12-09T09:10:07.000Z",
        event: {
          type: "message.completed",
          messageId: "ast_run-483-term-1",
          content: "写入失败，请检查权限。"
        }
      });
    });

    const termBar = screen.getByTestId("agent-activity-bar");
    const termToggle = screen.getByTestId("agent-activity-toggle");
    expect(termBar.getAttribute("data-activity-error")).toBe("true");
    expect(screen.getByTestId("agent-activity-label").textContent).toBe("写入 readonly/out.txt 失败");
    expect(termToggle.className).toContain("text-diff-del-fg");
    expect(termToggle.querySelector("svg.text-diff-del-fg")).toBeTruthy();

    fireEvent.click(termToggle);
    expect(
      container.querySelector('[data-tool-call-id="tc-483-t1-sub"]')?.getAttribute("data-tool-status")
    ).toBe("error");
    expect(
      container.querySelector('[data-tool-call-id="tc-483-t1-ls"]')?.getAttribute("data-tool-status")
    ).toBe("complete");
    expect(
      container.querySelector('[data-tool-call-id="tc-483-t1-write"]')?.getAttribute("data-tool-status")
    ).toBe("error");

    // 2. 末尾连续两步均失败收尾时，摘要聚合末尾连续失败数量
    act(() => {
      const apply = useHarnessStore.getState().applyEventEnvelope;
      apply({
        seq: 9,
        sessionId: sess.id,
        runId: "run-483-term-2",
        timestamp: "2026-12-09T09:11:00.000Z",
        event: { type: "message.user", messageId: "u-483-t2", content: "Retry both", attachments: [] }
      });
      apply({
        seq: 10,
        sessionId: sess.id,
        runId: "run-483-term-2",
        timestamp: "2026-12-09T09:11:01.000Z",
        event: {
          type: "tool.started",
          toolCallId: "tc-483-t2-read",
          toolName: "read_file",
          args: { file_path: "/readonly/missing.txt" },
          category: "filesystem"
        }
      });
      apply({
        seq: 11,
        sessionId: sess.id,
        runId: "run-483-term-2",
        timestamp: "2026-12-09T09:11:02.000Z",
        event: {
          type: "tool.completed",
          toolCallId: "tc-483-t2-read",
          toolName: "read_file",
          result: "ENOENT",
          durationMs: 8,
          isError: true
        }
      });
      apply({
        seq: 12,
        sessionId: sess.id,
        runId: "run-483-term-2",
        timestamp: "2026-12-09T09:11:03.000Z",
        event: {
          type: "tool.started",
          toolCallId: "tc-483-t2-write",
          toolName: "write_file",
          args: { file_path: "/readonly/out.txt", content: "y" },
          category: "filesystem"
        }
      });
      apply({
        seq: 13,
        sessionId: sess.id,
        runId: "run-483-term-2",
        timestamp: "2026-12-09T09:11:04.000Z",
        event: {
          type: "tool.completed",
          toolCallId: "tc-483-t2-write",
          toolName: "write_file",
          result: "EACCES",
          durationMs: 9,
          isError: true
        }
      });
      apply({
        seq: 14,
        sessionId: sess.id,
        runId: "run-483-term-2",
        timestamp: "2026-12-09T09:11:05.000Z",
        event: {
          type: "message.completed",
          messageId: "ast_run-483-term-2",
          content: "两步均失败。"
        }
      });
    });

    const allBars = screen.getAllByTestId("agent-activity-bar");
    const lastBar = allBars[allBars.length - 1]!;
    expect(lastBar.getAttribute("data-activity-error")).toBe("true");
    expect(within(lastBar).getByTestId("agent-activity-label").textContent).toBe(
      "写入 readonly/out.txt 失败 等 2 项异常"
    );
  });

  it("session.send RPC 失败时保留 pendingAttachments 与输入文本，并展示明确 Toast 与错误卡片", async () => {
    const sess = makeSessionSummary("sess-64-send-fail", "Send Failure");
    const att = makeAttachment("att-64-1", "diagnostic-log.txt");

    const call = vi.fn(async (method: string) => {
      if (method === "session.send") {
        throw new Error("Gateway timeout (504)");
      }
      if (method === "session.list") {
        return [sess];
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
      sessions: [sess],
      activeSessionId: sess.id,
      activeSessionStatus: "idle",
      pendingAttachments: [att],
      sessionDrafts: {
        [sess.id]: { inlineComments: [], pendingAttachments: [att] }
      },
      settings: makeMockSettings()
    });

    const bridge = createBrowserPlatformBridge({ isDesktop: false, platform: "web" });
    render(<WorkbenchLayout platformBridge={bridge} />);

    // 1. 直接调用 store.sendMessage 失败：不抛未捕获异常、保留附件并给出 Toast 与错误卡片
    let sentOk = true;
    await act(async () => {
      sentOk = await useHarnessStore.getState().sendMessage("Analyze log attachment");
    });
    expect(sentOk).toBe(false);
    expect(useHarnessStore.getState().pendingAttachments).toEqual([att]);
    expect(useHarnessStore.getState().sessionDrafts[sess.id]?.pendingAttachments).toEqual([att]);
    // 页内已渲染中文 SessionErrorCard 时不再重复弹原始英文 Toast (#637)
    expect(useHarnessStore.getState().toastMessage).toBeNull();
    expect(useHarnessStore.getState().sessionError).toMatchObject({
      code: "SEND_MESSAGE_ERROR",
      message: "Gateway timeout (504)"
    });
    expect(within(screen.getByTestId("composer-attachments-bar")).getByText("diagnostic-log.txt")).toBeTruthy();
    const sendErrCard = screen.getByTestId("session-error-card");
    expect(within(sendErrCard).getByTestId("session-error-message").textContent).toBe(
      "模型服务响应超时，请稍后重试"
    );
    fireEvent.click(within(sendErrCard).getByTestId("session-error-detail-toggle"));
    expect(within(sendErrCard).getByTestId("session-error-raw-message").textContent).toBe("Gateway timeout (504)");

    // 2. 通过 Composer UI 点击发送失败：输入文字与附件条均自动保留
    const textarea = screen.getByTestId("composer-input");
    setComposerInputValue(textarea, "Retry sending with attachment");
    fireEvent.click(screen.getByRole("button", { name: "发送消息" }));

    await waitFor(() => {
      expect(call).toHaveBeenCalledTimes(2);
    });
    await waitFor(() => {
      expect(getComposerInputValue(screen.getByTestId("composer-input"))).toBe(
        "Retry sending with attachment"
      );
    });
    expect(useHarnessStore.getState().pendingAttachments).toEqual([att]);
    expect(within(screen.getByTestId("composer-attachments-bar")).getByText("diagnostic-log.txt")).toBeTruthy();
  });

  it("用户消息气泡在实时事件与刷新回放中均展示附件胶囊、类型图标与完整文件名 tooltip（Issue #65）", async () => {
    const sessLive = makeSessionSummary("sess-65-live", "Live Attachments");
    const sessReplay = makeSessionSummary("sess-65-replay", "Replay Attachments");
    const longFileName =
      "very-long-architecture-specification-document-v2-final-reviewed-2026-edition.pdf";
    const fileAtt = {
      id: "att-65-file",
      kind: "file" as const,
      name: longFileName,
      path: `/.tracking-harness/uploads/${longFileName}`,
      mimeType: "application/pdf",
      sizeBytes: 15360
    };
    const imgAtt = {
      id: "att-65-img",
      kind: "image" as const,
      name: "wireframe-preview.png",
      path: "/.tracking-harness/uploads/wireframe-preview.png",
      mimeType: "image/png",
      sizeBytes: 24576
    };

    const replayEvents: HarnessEventEnvelope[] = [
      {
        seq: 1,
        sessionId: sessReplay.id,
        runId: "run-replay-65",
        timestamp: "2026-11-23T10:00:00.000Z",
        event: {
          type: "message.user",
          messageId: "u-replay-att-only",
          content: "",
          attachments: [imgAtt]
        }
      },
      {
        seq: 2,
        sessionId: sessReplay.id,
        runId: "run-replay-65",
        timestamp: "2026-11-23T10:00:01.000Z",
        event: {
          type: "message.completed",
          messageId: "ast-replay-65",
          content: "Inspected wireframe-preview.png."
        }
      },
      {
        seq: 3,
        sessionId: sessReplay.id,
        runId: "run-replay-65-2",
        timestamp: "2026-11-23T10:00:02.000Z",
        event: {
          type: "message.user",
          messageId: "u-replay-text-att",
          content: "Please review both files",
          attachments: [fileAtt, imgAtt]
        }
      }
    ];

    const call = vi.fn(async (method: string, params?: Record<string, unknown>) => {
      if (method === "session.get") {
        if (params?.sessionId === sessReplay.id) {
          return {
            session: sessReplay,
            events: replayEvents,
            todos: [],
            diffs: [],
            artifacts: [],
            context: null
          };
        }
        return {
          session: sessLive,
          events: [],
          todos: [],
          diffs: [],
          artifacts: [],
          context: null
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
      sessions: [sessLive, sessReplay],
      activeSessionId: sessLive.id,
      activeSessionStatus: "idle",
      messages: [],
      settings: makeMockSettings()
    });

    const bridge = createBrowserPlatformBridge({ isDesktop: false, platform: "web" });
    const { container } = render(<WorkbenchLayout platformBridge={bridge} />);

    // 1. 实时推送带文本与附件的用户消息，以及纯附件用户消息
    act(() => {
      const apply = useHarnessStore.getState().applyEventEnvelope;
      apply({
        seq: 1,
        sessionId: sessLive.id,
        runId: "run-live-65",
        timestamp: "2026-11-23T10:01:00.000Z",
        event: {
          type: "message.user",
          messageId: "u-live-text-att",
          content: "Check attached spec and mockup",
          attachments: [fileAtt, imgAtt]
        }
      });
      apply({
        seq: 2,
        sessionId: sessLive.id,
        runId: "run-live-65-2",
        timestamp: "2026-11-23T10:01:05.000Z",
        event: {
          type: "message.user",
          messageId: "u-live-att-only",
          content: "",
          attachments: [imgAtt]
        }
      });
    });

    const liveTextAttRow = container.querySelector('[data-user-message-id="u-live-text-att"]') as HTMLElement;
    expect(liveTextAttRow).toBeTruthy();
    expect(within(liveTextAttRow).getByText("Check attached spec and mockup")).toBeTruthy();
    const livePills = within(liveTextAttRow).getByTestId("user-message-attachments");
    const longPill = livePills.querySelector(`[data-attachment-id="${fileAtt.id}"]`) as HTMLElement;
    expect(longPill).toBeTruthy();
    expect(longPill.getAttribute("title")).toBe(longFileName);
    expect(longPill.querySelector("span.truncate")?.textContent).toBe(longFileName);
    expect(within(longPill).getByText("15 KB")).toBeTruthy();
    const imgPill = livePills.querySelector(`[data-attachment-id="${imgAtt.id}"]`) as HTMLElement;
    expect(imgPill.getAttribute("data-attachment-kind")).toBe("image");
    expect(imgPill.getAttribute("title")).toBe("wireframe-preview.png");
    expect(within(imgPill).getByText("24 KB")).toBeTruthy();

    // 纯附件用户消息不应渲染多余空白 <p> 段落
    const liveAttOnlyRow = container.querySelector('[data-user-message-id="u-live-att-only"]') as HTMLElement;
    expect(liveAttOnlyRow).toBeTruthy();
    expect(liveAttOnlyRow.querySelector("p")).toBeNull();
    expect(within(liveAttOnlyRow).getByText("wireframe-preview.png")).toBeTruthy();

    // 2. 切换/回放历史会话：通过 buildMessagesFromEvents 渲染完全一致的附件胶囊
    await act(async () => {
      await useHarnessStore.getState().selectSession(sessReplay.id, true);
    });

    const replayAttOnlyRow = container.querySelector('[data-user-message-id="u-replay-att-only"]') as HTMLElement;
    expect(replayAttOnlyRow).toBeTruthy();
    expect(replayAttOnlyRow.querySelector("p")).toBeNull();
    expect(within(replayAttOnlyRow).getByTestId("user-message-attachments")).toBeTruthy();
    expect(within(replayAttOnlyRow).getByText("wireframe-preview.png")).toBeTruthy();

    const replayTextAttRow = container.querySelector('[data-user-message-id="u-replay-text-att"]') as HTMLElement;
    expect(replayTextAttRow).toBeTruthy();
    expect(within(replayTextAttRow).getByText("Please review both files")).toBeTruthy();
    const replayPills = within(replayTextAttRow).getByTestId("user-message-attachments");
    expect(replayPills.querySelector(`[data-attachment-id="${fileAtt.id}"]`)?.getAttribute("title")).toBe(
      longFileName
    );
    expect(replayPills.querySelector(`[data-attachment-id="${imgAtt.id}"]`)).toBeTruthy();
  });

  it("仅挂载附件不输入文字时可点击发送与按 Enter 发送，兼顾未配置模型提示、isRunning 禁用与失败保留（Issue #65）", async () => {
    const sess = makeSessionSummary("sess-65-send-only", "Attachment Only Send");
    const att1 = {
      id: "att-65-only-1",
      kind: "image" as const,
      name: "diagram-only.png",
      path: "/.tracking-harness/uploads/diagram-only.png",
      mimeType: "image/png",
      sizeBytes: 4096
    };
    const att2 = makeAttachment("att-65-only-2", "notes-only.txt");
    let failNextSend = false;
    const sentPayloads: Array<Record<string, unknown>> = [];

    const call = vi.fn(async (method: string, params?: Record<string, unknown>) => {
      if (method === "session.send") {
        if (failNextSend) {
          throw new Error("Simulated network error");
        }
        sentPayloads.push(params ?? {});
        const attachments = (params?.attachments as Array<typeof att1>) ?? [];
        useHarnessStore.getState().applyEventEnvelope({
          seq: sentPayloads.length,
          sessionId: sess.id,
          runId: `run-65-${sentPayloads.length}`,
          timestamp: new Date().toISOString(),
          event: {
            type: "message.user",
            messageId: `u-65-${sentPayloads.length}`,
            content: String(params?.content ?? ""),
            attachments
          }
        });
        return { runId: `run-65-${sentPayloads.length}`, accepted: true };
      }
      if (method === "session.list") {
        return [sess];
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
      sessions: [sess],
      activeSessionId: sess.id,
      activeSessionStatus: "idle",
      pendingAttachments: [],
      settings: {
        ...makeMockSettings(),
        activeModelId: "",
        models: []
      }
    });

    const bridge = createBrowserPlatformBridge({ isDesktop: false, platform: "web" });
    const { container } = render(<WorkbenchLayout platformBridge={bridge} />);
    let sendButton = screen.getByRole("button", { name: "发送消息" }) as HTMLButtonElement;
    const textarea = screen.getByTestId("composer-input");

    // 1. 无文本且无附件时按钮禁用
    expect(sendButton.disabled).toBe(true);

    // 2. 挂载附件后即使无文本也解锁发送；未配置模型时点击发送提示配置模型而非发出 RPC
    act(() => {
      useHarnessStore.getState().addPendingAttachment(att1);
    });
    expect(sendButton.disabled).toBe(false);
    fireEvent.click(sendButton);
    expect(within(screen.getByTestId("composer-dock")).getByText("暂未配置可用模型")).toBeTruthy();
    expect(screen.queryByText(/请先在设置中添加供应商并启用模型/)).toBeNull();
    expect(call).not.toHaveBeenCalledWith("session.send", expect.anything());

    // 3. 运行时只可停止，不触发纯附件发送
    act(() => {
      useHarnessStore.setState({
        settings: makeMockSettings(),
        activeSessionStatus: "running"
      });
    });
    expect(screen.queryByRole("button", { name: "发送消息" })).toBeNull();
    expect(screen.getByRole("button", { name: "停止" })).toBeTruthy();
    fireEvent.keyDown(textarea, { key: "Enter" });
    expect(call).not.toHaveBeenCalledWith("session.send", expect.anything());
    expect(useHarnessStore.getState().pendingAttachments).toEqual([att1]);

    // 4. 恢复 idle 后点击 Send 按钮发送纯附件消息
    act(() => {
      useHarnessStore.setState({ activeSessionStatus: "idle" });
    });
    sendButton = screen.getByRole("button", { name: "发送消息" }) as HTMLButtonElement;
    expect(sendButton.disabled).toBe(false);
    fireEvent.click(sendButton);

    await waitFor(() => {
      expect(sentPayloads).toHaveLength(1);
    });
    expect(sentPayloads[0]).toEqual({
      sessionId: sess.id,
      content: "",
      attachments: [att1]
    });
    expect(useHarnessStore.getState().pendingAttachments).toEqual([]);
    expect(sendButton.disabled).toBe(true);
    const firstBubble = container.querySelector('[data-user-message-id="u-65-1"]') as HTMLElement;
    expect(firstBubble).toBeTruthy();
    expect(firstBubble.querySelector("p")).toBeNull();
    expect(within(firstBubble).getByText("diagram-only.png")).toBeTruthy();

    // 5. 仅挂载附件且仅输入空格后按 Enter：先测试 RPC 失败时保留附件，再测试重试成功发送
    act(() => {
      useHarnessStore.getState().addPendingAttachment(att2);
    });
    failNextSend = true;
    fireEvent.keyDown(textarea, { key: "Enter" });
    await waitFor(() => {
      expect(screen.getByTestId("session-error-card")).toBeTruthy();
    });
    expect(useHarnessStore.getState().pendingAttachments).toEqual([att2]);

    failNextSend = false;
    fireEvent.keyDown(textarea, { key: "Enter" });
    await waitFor(() => {
      expect(sentPayloads).toHaveLength(2);
    });
    expect(sentPayloads[1]).toEqual({
      sessionId: sess.id,
      content: "",
      attachments: [att2]
    });
    expect(useHarnessStore.getState().pendingAttachments).toEqual([]);
    const secondBubble = container.querySelector('[data-user-message-id="u-65-2"]') as HTMLElement;
    expect(secondBubble).toBeTruthy();
    expect(within(secondBubble).getByText("notes-only.txt")).toBeTruthy();
  });

  it("中断挂起期工具胶囊展示等待输入态而非绿色完成，刷新回放与恢复转绿表现一致（Issue #68）", async () => {
    const sessLive = makeSessionSummary("sess-68-live", "Live Clarify");
    const sessReplay = makeSessionSummary("sess-68-replay", "Replay Clarify", "awaiting_clarification");
    const sessLegacyReplay = makeSessionSummary(
      "sess-68-legacy",
      "Legacy Clarify",
      "awaiting_clarification"
    );
    const sessResumed = makeSessionSummary("sess-68-resumed", "Resumed Mid Run", "running");

    const buildReplayEvents = (
      sessionId: string,
      includePrematureMessageCompleted: boolean,
      includeResumeRunning = false
    ): HarnessEventEnvelope[] => {
      const ts = "2026-11-24T08:00:00.000Z";
      const list: HarnessEventEnvelope[] = [
        {
          seq: 1,
          sessionId,
          runId: "run-r1",
          timestamp: ts,
          event: { type: "message.user", messageId: "u-1", content: "[clarify] audit", attachments: [] }
        },
        {
          seq: 2,
          sessionId,
          runId: "run-r1",
          timestamp: ts,
          event: { type: "session.status", status: "running" }
        },
        {
          seq: 3,
          sessionId,
          runId: "run-r1",
          timestamp: ts,
          event: { type: "reasoning.delta", messageId: "ast-1", delta: "Checking files first." }
        },
        {
          seq: 4,
          sessionId,
          runId: "run-r1",
          timestamp: ts,
          event: {
            type: "tool.started",
            toolCallId: "tc-ls",
            toolName: "ls",
            args: { path: "/" },
            category: "filesystem"
          }
        },
        {
          seq: 5,
          sessionId,
          runId: "run-r1",
          timestamp: ts,
          event: {
            type: "tool.completed",
            toolCallId: "tc-ls",
            toolName: "ls",
            result: "README.md",
            durationMs: 5,
            isError: false
          }
        },
        {
          seq: 6,
          sessionId,
          runId: "run-r1",
          timestamp: ts,
          event: {
            type: "tool.started",
            toolCallId: "tc-clarify",
            toolName: "request_clarification",
            args: { title: "Clarify task scope" },
            category: "system"
          }
        },
        {
          seq: 7,
          sessionId,
          runId: "run-r1",
          timestamp: ts,
          event: { type: "session.status", status: "awaiting_clarification" }
        },
        {
          seq: 8,
          sessionId,
          runId: "run-r1",
          timestamp: ts,
          event: {
            type: "clarification.requested",
            interruptId: "int-68-1",
            title: "Clarify task scope",
            questions: [
              {
                id: "output_format",
                question: "Which output format should be generated?",
                multiSelect: false,
                allowFreeText: true,
                options: [
                  { id: "md", label: "Markdown Report", recommended: true },
                  { id: "json", label: "Structured JSON" }
                ]
              }
            ]
          }
        }
      ];
      if (includePrematureMessageCompleted) {
        list.push({
          seq: 9,
          sessionId,
          runId: "run-r1",
          timestamp: ts,
          event: {
            type: "message.completed",
            messageId: "ast-1",
            content: "",
            reasoning: "Checking files first."
          }
        });
      }
      if (includeResumeRunning) {
        list.push({
          seq: 10,
          sessionId,
          runId: "run-r2",
          timestamp: ts,
          event: { type: "session.status", status: "running" }
        });
      }
      return list;
    };

    const call = vi.fn(async (method: string, params?: Record<string, unknown>) => {
      if (method === "session.get") {
        const sid = String(params?.sessionId ?? "");
        if (sid === sessReplay.id) {
          return {
            session: sessReplay,
            events: buildReplayEvents(sessReplay.id, false),
            todos: [],
            diffs: [],
            artifacts: []
          };
        }
        if (sid === sessLegacyReplay.id) {
          return {
            session: sessLegacyReplay,
            events: buildReplayEvents(sessLegacyReplay.id, true),
            todos: [],
            diffs: [],
            artifacts: []
          };
        }
        if (sid === sessResumed.id) {
          return {
            session: sessResumed,
            events: buildReplayEvents(sessResumed.id, false, true),
            todos: [],
            diffs: [],
            artifacts: []
          };
        }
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
      sessions: [sessLive, sessReplay, sessLegacyReplay, sessResumed],
      activeSessionId: sessLive.id,
      activeSessionStatus: "idle",
      viewDensity: "normal",
      settings: makeMockSettings(),
      lastSeenSeq: 0
    });

    const bridge = createBrowserPlatformBridge({ isDesktop: false, platform: "web" });
    const { container } = render(<WorkbenchLayout platformBridge={bridge} />);

    // 1. 实时流路径：已完成前置工具为绿色 complete，挂起工具为 awaiting-input 且带陶土橙等待图标与徽章
    act(() => {
      for (const env of buildReplayEvents(sessLive.id, false)) {
        useHarnessStore.getState().applyEventEnvelope(env);
      }
    });

    // 默认态不叠强调色边框卡片，直接在单行过程体现等待状态，展开后可见全部步骤 (#353)
    expect(screen.queryByTestId("agent-activity-surfaced-tools")).toBeNull();
    expect(container.querySelector('[data-tool-name="ls"]')).toBeNull();
    expect(container.querySelector('[data-tool-name="request_clarification"]')).toBeNull();
    expect(screen.getByTestId("agent-activity-bar").getAttribute("data-activity-state")).toBe(
      "awaiting"
    );
    expect(screen.getByTestId("agent-activity-label").textContent).toBe("等待需求澄清确认");
    expect(screen.getByText("Clarify task scope")).toBeTruthy();

    fireEvent.click(screen.getByTestId("agent-activity-toggle"));
    const lsCapsule = container.querySelector('[data-tool-name="ls"]') as HTMLElement;
    expect(lsCapsule.getAttribute("data-tool-status")).toBe("complete");
    expect((lsCapsule.querySelector("svg") as SVGElement).classList).toContain("text-diff-add-fg");
    const clarifyCapsule = container.querySelector('[data-tool-name="request_clarification"]') as HTMLElement;
    expect(clarifyCapsule.getAttribute("data-tool-status")).toBe("awaiting-input");
    expect(within(clarifyCapsule).getByTestId("tool-call-awaiting-badge").textContent).toBe(
      "等待输入"
    );
    expect((clarifyCapsule.querySelector("svg") as SVGElement).classList).toContain("text-accent");

    // Summary 密度下仍保留等待输入行与等待步骤，已完成步骤则隐藏
    act(() => {
      useHarnessStore.getState().setViewDensity("summary");
    });
    expect(container.querySelector('[data-tool-name="ls"]')).toBeNull();
    expect(
      container.querySelector('[data-tool-name="request_clarification"][data-tool-status="awaiting-input"]')
    ).toBeTruthy();
    act(() => {
      useHarnessStore.getState().setViewDensity("normal");
    });

    // 2. 刷新回放路径（含历史提前 message.completed 日志）均保持等待输入态一致
    for (const replayId of [sessReplay.id, sessLegacyReplay.id]) {
      await act(async () => {
        await useHarnessStore.getState().selectSession(replayId, false);
      });
      expect(screen.getByTestId("agent-activity-bar").getAttribute("data-activity-state")).toBe(
        "awaiting"
      );
      expect(screen.getByTestId("agent-activity-label").textContent).toBe("等待需求澄清确认");
      const replayToggle = screen.getByTestId("agent-activity-toggle");
      if (replayToggle.getAttribute("aria-expanded") !== "true") {
        fireEvent.click(replayToggle);
      }
      const replayedCapsule = container.querySelector(
        '[data-tool-name="request_clarification"]'
      ) as HTMLElement;
      expect(replayedCapsule.getAttribute("data-tool-status")).toBe("awaiting-input");
      expect(within(replayedCapsule).getByTestId("tool-call-awaiting-badge").textContent).toBe(
        "等待输入"
      );
      expect(screen.getByText("Clarify task scope")).toBeTruthy();
    }

    // 3. 恢复后进入 running 状态，刷新回放不再残存幽灵澄清卡片，单行过程实时展示正在请求澄清
    await act(async () => {
      await useHarnessStore.getState().selectSession(sessResumed.id, false);
    });
    expect(useHarnessStore.getState().pendingInterrupt).toBeNull();
    expect(screen.queryByText("Clarify task scope")).toBeNull();
    expect(screen.getByTestId("agent-activity-label").textContent).toContain("正在请求需求澄清");
    const resumedToggle = screen.getByTestId("agent-activity-toggle");
    if (resumedToggle.getAttribute("aria-expanded") !== "true") {
      fireEvent.click(resumedToggle);
    }
    expect(
      container.querySelector('[data-tool-name="request_clarification"]')?.getAttribute("data-tool-status")
    ).toBe("running");

    // 4. 实时流收到 tool.completed + idle 后转为绿色完成态
    act(() => {
      const apply = useHarnessStore.getState().applyEventEnvelope;
      apply({
        seq: 11,
        sessionId: sessResumed.id,
        runId: "run-r2",
        timestamp: "2026-11-24T08:00:05.000Z",
        event: {
          type: "tool.completed",
          toolCallId: "tc-clarify",
          toolName: "request_clarification",
          result: '{"status":"clarified"}',
          durationMs: 25,
          isError: false
        }
      });
      apply({
        seq: 12,
        sessionId: sessResumed.id,
        runId: "run-r2",
        timestamp: "2026-11-24T08:00:06.000Z",
        event: {
          type: "message.completed",
          messageId: "ast-2",
          content: "Report generated."
        }
      });
      apply({
        seq: 13,
        sessionId: sessResumed.id,
        runId: "run-r2",
        timestamp: "2026-11-24T08:00:07.000Z",
        event: { type: "session.status", status: "idle" }
      });
    });

    const settledCapsule = container.querySelector(
      '[data-tool-name="request_clarification"]'
    ) as HTMLElement;
    expect(settledCapsule.getAttribute("data-tool-status")).toBe("complete");
    expect(within(settledCapsule).queryByTestId("tool-call-awaiting-badge")).toBeNull();
    expect((settledCapsule.querySelector("svg") as SVGElement).classList).toContain("text-diff-add-fg");

    // 5. 验证 awaiting_approval 与 awaiting_takeover 工具在单行过程与展开步骤中均显示等待输入态且不露出原始工具名
    act(() => {
      useHarnessStore.setState({
        activeSessionStatus: "awaiting_approval",
        pendingInterrupt: {
          kind: "approval",
          interruptId: "int-app-68",
          toolName: "write_file",
          args: { file_path: "/x.txt" },
          description: "Approve write_file"
        },
        messages: [
          {
            id: "ast-app",
            role: "assistant",
            text: "",
            toolCalls: [
              {
                toolCallId: "tc-app",
                toolName: "write_file",
                args: { file_path: "/x.txt" },
                category: "filesystem",
                status: "running"
              }
            ],
            diffs: [],
            artifacts: [],
            createdAt: "2026-11-24T08:01:00.000Z",
            isStreaming: true
          }
        ]
      });
    });
    expect(screen.getByTestId("agent-activity-label").textContent).toBe("等待审批 · 写入 x.txt");
    fireEvent.click(screen.getByTestId("agent-activity-toggle"));
    expect(
      container.querySelector('[data-tool-name="write_file"]')?.getAttribute("data-tool-status")
    ).toBe("awaiting-input");

    act(() => {
      useHarnessStore.setState({
        activeSessionStatus: "awaiting_takeover",
        pendingInterrupt: {
          kind: "takeover",
          interruptId: "int-take-68",
          reason: "captcha",
          url: "https://example.com/login",
          message: "Solve captcha"
        },
        messages: [
          {
            id: "ast-take",
            role: "assistant",
            text: "",
            toolCalls: [
              {
                toolCallId: "tc-take",
                toolName: "browser_request_takeover",
                args: {},
                category: "browser",
                status: "running"
              }
            ],
            diffs: [],
            artifacts: [],
            createdAt: "2026-11-24T08:02:00.000Z",
            isStreaming: true
          }
        ]
      });
    });
    expect(screen.getByTestId("agent-activity-label").textContent).toContain("等待人工接管");
    const takeToggle = screen.getByTestId("agent-activity-toggle");
    if (takeToggle.getAttribute("aria-expanded") !== "true") {
      fireEvent.click(takeToggle);
    }
    expect(
      container
        .querySelector('[data-tool-name="browser_request_takeover"]')
        ?.getAttribute("data-tool-status")
    ).toBe("awaiting-input");
  });

  it("中断挂起期间锁定 Composer 普通消息发送与 store.sendMessage 并发入口，同时保留 / 本地指令（Issue #68）", async () => {
    const sess = makeSessionSummary("sess-68-composer", "Composer Guard", "awaiting_clarification");
    const newSess = makeSessionSummary("sess-68-new", "New Session", "idle");
    const att = makeAttachment("att-68-guard", "spec.md");

    const call = vi.fn(async (method: string, params?: Record<string, unknown>) => {
      if (method === "session.sideChat") {
        return { sideChatId: String(params?.sideChatId ?? "s1"), answer: "Side explanation" };
      }
      if (method === "session.create") {
        return newSess;
      }
      if (method === "session.get") {
        return { session: newSess, events: [], todos: [], diffs: [], artifacts: [] };
      }
      if (method === "session.list") {
        return [sess, newSess];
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
      sessions: [sess],
      activeSessionId: sess.id,
      activeSessionStatus: "awaiting_clarification",
      pendingInterrupt: {
        kind: "clarification",
        interruptId: "int-guard-1",
        title: "Clarify task scope",
        questions: [
          {
            id: "fmt",
            question: "Select format",
            multiSelect: false,
            allowFreeText: false,
            options: [{ id: "md", label: "Markdown" }]
          }
        ]
      },
      messages: [
        {
          id: "u-guard",
          role: "user",
          text: "[clarify] test",
          toolCalls: [],
          diffs: [],
          artifacts: [],
          createdAt: "2026-11-24T08:05:00.000Z"
        }
      ],
      settings: makeMockSettings(),
      sideChatOpen: false,
      sideChatMessages: []
    });

    const bridge = createBrowserPlatformBridge({ isDesktop: false, platform: "web" });
    render(<WorkbenchLayout platformBridge={bridge} />);

    // 1. 引导条与输入框占位符提示等待上方确认，不再追加「斜杠命令（/）仍可使用」(#500)
    const interruptGuard = screen.getByTestId("composer-interrupt-guard");
    expect(interruptGuard.textContent).toBe("等待你在上方回答澄清问题后继续。");
    expect(interruptGuard.textContent).not.toContain("斜杠命令");
    const textarea = screen.getByTestId("composer-input");
    expect(getComposerPlaceholder(textarea)).toBe("请先处理上方的待确认提示...");
    const sendButton = screen.getByRole("button", { name: "发送消息" }) as HTMLButtonElement;

    // 2. 输入普通消息或挂载附件时禁用发送按钮，按 Enter 也不会触发 session.send
    setComposerInputValue(textarea, "Bypass clarification card");
    expect(sendButton.disabled).toBe(true);
    fireEvent.keyDown(textarea, { key: "Enter" });
    await act(async () => {
      await Promise.resolve();
    });
    expect(call).not.toHaveBeenCalledWith("session.send", expect.anything());
    expect(useHarnessStore.getState().pendingInterrupt?.interruptId).toBe("int-guard-1");

    act(() => {
      useHarnessStore.getState().addPendingAttachment(att);
    });
    expect(sendButton.disabled).toBe(true);

    // 3. 直接调用 store.sendMessage 同样被拒绝，且保留 pendingInterrupt 与附件
    let directSendOk = true;
    await act(async () => {
      directSendOk = await useHarnessStore.getState().sendMessage("Direct store bypass");
    });
    expect(directSendOk).toBe(false);
    expect(call).not.toHaveBeenCalledWith("session.send", expect.anything());
    expect(useHarnessStore.getState().pendingInterrupt?.interruptId).toBe("int-guard-1");
    expect(useHarnessStore.getState().pendingAttachments).toEqual([att]);

    // 4. 保留 / 本地指令：/side 与 /new 在中断挂起期间均可正常执行
    setComposerInputValue(textarea, "/side explain options");
    expect(sendButton.disabled).toBe(false);
    fireEvent.keyDown(textarea, { key: "Enter" });
    await waitFor(() => {
      expect(call).toHaveBeenCalledWith(
        "session.sideChat",
        expect.objectContaining({ sessionId: sess.id, prompt: "explain options" })
      );
    });

    setComposerInputValue(textarea, "/new");
    expect(sendButton.disabled).toBe(false);
    fireEvent.click(sendButton);
    await waitFor(() => {
      expect(useHarnessStore.getState().activeSessionId).toBeNull();
      expect(useHarnessStore.getState().pendingInterrupt).toBeNull();
    });
    expect(call).not.toHaveBeenCalledWith("session.create", expect.anything());
    expect(call).not.toHaveBeenCalledWith("session.send", expect.anything());

    // 复位 sideChat 状态避免影响后续用例
    act(() => {
      useHarnessStore.setState({ sideChatOpen: false, sideChatMessages: [] });
    });
  });

  it("单回合连续两次命令审批在实时流、历史重复事件回放与终态收口下均不产生重复执行状态（Issue #415）", async () => {
    const sessLive = makeSessionSummary("sess-415-live", "Live Sequential Approval", "idle");
    const sessLegacyDup = makeSessionSummary("sess-415-legacy", "Legacy Duplicate Replay", "idle");
    const ts = "2026-12-06T12:00:00.000Z";

    const buildLegacyDuplicateEvents = (sessionId: string): HarnessEventEnvelope[] => [
      {
        seq: 1,
        sessionId,
        runId: "run-415",
        timestamp: ts,
        event: { type: "message.user", messageId: "u-415", content: "执行两个需要审批的命令", attachments: [] }
      },
      {
        seq: 2,
        sessionId,
        runId: "run-415",
        timestamp: ts,
        event: { type: "session.status", status: "running" }
      },
      {
        seq: 3,
        sessionId,
        runId: "run-415",
        timestamp: ts,
        event: { type: "token.delta", messageId: "ast-415-1", delta: "先执行命令 1。", segmentIndex: 0 }
      },
      {
        seq: 4,
        sessionId,
        runId: "run-415",
        timestamp: ts,
        event: {
          type: "tool.started",
          toolCallId: "tc-415-cmd-1",
          toolName: "execute",
          args: { command: "echo one" },
          category: "shell",
          messageId: "ast-415-1",
          segmentIndex: 1
        }
      },
      {
        seq: 5,
        sessionId,
        runId: "run-415",
        timestamp: ts,
        event: { type: "session.status", status: "awaiting_approval" }
      },
      {
        seq: 6,
        sessionId,
        runId: "run-415",
        timestamp: ts,
        event: {
          type: "approval.requested",
          interruptId: "int-415-1",
          toolName: "execute",
          args: { command: "echo one" },
          description: "Approve execute 1",
          allowedDecisions: ["approve", "edit", "reject"]
        }
      },
      // 模拟审批后历史遗留的跨消息重复 tool.started
      {
        seq: 7,
        sessionId,
        runId: "run-415",
        timestamp: ts,
        event: { type: "session.status", status: "running" }
      },
      {
        seq: 8,
        sessionId,
        runId: "run-415",
        timestamp: ts,
        event: {
          type: "tool.started",
          toolCallId: "tc-415-cmd-1",
          toolName: "execute",
          args: { command: "echo one" },
          category: "shell",
          messageId: "ast-415-2",
          segmentIndex: 0
        }
      },
      {
        seq: 9,
        sessionId,
        runId: "run-415",
        timestamp: ts,
        event: {
          type: "tool.completed",
          toolCallId: "tc-415-cmd-1",
          toolName: "execute",
          result: "one",
          durationMs: 12,
          isError: false,
          messageId: "ast-415-2"
        }
      },
      {
        seq: 10,
        sessionId,
        runId: "run-415",
        timestamp: ts,
        event: {
          type: "tool.started",
          toolCallId: "tc-415-cmd-2",
          toolName: "execute",
          args: { command: "echo two" },
          category: "shell",
          messageId: "ast-415-2",
          segmentIndex: 0
        }
      },
      {
        seq: 11,
        sessionId,
        runId: "run-415",
        timestamp: ts,
        event: { type: "session.status", status: "awaiting_approval" }
      },
      {
        seq: 12,
        sessionId,
        runId: "run-415",
        timestamp: ts,
        event: {
          type: "approval.requested",
          interruptId: "int-415-2",
          toolName: "execute",
          args: { command: "echo two" },
          description: "Approve execute 2",
          allowedDecisions: ["approve", "edit", "reject"]
        }
      },
      {
        seq: 13,
        sessionId,
        runId: "run-415",
        timestamp: ts,
        event: { type: "session.status", status: "running" }
      },
      {
        seq: 14,
        sessionId,
        runId: "run-415",
        timestamp: ts,
        event: {
          type: "tool.started",
          toolCallId: "tc-415-cmd-2",
          toolName: "execute",
          args: { command: "echo two" },
          category: "shell",
          messageId: "ast-415-3",
          segmentIndex: 0
        }
      },
      {
        seq: 15,
        sessionId,
        runId: "run-415",
        timestamp: ts,
        event: {
          type: "tool.completed",
          toolCallId: "tc-415-cmd-2",
          toolName: "execute",
          result: "two",
          durationMs: 15,
          isError: false,
          messageId: "ast-415-3"
        }
      },
      {
        seq: 16,
        sessionId,
        runId: "run-415",
        timestamp: ts,
        event: {
          type: "message.completed",
          messageId: "ast-415-3",
          content: "全部命令执行完毕。"
        }
      },
      {
        seq: 17,
        sessionId,
        runId: "run-415",
        timestamp: ts,
        event: { type: "session.status", status: "idle" }
      }
    ];

    const call = vi.fn(async (method: string, params?: Record<string, unknown>) => {
      if (method === "session.get" && params?.sessionId === sessLegacyDup.id) {
        return {
          session: sessLegacyDup,
          events: buildLegacyDuplicateEvents(sessLegacyDup.id),
          todos: [],
          diffs: [],
          artifacts: []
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
      sessions: [sessLive, sessLegacyDup],
      activeSessionId: sessLive.id,
      activeSessionStatus: "idle",
      viewDensity: "normal",
      settings: makeMockSettings(),
      lastSeenSeq: 0
    });

    const bridge = createBrowserPlatformBridge({ isDesktop: false, platform: "web" });
    const { container } = render(<WorkbenchLayout platformBridge={bridge} />);

    // 1. 实时流输入含重复事件的序列：按 toolCallId 跨气泡去重并全部收口为 complete
    act(() => {
      for (const env of buildLegacyDuplicateEvents(sessLive.id)) {
        useHarnessStore.getState().applyEventEnvelope(env);
      }
    });

    const liveStoreMsgs = useHarnessStore.getState().messages.filter((m) => m.role === "assistant");
    expect(liveStoreMsgs.every((m) => !m.isStreaming)).toBe(true);
    expect(liveStoreMsgs.flatMap((m) => m.toolCalls.map((t) => t.toolCallId))).toEqual([
      "tc-415-cmd-1",
      "tc-415-cmd-2"
    ]);
    expect(liveStoreMsgs.flatMap((m) => m.toolCalls).every((t) => t.status === "complete")).toBe(true);
    expect(container.querySelectorAll('[data-testid="agent-activity-bar"][data-activity-state="running"]')).toHaveLength(0);

    // 2. 刷新回放路径（selectSession 重建）：同样精确去重且无残留 running
    await act(async () => {
      await useHarnessStore.getState().selectSession(sessLegacyDup.id, false);
    });
    const replayStoreMsgs = useHarnessStore.getState().messages.filter((m) => m.role === "assistant");
    expect(replayStoreMsgs.every((m) => !m.isStreaming)).toBe(true);
    expect(replayStoreMsgs.flatMap((m) => m.toolCalls.map((t) => t.toolCallId))).toEqual([
      "tc-415-cmd-1",
      "tc-415-cmd-2"
    ]);
    expect(replayStoreMsgs.flatMap((m) => m.toolCalls).every((t) => t.status === "complete")).toBe(true);
    expect(container.querySelectorAll('[data-testid="agent-activity-bar"][data-activity-state="running"]')).toHaveLength(0);

    const toggles = screen.getAllByTestId("agent-activity-toggle");
    for (const toggle of toggles) {
      if (toggle.getAttribute("aria-expanded") !== "true") {
        fireEvent.click(toggle);
      }
    }
    expect(container.querySelectorAll('[data-tool-call-id="tc-415-cmd-1"]')).toHaveLength(1);
    expect(container.querySelectorAll('[data-tool-call-id="tc-415-cmd-2"]')).toHaveLength(1);
    expect(
      container.querySelector('[data-tool-call-id="tc-415-cmd-1"]')?.getAttribute("data-tool-status")
    ).toBe("complete");
    expect(
      container.querySelector('[data-tool-call-id="tc-415-cmd-2"]')?.getAttribute("data-tool-status")
    ).toBe("complete");
  });

  it("跨消息重复 tool.started 与同 runId 追踪入口在回放和实时流路径下自动去重 (#415)", async () => {
    const sessReplay = makeSessionSummary("sess-415-replay", "Replay Duplicate Tools");
    const sessLive = makeSessionSummary("sess-415-live", "Live Duplicate Tools");
    const ts = "2026-12-06T10:00:00.000Z";

    const traceRun = {
      runId: "run-415",
      sessionId: sessReplay.id,
      traceLevel: "summary" as const,
      status: "completed" as const,
      userPromptPreview: "Run git status",
      startedAt: ts,
      completedAt: ts,
      totalDurationMs: 1200,
      activeDurationMs: 900,
      waitDurationMs: 300,
      llmCallCount: 2,
      llmDurationMs: 700,
      toolCallCount: 1,
      toolDurationMs: 25,
      payloadBytes: 0,
      modelLabel: "Mock Agent",
      source: "mock" as const
    };

    const replayEvents: HarnessEventEnvelope[] = [
      {
        seq: 1,
        sessionId: sessReplay.id,
        runId: "run-415",
        timestamp: ts,
        event: { type: "message.user", messageId: "u-415", content: "Run git status", attachments: [] }
      },
      {
        seq: 2,
        sessionId: sessReplay.id,
        runId: "run-415",
        timestamp: ts,
        event: {
          type: "tool.started",
          toolCallId: "tc-dup-exec",
          toolName: "execute",
          args: { command: "git status" },
          category: "shell",
          messageId: "ast-415-1"
        }
      },
      {
        seq: 3,
        sessionId: sessReplay.id,
        runId: "run-415",
        timestamp: ts,
        event: {
          type: "tool.started",
          toolCallId: "tc-dup-exec",
          toolName: "execute",
          args: { command: "git status" },
          category: "shell",
          messageId: "ast-415-2"
        }
      },
      {
        seq: 4,
        sessionId: sessReplay.id,
        runId: "run-415",
        timestamp: ts,
        event: {
          type: "tool.completed",
          toolCallId: "tc-dup-exec",
          toolName: "execute",
          result: "clean",
          durationMs: 25,
          isError: false,
          messageId: "ast-415-2"
        }
      },
      {
        seq: 5,
        sessionId: sessReplay.id,
        runId: "run-415",
        timestamp: ts,
        event: {
          type: "message.completed",
          messageId: "ast-415-2",
          content: "Done."
        }
      },
      {
        seq: 6,
        sessionId: sessReplay.id,
        runId: "run-415",
        timestamp: ts,
        event: { type: "session.status", status: "idle" }
      }
    ];

    const call = vi.fn(async (method: string, params?: Record<string, unknown>) => {
      if (method === "session.get" && params?.sessionId === sessReplay.id) {
        return {
          session: sessReplay,
          events: replayEvents,
          todos: [],
          diffs: [],
          artifacts: []
        };
      }
      if (method === "trace.listRuns") {
        return { runs: [traceRun] };
      }
      if (method === "trace.getRun") {
        return { run: traceRun, spans: [] };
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
      sessions: [sessReplay, sessLive],
      activeSessionId: sessLive.id,
      activeSessionStatus: "running",
      viewDensity: "normal",
      settings: makeMockSettings(),
      lastSeenSeq: 0,
      traceRuns: []
    });

    const bridge = createBrowserPlatformBridge({ isDesktop: false, platform: "web" });
    const { container } = render(<WorkbenchLayout platformBridge={bridge} />);

    // 1. 实时流路径：跨消息重复收到同一 toolCallId 的 tool.started 不追加副本，收到 tool.completed 后变为完成态
    act(() => {
      for (const env of replayEvents.slice(0, 3)) {
        useHarnessStore.getState().applyEventEnvelope({
          ...env,
          sessionId: sessLive.id
        });
      }
    });

    vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
    try {
      act(() => {
        useHarnessStore.setState({
          traceRuns: [{
            ...traceRun,
            sessionId: sessLive.id,
            status: "running",
            startedAt: new Date().toISOString(),
            completedAt: undefined,
            totalDurationMs: 0
          }]
        });
      });
      const liveBar = screen.getByTestId("agent-activity-bar");
      const liveSummary = screen.getByTestId("msg-trace-summary");
      expect(liveSummary.getAttribute("data-trace-placement")).toBe("inline");
      expect(liveBar.contains(liveSummary)).toBe(true);
      expect(liveSummary.textContent).toBe("0ms");
      // 进行中只由过程行左侧转一圈，行尾用时本身不再带第二个转圈
      expect(liveSummary.querySelector("svg")).toBeNull();
      expect(liveBar.querySelectorAll('[class*="animate-spin"]')).toHaveLength(1);
      expect(container.querySelectorAll('[data-trace-placement="standalone"]')).toHaveLength(0);
      act(() => vi.advanceTimersByTime(1000));
      expect(liveSummary.textContent).toBe("1.00s");
      act(() => useHarnessStore.setState({
        traceRuns: [{ ...traceRun, sessionId: sessLive.id }]
      }));
      act(() => vi.advanceTimersByTime(2000));
      expect(liveSummary.textContent).toBe("1.20s");
      expect(liveSummary.querySelector("svg")).toBeNull();
    } finally {
      vi.useRealTimers();
    }

    const liveTools = useHarnessStore.getState().messages.flatMap((m) => m.toolCalls);
    expect(liveTools.filter((t) => t.toolCallId === "tc-dup-exec")).toHaveLength(1);
    expect(liveTools[0]?.status).toBe("running");

    act(() => {
      for (const env of replayEvents.slice(3)) {
        useHarnessStore.getState().applyEventEnvelope({
          ...env,
          sessionId: sessLive.id
        });
      }
    });

    const completedLiveTools = useHarnessStore.getState().messages.flatMap((m) => m.toolCalls);
    expect(completedLiveTools.filter((t) => t.toolCallId === "tc-dup-exec")).toHaveLength(1);
    expect(completedLiveTools[0]?.status).toBe("complete");

    // 2. 回放路径：历史日志中跨消息的重复 tool.started 自动去重，且同 runId 的用时并入过程行，仅显示 1 个追踪入口
    await act(async () => {
      await useHarnessStore.getState().selectSession(sessReplay.id, false);
    });
    act(() => {
      useHarnessStore.setState({ traceRuns: [traceRun] });
    });

    await waitFor(() => {
      expect(screen.getAllByTestId("msg-trace-summary")).toHaveLength(1);
    });
    const replayedTools = useHarnessStore.getState().messages.flatMap((m) => m.toolCalls);
    expect(replayedTools.filter((t) => t.toolCallId === "tc-dup-exec")).toHaveLength(1);
    expect(replayedTools[0]?.status).toBe("complete");
    for (const toggle of screen.getAllByTestId("agent-activity-toggle")) {
      if (toggle.getAttribute("aria-expanded") !== "true") {
        fireEvent.click(toggle);
      }
    }
    expect(screen.queryByText(/正在执行命令/)).toBeNull();
    const executeCapsules = container.querySelectorAll('[data-tool-name="execute"]');
    expect(executeCapsules).toHaveLength(1);
    expect(executeCapsules[0]?.getAttribute("data-tool-status")).toBe("complete");
    const summary = screen.getByTestId("msg-trace-summary");
    expect(summary.getAttribute("data-trace-placement")).toBe("inline");
    expect(summary.textContent).toBe("1.20s");
    expect(summary.closest('[data-testid="agent-activity-bar"]')).toBeTruthy();
    expect(summary.closest("[data-message-id]")?.getAttribute("data-message-id")).toBe("ast-415-1");
    expect(container.querySelectorAll('[data-trace-placement="standalone"]')).toHaveLength(0);
    fireEvent.click(summary);
    await waitFor(() => {
      expect(call).toHaveBeenCalledWith("trace.getRun", { sessionId: sessReplay.id, runId: traceRun.runId });
      expect(screen.getByTestId("trace-inspector-pane")).toBeTruthy();
    });
    expect(screen.queryByTestId("workbench-toast")).toBeNull();

    act(() => useHarnessStore.setState({
      sessions: [{ ...sessReplay, kind: "group" }, sessLive]
    }));
    expect(screen.queryByTestId("msg-trace-summary")).toBeNull();
  });
});
