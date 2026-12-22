// @vitest-environment happy-dom
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createBrowserPlatformBridge } from "../bridge/platform-bridge.js";
import { DiffReviewerPane } from "../components/DiffReviewerPane.js";
import { PendingInterruptCard } from "../components/ChatThread.js";
import { MessageActionConfirmDialog } from "../components/chat-thread/MessageActionConfirmDialog.js";
import { useHarnessStore } from "../store/useHarnessStore.js";
import { parseUnifiedDiff, resolveDiffCommentTarget } from "../utils/unified-diff.js";
import { REAL_SHOW_TOAST, registerUiWorkbenchHooks } from "./helpers/ui-test-helpers.js";

registerUiWorkbenchHooks();

describe("#654 DiffReviewerPane 并排批注坐标、整栏同步滚动、EOF 中文化、空态与跨文件闭环", () => {
  const realClient = useHarnessStore.getState().client;

  afterEach(() => {
    useHarnessStore.setState({
      client: realClient,
      diffs: [],
      activeDiffId: null,
      inlineComments: [],
      activeSessionId: null,
      activeSessionStatus: "idle",
      toastMessage: null
    });
    vi.restoreAllMocks();
  });

  it("resolveDiffCommentTarget 在并排视图左侧严格绑定 oldLine+before、右侧严格绑定 newLine+after", () => {
    const parsed = parseUnifiedDiff(
      [
        "@@ -2,3 +2,4 @@",
        " const a = 1;",
        "-const b = 2;",
        "+const b = 20;",
        "+const c = 30;",
        " return a + b;"
      ].join("\n")
    );
    const contextAfterShift = parsed.hunks[0]!.lines[4]!;
    expect(contextAfterShift.kind).toBe("context");
    expect(contextAfterShift.oldLine).toBe(4);
    expect(contextAfterShift.newLine).toBe(5);

    expect(resolveDiffCommentTarget(contextAfterShift, "left")).toEqual({
      line: 4,
      side: "before"
    });
    expect(resolveDiffCommentTarget(contextAfterShift, "right")).toEqual({
      line: 5,
      side: "after"
    });
    expect(resolveDiffCommentTarget(contextAfterShift)).toEqual({
      line: 5,
      side: "after"
    });
  });

  it("并排视图上下文行左右批注独立绑定且互不误高亮，具备批注入口图标、计数徽章与中文化 EOF 提示", () => {
    const patchWithOffsetAndEof = [
      "diff --git a/src/math.ts b/src/math.ts",
      "--- a/src/math.ts",
      "+++ b/src/math.ts",
      "@@ -2,3 +2,4 @@",
      " const a = 1;",
      "-const b = 2;",
      "+const b = 20;",
      "+const c = 30;",
      " return a + b;",
      "\\ No newline at end of file",
      ""
    ].join("\n");

    useHarnessStore.setState({
      diffs: [
        {
          diffId: "diff-math",
          filePath: "/src/math.ts",
          additions: 2,
          deletions: 1,
          patch: patchWithOffsetAndEof,
          timestamp: "2026-12-21T00:00:00.000Z"
        }
      ],
      activeDiffId: "diff-math",
      inlineComments: []
    });

    render(<DiffReviewerPane />);
    const pane = screen.getByLabelText("Diff 审查");

    // 1. 内联视图中文化 EOF 提示，不再暴露英文 \ No newline at end of file
    expect(pane.querySelector('[data-diff-eof-notice="inline"]')?.textContent).toContain(
      "文件末尾无换行符"
    );
    expect(pane.textContent).not.toContain("No newline at end of file");

    // 2. 切换并排视图：两侧均展示中文化 EOF 提示，且单元格具备添加批注图标且无单行 overflow-x-auto
    fireEvent.click(within(pane).getByRole("button", { name: "并排" }));
    expect(pane.querySelector('[data-diff-eof-notice="left"]')?.textContent).toContain(
      "文件末尾无换行符"
    );
    expect(pane.querySelector('[data-diff-eof-notice="right"]')?.textContent).toContain(
      "文件末尾无换行符"
    );
    expect(pane.textContent).not.toContain("No newline at end of file");

    const leftContextCell = pane.querySelector(
      '[data-split-side="left"][data-diff-line-kind="context"][data-old-line="4"]'
    ) as HTMLElement;
    const rightContextCell = pane.querySelector(
      '[data-split-side="right"][data-diff-line-kind="context"][data-new-line="5"]'
    ) as HTMLElement;
    expect(leftContextCell).toBeTruthy();
    expect(rightContextCell).toBeTruthy();
    expect(leftContextCell.getAttribute("data-comment-line")).toBe("4");
    expect(leftContextCell.getAttribute("data-comment-side")).toBe("before");
    expect(rightContextCell.getAttribute("data-comment-line")).toBe("5");
    expect(rightContextCell.getAttribute("data-comment-side")).toBe("after");
    expect(leftContextCell.querySelector("[data-split-comment-add]")).toBeTruthy();
    expect(rightContextCell.querySelector("[data-split-comment-add]")).toBeTruthy();
    expect(
      leftContextCell.querySelector("[data-diff-code]")?.classList.contains("overflow-x-auto")
    ).toBe(false);

    // 3. 在左侧上下文行（oldLine=4）添加批注：必须保存为 line:4, side:"before"，且仅左侧显示计数与高亮
    fireEvent.click(leftContextCell);
    const leftInput = within(pane).getByPlaceholderText("添加第 4 行的批注...");
    fireEvent.change(leftInput, { target: { value: "检查变更前第 4 行" } });
    fireEvent.keyDown(leftInput, { key: "Enter" });

    expect(useHarnessStore.getState().inlineComments).toEqual([
      expect.objectContaining({
        filePath: "/src/math.ts",
        line: 4,
        side: "before",
        comment: "检查变更前第 4 行"
      })
    ]);
    expect(leftContextCell.querySelector('[data-split-comment-count="1"]')).toBeTruthy();
    expect(leftContextCell.className).toContain("shadow-[inset_2px_0_0_var(--accent)]");
    expect(rightContextCell.querySelector("[data-split-comment-count]")).toBeNull();
    expect(rightContextCell.className).not.toContain("shadow-[inset_2px_0_0_var(--accent)]");

    // 4. 在右侧上下文行（newLine=5）添加批注：必须保存为 line:5, side:"after"，右侧独立展示计数
    fireEvent.click(rightContextCell);
    const rightInput = within(pane).getByPlaceholderText("添加第 5 行的批注...");
    fireEvent.change(rightInput, { target: { value: "检查变更后第 5 行" } });
    fireEvent.keyDown(rightInput, { key: "Enter" });

    expect(useHarnessStore.getState().inlineComments).toHaveLength(2);
    expect(useHarnessStore.getState().inlineComments[1]).toEqual(
      expect.objectContaining({
        filePath: "/src/math.ts",
        line: 5,
        side: "after",
        comment: "检查变更后第 5 行"
      })
    );
    expect(rightContextCell.querySelector('[data-split-comment-count="1"]')).toBeTruthy();
  });

  it("无变更时展示清爽中文空态；底部跨文件批注去重路径并一键切文件；提交防连点并弹成功 Toast", async () => {
    const showToast = vi.fn();
    useHarnessStore.setState({
      diffs: [],
      activeDiffId: null,
      inlineComments: [],
      showToast
    });

    const { rerender } = render(<DiffReviewerPane />);
    expect(screen.getByTestId("diff-empty-state").textContent).toContain("暂无代码变更");

    let resolveSubmit!: (val: { runId: string; accepted: boolean }) => void;
    const call = vi.fn(
      () =>
        new Promise<{ runId: string; accepted: boolean }>((resolve) => {
          resolveSubmit = resolve;
        })
    );

    useHarnessStore.setState({
      client: { call } as never,
      activeSessionId: "sess-diff-654",
      activeSessionStatus: "idle",
      diffs: [
        {
          diffId: "diff-a",
          filePath: "/src/a.ts",
          additions: 1,
          deletions: 0,
          patch: "@@ -0,0 +1 @@\n+export const a = 1;\n",
          timestamp: "2026-12-21T00:00:00.000Z"
        },
        {
          diffId: "diff-b",
          filePath: "/src/b.ts",
          additions: 1,
          deletions: 0,
          patch: "@@ -0,0 +1 @@\n+export const b = 2;\n",
          timestamp: "2026-12-21T00:00:00.000Z"
        }
      ],
      activeDiffId: "diff-a",
      inlineComments: [
        { id: "c-a", filePath: "/src/a.ts", line: 1, side: "after", comment: "A 文件批注" },
        { id: "c-b", filePath: "/src/b.ts", line: 1, side: "after", comment: "B 文件批注" }
      ],
      showToast
    });
    rerender(<DiffReviewerPane />);

    // 底部非当前文件批注分组头可点击一键切换目标 Diff 文件，且条目不再重复打印完整路径
    const switchBtn = screen.getByTestId("comment-group-switch-file");
    expect(switchBtn.textContent).toContain("/src/b.ts");
    const bItem = document.querySelector(
      '[data-inline-comment-item][data-comment-file="/src/b.ts"]'
    ) as HTMLElement;
    expect(bItem.textContent).toContain("L1");
    expect(bItem.textContent).not.toContain("/src/b.ts:1");

    fireEvent.click(switchBtn);
    expect(useHarnessStore.getState().activeDiffId).toBe("diff-b");

    // 顶部「提交 2 条批注」连续点击仅发出 1 次 RPC，提交中按钮禁用且展示提交中状态，成功后弹出中文 Toast
    const submitBtn = screen.getByTestId("submit-inline-comments") as HTMLButtonElement;
    fireEvent.click(submitBtn);
    fireEvent.click(submitBtn);
    expect(call).toHaveBeenCalledTimes(1);
    expect(submitBtn.disabled).toBe(true);
    expect(submitBtn.textContent).toContain("提交中...");

    await act(async () => {
      resolveSubmit({ runId: "run-654", accepted: true });
    });
    await waitFor(() => {
      expect(useHarnessStore.getState().inlineComments).toHaveLength(0);
    });
    expect(showToast).toHaveBeenCalledWith("已提交 2 条批注");
  });
});

describe("#657 澄清卡只读/键盘/清错、审批卡摘要/折叠复制/防丢意见、接管卡只读守卫与回退弹窗重构", () => {
  const realClient = useHarnessStore.getState().client;
  const realClientId = useHarnessStore.getState().clientId;
  const realSubmitClarification = useHarnessStore.getState().submitClarification;
  const realSubmitApproval = useHarnessStore.getState().submitApproval;
  const realSubmitTakeover = useHarnessStore.getState().submitTakeover;
  const realEditAndResend = useHarnessStore.getState().editAndResendMessage;
  const realRegenerate = useHarnessStore.getState().regenerateMessage;
  const realRewind = useHarnessStore.getState().rewindSession;
  const bridge = createBrowserPlatformBridge({ isDesktop: false, platform: "web" });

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
      toastMessage: null,
      submitClarification: realSubmitClarification,
      submitApproval: realSubmitApproval,
      submitTakeover: realSubmitTakeover,
      editAndResendMessage: realEditAndResend,
      regenerateMessage: realRegenerate,
      rewindSession: realRewind
    });
    vi.restoreAllMocks();
  });

  it("ClarificationCard 支持方向键切换单选、改选/切题自动清除旧错误，且只读态全局禁用所有控件", async () => {
    const submitClarification = vi
      .fn()
      .mockRejectedValueOnce(new Error("网络波动，请稍后重试"))
      .mockResolvedValueOnce(undefined);

    useHarnessStore.setState({
      activeSessionId: "sess-clarify-657",
      activeSessionStatus: "awaiting_clarification",
      pendingInterrupt: {
        kind: "clarification",
        interruptId: "int-clarify-657",
        title: "方案确认",
        questions: [
          {
            id: "q1",
            question: "选择目标环境",
            multiSelect: false,
            allowFreeText: true,
            options: [
              { id: "dev", label: "开发环境" },
              { id: "staging", label: "预发环境" },
              { id: "prod", label: "生产环境" }
            ]
          },
          {
            id: "q2",
            question: "确认策略",
            multiSelect: false,
            allowFreeText: false,
            options: [
              { id: "safe", label: "保守" },
              { id: "fast", label: "快速" }
            ]
          }
        ]
      },
      submitClarification
    });

    const { unmount } = render(<PendingInterruptCard platformBridge={bridge} />);

    // 1. 方向键切换单选并同步选中状态
    const devRadio = screen.getByRole("radio", { name: "开发环境" });
    const stagingRadio = screen.getByRole("radio", { name: "预发环境" });
    const prodRadio = screen.getByRole("radio", { name: "生产环境" });

    fireEvent.keyDown(devRadio, { key: "ArrowDown" });
    expect(stagingRadio.getAttribute("aria-checked")).toBe("true");
    expect(document.activeElement).toBe(stagingRadio);

    fireEvent.keyDown(stagingRadio, { key: "ArrowRight" });
    expect(prodRadio.getAttribute("aria-checked")).toBe("true");

    fireEvent.keyDown(prodRadio, { key: "ArrowUp" });
    expect(stagingRadio.getAttribute("aria-checked")).toBe("true");

    // 2. 进入第 2 题提交失败显示错误，改选或点上一题后自动清除错误
    fireEvent.click(screen.getByTestId("clarification-next-btn"));
    fireEvent.click(screen.getByRole("radio", { name: "保守" }));
    fireEvent.click(screen.getByTestId("clarification-submit-btn"));

    await waitFor(() => {
      expect(screen.getByRole("alert").textContent).toContain("网络波动，请稍后重试");
    });

    // 改选第 2 题选项立即清除错误
    fireEvent.click(screen.getByRole("radio", { name: "快速" }));
    expect(screen.queryByRole("alert")).toBeNull();

    // 切回上一题同样不残留错误
    fireEvent.click(screen.getByTestId("clarification-prev-btn"));
    expect(screen.getByTestId("clarification-step-counter").textContent).toBe("第 1/2 题");
    unmount();

    // 3. 远端只读态全局禁用所有选项、输入框、步骤点与上一题/下一题/继续按钮
    useHarnessStore.setState({
      clientId: "observer-client",
      activeSessionControl: {
        controllerClientId: "owner-client",
        controllerDeviceLabel: "设备 A",
        controlledAt: "2026-12-21T00:00:00.000Z",
        controlEpoch: 1,
        allowRemoteControl: true
      },
      pendingInterrupt: {
        kind: "clarification",
        interruptId: "int-clarify-657-ro",
        title: "只读观察",
        questions: [
          {
            id: "q1",
            question: "选择框架",
            multiSelect: false,
            allowFreeText: true,
            options: [{ id: "react", label: "React" }]
          },
          {
            id: "q2",
            question: "选择语言",
            multiSelect: false,
            allowFreeText: false,
            options: [{ id: "ts", label: "TypeScript" }]
          }
        ]
      }
    });

    render(<PendingInterruptCard platformBridge={bridge} />);
    expect((screen.getByRole("radio", { name: "React" }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByPlaceholderText("或输入自定义偏好...") as HTMLInputElement).disabled).toBe(
      true
    );
    expect((screen.getByTestId("clarification-next-btn") as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByTestId("clarification-step-dot-0") as HTMLButtonElement).disabled).toBe(
      true
    );
    expect((screen.getByTestId("clarification-step-dot-1") as HTMLButtonElement).disabled).toBe(
      true
    );
  });

  it("ApprovalCard 优先展示可读摘要、默认折叠原始 JSON 并支持一键复制、空参数隐藏 {}、填拒绝理由防误点批准并支持 Enter 拒绝", async () => {
    const submitApproval = vi.fn(async () => {});
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText }
    });

    useHarnessStore.setState({
      activeSessionId: "sess-appr-657",
      activeSessionStatus: "awaiting_approval",
      pendingInterrupt: {
        kind: "approval",
        interruptId: "int-appr-657-1",
        toolName: "execute",
        args: { command: "pnpm --filter @tracking-harness/ui test", cwd: "/workspace" },
        description: "执行 UI 测试"
      },
      submitApproval
    });

    const { rerender } = render(<PendingInterruptCard platformBridge={bridge} />);

    // 1. 优先展示可读动作与关键目标摘要，原始 JSON 默认折叠
    expect(screen.getByTestId("approval-action-label").textContent).toBe("执行终端命令");
    const summary = screen.getByTestId("approval-readable-summary");
    expect(summary.textContent).toContain("pnpm --filter @tracking-harness/ui test");
    expect(summary.textContent).toContain("/workspace");
    expect(screen.queryByTestId("approval-raw-args")).toBeNull();

    // 展开原始参数与一键复制
    fireEvent.click(screen.getByTestId("approval-raw-args-toggle"));
    expect(screen.getByTestId("approval-raw-args").textContent).toContain('"command"');
    fireEvent.click(screen.getByTestId("approval-copy-args-btn"));
    await waitFor(() => {
      expect(writeText).toHaveBeenCalledWith(
        expect.stringContaining("pnpm --filter @tracking-harness/ui test")
      );
    });

    // 2. 填写拒绝理由后禁用批准按钮并展示防丢失提示，清空恢复批准，按 Enter 快捷提交拒绝
    const noteInput = screen.getByTestId("approval-reject-note-input");
    const approveBtn = screen.getByRole("button", { name: "批准执行" }) as HTMLButtonElement;
    expect(approveBtn.disabled).toBe(false);

    fireEvent.change(noteInput, { target: { value: "请先只跑单文件测试" } });
    expect(screen.getByTestId("approval-reject-note-hint")).toBeTruthy();
    expect(approveBtn.disabled).toBe(true);

    fireEvent.click(screen.getByTestId("approval-clear-reject-note-btn"));
    expect(approveBtn.disabled).toBe(false);

    fireEvent.change(noteInput, { target: { value: "改成干跑模式" } });
    fireEvent.keyDown(noteInput, { key: "Enter" });
    await waitFor(() => {
      expect(submitApproval).toHaveBeenCalledWith("reject", { note: "改成干跑模式" });
    });

    // 3. 空参数对象不渲染 `{}` 原始 JSON 块与展开按钮
    act(() => {
      useHarnessStore.setState({
        pendingInterrupt: {
          kind: "approval",
          interruptId: "int-appr-657-empty",
          toolName: "browser_snapshot",
          args: {},
          description: "截取当前页面快照"
        }
      });
    });
    rerender(<PendingInterruptCard platformBridge={bridge} />);
    expect(screen.queryByTestId("approval-raw-args-toggle")).toBeNull();
    expect(screen.queryByTestId("approval-raw-args")).toBeNull();
    expect(screen.getByTestId("chat-approval-card").textContent).not.toContain("{}");
  });

  it("TakeoverCard 透传 isRemoteReadOnly 且 submitTakeover 严格执行远端控制权守卫", async () => {
    const call = vi.fn(async () => ({ resumed: true }));
    const showToast = vi.fn();
    useHarnessStore.setState({
      client: { call } as never,
      clientId: "device-b",
      showToast,
      activeSessionId: "sess-takeover-657",
      activeSessionStatus: "awaiting_takeover",
      activeSessionControl: {
        controllerClientId: "device-a",
        controllerDeviceLabel: "设备 A",
        controlledAt: "2026-12-21T00:00:00.000Z",
        controlEpoch: 1,
        allowRemoteControl: true
      },
      pendingInterrupt: {
        kind: "takeover",
        interruptId: "int-takeover-657",
        reason: "login",
        target: "browser",
        url: "https://example.com/login",
        message: "请完成登录"
      }
    });

    render(<PendingInterruptCard platformBridge={bridge} />);

    // 远端只读态下展示只读提示并禁用「取消接管」
    expect(screen.getByTestId("interrupt-remote-readonly-notice")).toBeTruthy();
    const cancelBtn = screen.getByRole("button", { name: "取消接管" }) as HTMLButtonElement;
    expect(cancelBtn.disabled).toBe(true);

    // 直接调用 store.submitTakeover 同样被控制权守卫拦截
    await act(async () => {
      await useHarnessStore.getState().submitTakeover("aborted");
    });
    expect(call).not.toHaveBeenCalled();
    expect(showToast).toHaveBeenCalledWith(expect.stringContaining("当前会话正由其他设备控制"));

    // 成为控制端后解锁并允许提交
    act(() => {
      useHarnessStore.setState({
        activeSessionControl: {
          controllerClientId: "device-b",
          controllerDeviceLabel: "设备 B",
          controlledAt: "2026-12-21T00:00:01.000Z",
          controlEpoch: 2,
          allowRemoteControl: true
        }
      });
    });
    expect(cancelBtn.disabled).toBe(false);
    fireEvent.click(cancelBtn);
    await waitFor(() => {
      expect(call).toHaveBeenCalledWith("session.resumeTakeover", {
        sessionId: "sess-takeover-657",
        interruptId: "int-takeover-657",
        resolution: "aborted"
      });
    });
  });

  it("MessageActionConfirmDialog 纯对话场景精简、有文件场景替换原生 radio、提交中锁定关闭且失败展示内联错误", async () => {
    const onClose = vi.fn();

    // 1. 纯文本无文件变更场景：精简确认弹窗，不渲染外部副作用警告、空文件盒与置灰单选卡
    const { rerender, unmount } = render(
      <MessageActionConfirmDialog
        modal={{
          kind: "rewind",
          title: "回退对话",
          description: "将回到该消息之前的状态。",
          confirmLabel: "确认回退",
          messageId: "m-1",
          beforeMessageId: "m-1",
          affectedTurnCount: 2,
          affectedFiles: []
        }}
        onClose={onClose}
      />
    );

    const compactDialog = screen.getByTestId("message-action-dialog");
    expect(compactDialog.getAttribute("data-has-affected-files")).toBe("false");
    expect(within(compactDialog).queryByTestId("rewind-nonfile-warning")).toBeNull();
    expect(within(compactDialog).queryByTestId("rewind-mode-chat-only")).toBeNull();
    expect(within(compactDialog).queryByTestId("rewind-mode-restore-files")).toBeNull();
    expect(compactDialog.querySelector('input[type="radio"]')).toBeNull();
    expect(compactDialog.textContent).toContain("涉及 2 个对话回合");

    // 2. 有文件变更场景：自定义语义单选圆点（无原生 input[type="radio"]），支持方向键切换
    let rejectRewind!: (err: Error) => void;
    const rewindSession = vi.fn(
      () =>
        new Promise<boolean>((_resolve, reject) => {
          rejectRewind = reject;
        })
    );
    useHarnessStore.setState({ rewindSession });

    rerender(
      <MessageActionConfirmDialog
        modal={{
          kind: "rewind",
          title: "回退对话并选择文件策略",
          description: "以下文件在目标回合后被修改。",
          confirmLabel: "确认回退",
          messageId: "m-2",
          beforeMessageId: "m-2",
          affectedTurnCount: 1,
          affectedFiles: [
            {
              filePath: "/src/demo.ts",
              additions: 3,
              deletions: 1,
              willDelete: false,
              diffId: "d-1"
            }
          ]
        }}
        onClose={onClose}
      />
    );

    const fileDialog = screen.getByTestId("message-action-dialog");
    expect(fileDialog.querySelector('input[type="radio"]')).toBeNull();
    const chatOnlyRadio = within(fileDialog).getByTestId("rewind-mode-chat-only");
    const restoreRadio = within(fileDialog).getByTestId("rewind-mode-restore-files");
    expect(chatOnlyRadio.getAttribute("role")).toBe("radio");
    expect(chatOnlyRadio.getAttribute("aria-checked")).toBe("true");

    fireEvent.keyDown(chatOnlyRadio, { key: "ArrowDown" });
    expect(restoreRadio.getAttribute("aria-checked")).toBe("true");

    // 3. 提交中禁用遮罩点击、Esc 键、头部关闭按钮与底部取消按钮
    const confirmBtn = within(fileDialog).getByTestId(
      "message-action-confirm-btn"
    ) as HTMLButtonElement;
    fireEvent.click(confirmBtn);

    expect(confirmBtn.disabled).toBe(true);
    const closeHeaderBtn = screen.getByRole("button", { name: "关闭弹窗" }) as HTMLButtonElement;
    expect(closeHeaderBtn.disabled).toBe(true);

    const backdrop = document.querySelector('[data-modal-backdrop="true"]') as HTMLElement;
    fireEvent.mouseDown(backdrop);
    fireEvent.keyDown(window, { key: "Escape" });
    fireEvent.click(closeHeaderBtn);
    expect(onClose).not.toHaveBeenCalled();

    // 4. 失败时（throw Error）在弹窗内展示中文错误提示而不关闭弹窗
    await act(async () => {
      rejectRewind(new Error("快照还原失败：目标文件被占用"));
    });
    await waitFor(() => {
      expect(screen.getByTestId("message-action-error").textContent).toContain(
        "快照还原失败：目标文件被占用"
      );
    });
    expect(onClose).not.toHaveBeenCalled();
    expect(confirmBtn.disabled).toBe(false);
    expect(closeHeaderBtn.disabled).toBe(false);

    // 5. 返回 false 时也能在弹窗内展示清晰的错误提示
    act(() => {
      useHarnessStore.setState({
        showToast: REAL_SHOW_TOAST,
        rewindSession: vi.fn(async () => false)
      });
    });
    fireEvent.click(confirmBtn);
    await waitFor(() => {
      expect(screen.getByTestId("message-action-error").textContent).toContain(
        "回退操作未能完成"
      );
    });
    expect(onClose).not.toHaveBeenCalled();

    unmount();
  });
});
