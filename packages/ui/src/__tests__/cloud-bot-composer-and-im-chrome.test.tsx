// @vitest-environment happy-dom
import React from "react";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within
} from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { AssistantRuntimeProvider } from "@assistant-ui/react";
import { type SessionSummary } from "@tracking-harness/protocol";
import { ContextMenuProvider } from "../components/ContextMenu.js";
import { WorkbenchLayout } from "../components/WorkbenchLayout.js";
import { ComposerDock } from "../components/ComposerDock.js";
import { useHarnessStore } from "../store/useHarnessStore.js";
import { useHarnessRuntime } from "../runtime/useHarnessRuntime.js";
import { defaultBridge, baseSettings, registerCloudBotWorkbenchHooks } from "./helpers/cloud-bot-workbench-helpers.js";

registerCloudBotWorkbenchHooks();

describe("cloud bot IM composer, send gates, slash guard & draft isolation UI", () => {
  it("hides model and reasoning selectors in bot_dm and group sessions while keeping them in direct sessions", () => {
    const dmSession: SessionSummary = {
      id: "sess_bot_dm_1",
      title: "周报助手",
      kind: "bot_dm",
      botId: "bot_1",
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "",
      lastSeq: 1,
      createdAt: "2026-12-02T10:00:00.000Z",
      updatedAt: "2026-12-02T10:05:00.000Z"
    };
    const grpSession: SessionSummary = {
      id: "sess_grp_1",
      title: "研发协同群",
      kind: "group",
      participants: [
        { type: "user", id: "u1", name: "张三" },
        { type: "bot", id: "bot_1", name: "周报助手" }
      ],
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "",
      lastSeq: 1,
      createdAt: "2026-12-02T10:00:00.000Z",
      updatedAt: "2026-12-02T10:06:00.000Z"
    };

    useHarnessStore.setState({
      executionMode: "cloud",
      sessions: [dmSession, grpSession],
      activeSessionId: dmSession.id,
      settings: baseSettings,
      init: vi.fn(async () => {}),
      bootstrapControlCenter: vi.fn(async () => {})
    });

    const { rerender } = render(<WorkbenchLayout platformBridge={defaultBridge} />);
    expect(screen.queryByLabelText("当前模型")).toBeNull();
    expect(screen.queryByTestId("session-reasoning-select")).toBeNull();

    useHarnessStore.setState({ activeSessionId: grpSession.id });
    rerender(<WorkbenchLayout platformBridge={defaultBridge} />);
    expect(screen.queryByLabelText("当前模型")).toBeNull();
    expect(screen.queryByTestId("session-reasoning-select")).toBeNull();
  });

  it("reuses composer stop action during active bot work, allows stopping individual bots in group chat, and shows short error toast on failure (#262)", async () => {
    const callSpy = vi.fn(async (method: string, params?: Record<string, unknown>) => {
      if (method === "session.abort") {
        if (params?.botId === "bot_fail") {
          return { aborted: false, reason: "未能确认停止当前任务，已拦截本次结果送回。" };
        }
        return {
          aborted: true,
          abortedBotIds: params?.botId ? [String(params.botId)] : ["bot_a"]
        };
      }
      return {};
    });

    const showToastSpy = vi.fn();
    const origShowToast = useHarnessStore.getState().showToast;
    const origBootstrapControlCenter = useHarnessStore.getState().bootstrapControlCenter;

    const grpSession: SessionSummary = {
      id: "sess_grp_stop",
      title: "双 Bot 协同群",
      kind: "group",
      participants: [
        { type: "user", id: "usr_1", name: "张三" },
        { type: "bot", id: "bot_a", name: "发布助手" },
        { type: "bot", id: "bot_b", name: "周报助手" }
      ],
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "",
      lastSeq: 1,
      createdAt: "2026-12-03T01:00:00.000Z",
      updatedAt: "2026-12-03T01:00:00.000Z"
    };

    useHarnessStore.setState({
      executionMode: "cloud",
      authStatus: "authenticated",
      bootstrapControlCenter: vi.fn(async () => {}),
      settings: baseSettings,
      sessions: [grpSession],
      activeSessionId: grpSession.id,
      activeSessionStatus: "idle",
      botRouterStates: [
        {
          botId: "bot_a",
          botName: "发布助手",
          state: "thinking",
          updatedAt: "2026-12-03T01:01:00.000Z"
        },
        {
          botId: "bot_b",
          botName: "周报助手",
          state: "thinking",
          updatedAt: "2026-12-03T01:01:00.000Z"
        }
      ],
      showToast: showToastSpy,
      client: {
        call: callSpy,
        subscribe: () => () => {},
        getBaseUrl: () => "http://127.0.0.1:17721"
      } as unknown as ReturnType<typeof useHarnessStore.getState>["client"]
    });

    try {
      render(<WorkbenchLayout platformBridge={defaultBridge} />);

      // 空输入且有忙碌 Bot 时，主发送按钮位切换为停止按钮
      const composerStop = await screen.findByTestId("composer-stop-btn");
      expect(composerStop).toBeTruthy();

      // 一旦输入口头叫停文字（如「先停一下」），立即切换回可点击的发送按钮，不锁输入
      const input = screen.getByTestId("composer-input") as HTMLTextAreaElement;
      fireEvent.change(input, { target: { value: "先停一下" } });
      expect(screen.queryByTestId("composer-stop-btn")).toBeNull();
      expect(screen.getByRole("button", { name: "发送消息" })).toBeTruthy();

      // 清空输入恢复停止按钮
      fireEvent.change(input, { target: { value: "" } });
      expect(screen.getByTestId("composer-stop-btn")).toBeTruthy();

      expect(screen.getByTestId("bot-activity-status-bar").textContent).toContain(
        "发布助手、周报助手 思考中…"
      );
      expect(screen.queryByTestId("bot-activity-stop-bot_a")).toBeNull();
      expect(screen.queryByTestId("bot-activity-stop-bot_b")).toBeNull();

      // 多 Bot 同时活跃时点击输入栏停止按钮 -> 调用 session.abort 全停
      fireEvent.click(screen.getByTestId("composer-stop-btn"));
      await waitFor(() => {
        expect(callSpy).toHaveBeenCalledWith("session.abort", {
          sessionId: grpSession.id
        });
      });

      // 只剩 1 个忙碌 Bot 时再点底部停止按钮，自动带上 bot_b
      act(() => {
        useHarnessStore.setState({
          botRouterStates: [
            {
              botId: "bot_b",
              botName: "周报助手",
              state: "thinking",
              updatedAt: "2026-12-03T01:01:00.000Z"
            }
          ]
        });
      });
      fireEvent.click(screen.getByTestId("composer-stop-btn"));
      await waitFor(() => {
        expect(callSpy).toHaveBeenCalledWith("session.abort", {
          sessionId: grpSession.id,
          botId: "bot_b"
        });
      });

      // 验证失败时只提示一句简短中文原因
      await act(async () => {
        await useHarnessStore.getState().abortRun({ botId: "bot_fail", invocationId: "inv_fail" });
      });
      expect(showToastSpy).toHaveBeenCalledWith("未能确认停止当前任务，已拦截本次结果送回。");
    } finally {
      useHarnessStore.setState({
        showToast: origShowToast,
        bootstrapControlCenter: origBootstrapControlCenter
      });
    }
  });

  it("hides inline todo card, compaction banner, inline diff pills, and terminal context menu in bot_dm and group while keeping them in direct sessions (#264)", () => {
    const directSession: SessionSummary = {
      id: "sess_direct_proc",
      title: "普通工作台会话",
      kind: "direct",
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "",
      lastSeq: 2,
      createdAt: "2026-12-03T02:10:00.000Z",
      updatedAt: "2026-12-03T02:10:00.000Z"
    };
    const dmSession: SessionSummary = {
      id: "sess_dm_proc",
      title: "周报助手",
      kind: "bot_dm",
      botId: "bot_1",
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "",
      lastSeq: 2,
      createdAt: "2026-12-03T02:11:00.000Z",
      updatedAt: "2026-12-03T02:11:00.000Z"
    };
    const grpSession: SessionSummary = {
      id: "sess_grp_proc",
      title: "研发协同群",
      kind: "group",
      participants: [
        { type: "user", id: "u1", name: "张三" },
        { type: "bot", id: "bot_1", name: "周报助手" }
      ],
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "",
      lastSeq: 2,
      createdAt: "2026-12-03T02:12:00.000Z",
      updatedAt: "2026-12-03T02:12:00.000Z"
    };

    const sampleMessages = [
      {
        id: "u_1",
        role: "user" as const,
        text: "帮我整理周报",
        toolCalls: [],
        diffs: [],
        artifacts: [],
        createdAt: "2026-12-03T02:10:01.000Z",
        isStreaming: false
      },
      {
        id: "a_1",
        role: "assistant" as const,
        text: "本周核心进展已整理完毕。",
        toolCalls: [],
        diffs: [
          {
            diffId: "diff_1",
            filePath: "weekly.md",
            additions: 12,
            deletions: 2,
            patch: "@@ -1,2 +1,12 @@",
            timestamp: "2026-12-03T02:10:05.000Z"
          }
        ],
        artifacts: [],
        segments: [
          {
            id: "seg_todo_sample",
            kind: "todo" as const,
            items: [
              {
                id: "todo_1",
                content: "收集本周提交记录",
                status: "in_progress" as const
              }
            ],
            updatedAt: "2026-12-03T02:10:04.000Z"
          },
          {
            id: "seg_txt_sample",
            kind: "text" as const,
            text: "本周核心进展已整理完毕。"
          }
        ],
        createdAt: "2026-12-03T02:10:05.000Z",
        isStreaming: false
      }
    ];
    const sampleTodos = [
      {
        id: "todo_1",
        content: "收集本周提交记录",
        status: "in_progress" as const
      }
    ];
    const sampleCompactions = [
      {
        id: "cmp_1",
        trigger: "auto" as const,
        beforeTokens: 24_000,
        afterTokens: 4_200,
        summarizedCount: 6,
        timestamp: "2026-12-03T02:10:08.000Z"
      }
    ];

    const origBootstrap = useHarnessStore.getState().bootstrapControlCenter;
    useHarnessStore.setState({
      executionMode: "cloud",
      authStatus: "authenticated",
      bootstrapControlCenter: vi.fn(async () => {}),
      settings: baseSettings,
      sessions: [directSession, dmSession, grpSession],
      activeSessionId: dmSession.id,
      messages: sampleMessages,
      todos: sampleTodos,
      compactions: sampleCompactions
    });

    try {
      const { container, rerender } = render(
        <WorkbenchLayout platformBridge={defaultBridge} />
      );

      // bot_dm 会话不渲染待办清单、上下文压缩条与 Diff 胶囊
      expect(screen.queryByRole("region", { name: "待办清单" })).toBeNull();
      expect(screen.queryByTestId("chat-compaction-banner")).toBeNull();
      expect(screen.queryByText(/上下文已自动压缩/)).toBeNull();
      expect(container.querySelector('[data-pill-kind="diff"]')).toBeNull();

      // bot_dm 空白区右键菜单正常打开，不再包含「切换视图密度」与「切换内置终端」(#264/#319)
      const dmViewport = container.querySelector('[data-testid="main-conversation-column"] .slim-scroll');
      expect(dmViewport).toBeTruthy();
      fireEvent.contextMenu(dmViewport!);
      expect(screen.queryByText("切换视图密度")).toBeNull();
      expect(screen.queryByText("切换内置终端")).toBeNull();
      fireEvent.keyDown(window, { key: "Escape" });

      // group 会话同样隐藏待办清单、上下文压缩条与 Diff 胶囊
      act(() => {
        useHarnessStore.setState({ activeSessionId: grpSession.id });
      });
      rerender(<WorkbenchLayout platformBridge={defaultBridge} />);
      expect(screen.queryByRole("region", { name: "待办清单" })).toBeNull();
      expect(screen.queryByTestId("chat-compaction-banner")).toBeNull();
      expect(container.querySelector('[data-pill-kind="diff"]')).toBeNull();

      // 切回普通 direct 会话后，内联待办清单、上下文压缩提示与 Diff 胶囊均正常显示
      act(() => {
        useHarnessStore.setState({ activeSessionId: directSession.id });
      });
      rerender(<WorkbenchLayout platformBridge={defaultBridge} />);
      expect(screen.getAllByRole("region", { name: "待办清单" }).length).toBeGreaterThan(0);
      const banner = screen.getByTestId("chat-compaction-banner");
      expect(banner.textContent).toContain("上下文已自动压缩");
      expect(banner.textContent).toContain("Token");
      expect(container.querySelector('[data-pill-kind="diff"]')).toBeTruthy();

      const directViewport = container.querySelector('[data-testid="main-conversation-column"] .slim-scroll');
      expect(directViewport).toBeTruthy();
      fireEvent.contextMenu(directViewport!);
      expect(screen.getByText("切换视图密度")).toBeTruthy();
      expect(screen.getByText("切换内置终端")).toBeTruthy();
    } finally {
      useHarnessStore.setState({ bootstrapControlCenter: origBootstrap });
    }
  });

  it("renders quiet IM composer chrome (attach button, no status bar or plus menu, clean placeholder) in bot_dm and group while keeping workbench controls in direct sessions (#263)", async () => {
    const pickFilesSpy = vi.fn(async () => []);
    const customBridge = {
      ...defaultBridge,
      pickFiles: pickFilesSpy
    };
    const origBootstrapControlCenter = useHarnessStore.getState().bootstrapControlCenter;
    const dmSession: SessionSummary = {
      id: "sess_bot_dm_im_263",
      title: "周报助手",
      kind: "bot_dm",
      botId: "bot_1",
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "",
      lastSeq: 1,
      createdAt: "2026-12-03T08:00:00.000Z",
      updatedAt: "2026-12-03T08:05:00.000Z"
    };
    const grpSession: SessionSummary = {
      id: "sess_grp_im_263",
      title: "研发协同群",
      kind: "group",
      participants: [
        { type: "user", id: "u1", name: "张三" },
        { type: "bot", id: "bot_1", name: "周报助手" }
      ],
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "",
      lastSeq: 1,
      createdAt: "2026-12-03T08:00:00.000Z",
      updatedAt: "2026-12-03T08:06:00.000Z"
    };
    const directSession: SessionSummary = {
      id: "sess_direct_im_263",
      title: "普通工作台对话",
      kind: "direct",
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "",
      lastSeq: 1,
      createdAt: "2026-12-03T08:00:00.000Z",
      updatedAt: "2026-12-03T08:07:00.000Z"
    };

    useHarnessStore.setState({
      executionMode: "cloud",
      authStatus: "authenticated",
      currentUser: {
        id: "u1",
        email: "zhangsan@bot.test",
        displayName: "张三",
        platformRole: "user",
        status: "active",
        createdAt: "2026-12-01T00:00:00.000Z"
      },
      sessions: [dmSession, grpSession, directSession],
      activeSessionId: dmSession.id,
      settings: baseSettings,
      workspaceTree: [{ name: "README.md", path: "README.md", kind: "file" }],
      init: vi.fn(async () => {}),
      bootstrapControlCenter: vi.fn(async () => {})
    });

    try {
      const { rerender } = render(
        <ContextMenuProvider>
          <WorkbenchLayout platformBridge={customBridge} />
        </ContextMenuProvider>
      );

      // 1) bot_dm：无模型、推理、权限、上下文环与 + 扩展菜单，仅保留安静附件按钮与 IM 占位符
      expect(screen.queryByLabelText("当前模型")).toBeNull();
      expect(screen.queryByTestId("session-reasoning-select")).toBeNull();
      expect(screen.queryByLabelText("执行权限模式")).toBeNull();
      expect(screen.queryByTestId("context-ring-gauge")).toBeNull();
      expect(screen.queryByRole("button", { name: "添加上下文" })).toBeNull();
      const dmAttachBtn = screen.getByTestId("composer-attach-btn");
      expect(dmAttachBtn.getAttribute("aria-label")).toBe("添加文件或图片");
      const dmInput = screen.getByTestId("composer-input") as HTMLTextAreaElement;
      expect(dmInput.placeholder).toBe("输入消息...");

      fireEvent.click(dmAttachBtn);
      await waitFor(() => {
        expect(pickFilesSpy).toHaveBeenCalledTimes(1);
      });
      expect(screen.queryByTestId("composer-plus-menu")).toBeNull();

      // bot_dm 中输入 @ 不回落到工作区文件路径补全
      fireEvent.change(dmInput, { target: { value: "@" } });
      expect(screen.queryByTestId("file-mention-menu")).toBeNull();
      fireEvent.change(dmInput, { target: { value: "" } });

      // 2) group：同样无工作台状态条与 + 扩展菜单，保留安静附件按钮与群内 @ 点名
      act(() => {
        useHarnessStore.setState({ activeSessionId: grpSession.id });
      });
      rerender(
        <ContextMenuProvider>
          <WorkbenchLayout platformBridge={customBridge} />
        </ContextMenuProvider>
      );
      expect(screen.queryByLabelText("当前模型")).toBeNull();
      expect(screen.queryByTestId("session-reasoning-select")).toBeNull();
      expect(screen.queryByLabelText("执行权限模式")).toBeNull();
      expect(screen.queryByTestId("context-ring-gauge")).toBeNull();
      expect(screen.queryByRole("button", { name: "添加上下文" })).toBeNull();
      const grpAttachBtn = screen.getByTestId("composer-attach-btn");
      expect(grpAttachBtn).toBeTruthy();
      const grpInput = screen.getByTestId("composer-input") as HTMLTextAreaElement;
      expect(grpInput.placeholder).toBe("输入消息...");
      fireEvent.change(grpInput, { target: { value: "@" } });
      expect(screen.getByTestId("group-mention-menu")).toBeTruthy();
      fireEvent.change(grpInput, { target: { value: "" } });

      // 3) direct：保持原有工作台状态条、+ 菜单与斜杠占位符不变
      act(() => {
        useHarnessStore.setState({ activeSessionId: directSession.id });
      });
      rerender(
        <ContextMenuProvider>
          <WorkbenchLayout platformBridge={customBridge} />
        </ContextMenuProvider>
      );
      expect(screen.getByLabelText("当前模型")).toBeTruthy();
      expect(screen.getByTestId("session-reasoning-select")).toBeTruthy();
      expect(screen.getByLabelText("执行权限模式")).toBeTruthy();
      expect(screen.getByTestId("context-ring-gauge")).toBeTruthy();
      expect(screen.getByRole("button", { name: "添加上下文" })).toBeTruthy();
      expect(screen.queryByTestId("composer-attach-btn")).toBeNull();
      expect((screen.getByTestId("composer-input") as HTMLTextAreaElement).placeholder).toBe(
        "输入消息..."
      );
    } finally {
      useHarnessStore.setState({
        workspaceTree: [],
        bootstrapControlCenter: origBootstrapControlCenter
      });
    }
  }, 15_000);

  it.each(["bot_dm", "group", "direct"] as const)("applies workbench send gates only to direct sessions (%s, #366)", async (kind) => {
    const previous = useHarnessStore.getState();
    const now = new Date().toISOString();
    const session: SessionSummary = {
      id: "sess_model_gate_366", kind, title: "周报对话", status: "idle", permissionMode: "auto",
      workspaceRoot: "", lastSeq: 1, createdAt: now, updatedAt: now
    };
    const image = { id: "img_366", name: "周报.png", kind: "image", path: "/周报.png", mimeType: "image/png" } as const;
    const call = vi.fn(async (method: string) => method === "session.list" ? [session] : { runId: "run_366" });
    const noModels = { ...baseSettings, models: [] };
    const textOnlyModel = { ...baseSettings, models: baseSettings.models.map((m) => ({ ...m, supportsVision: false })) };
    const isIm = kind !== "direct";
    try {
      useHarnessStore.setState({
        executionMode: "cloud", activeSessionId: session.id, activeSessionStatus: "idle", sessions: [session],
        settings: noModels, pendingAttachments: [], cloudSyncStatus: "synced", sessionSyncById: {},
        init: vi.fn(async () => {}), bootstrapControlCenter: vi.fn(async () => {}),
        client: { call, subscribe: () => () => {}, getBaseUrl: () => "http://127.0.0.1:17721" } as unknown as typeof previous.client
      });
      render(<ContextMenuProvider><WorkbenchLayout platformBridge={defaultBridge} /></ContextMenuProvider>);
      const input = screen.getByTestId("composer-input");
      fireEvent.change(input, { target: { value: "请看周报" } });
      await act(async () => fireEvent.click(screen.getByRole("button", { name: "发送消息" })));
      const textRequest = ["session.send", { sessionId: session.id, content: "请看周报", attachments: [] }] as const;
      const dock = screen.getByTestId("composer-dock");
      if (isIm) {
        expect(call).toHaveBeenCalledWith(...textRequest);
        expect(within(dock).queryByText("暂未配置可用模型")).toBeNull();
        expect(useHarnessStore.getState().settingsModalOpen).toBe(false);
      } else {
        expect(call).not.toHaveBeenCalledWith(...textRequest);
        expect(within(dock).getByText("暂未配置可用模型")).toBeTruthy();
      }

      act(() => useHarnessStore.setState({ settings: textOnlyModel, pendingAttachments: [image] }));
      fireEvent.change(input, { target: { value: "请看图片" } });
      const send = screen.getByRole<HTMLButtonElement>("button", { name: "发送消息" });
      expect(send.disabled).toBe(!isIm);
      expect(Boolean(screen.queryByTestId("vision-unsupported-warning"))).toBe(!isIm);
      if (isIm) {
        await act(async () => fireEvent.click(send));
        expect(call).toHaveBeenCalledWith("session.send", { sessionId: session.id, content: "请看图片", attachments: [image] });
      }
    } finally {
      cleanup();
      useHarnessStore.setState(previous);
    }
  });

  it("disables slash command palette, slash context menu entry, and slash execution (including skills) in bot_dm and group while keeping them active in direct sessions (#263)", async () => {
    const sentPayloads: Array<Record<string, unknown>> = [];
    const callSpy = vi.fn(async (method: string, params?: Record<string, unknown>) => {
      if (method === "session.send") {
        sentPayloads.push(params ?? {});
        return { runId: "run_im_263" };
      }
      return {};
    });
    const origBootstrapControlCenter = useHarnessStore.getState().bootstrapControlCenter;

    const dmSession: SessionSummary = {
      id: "sess_bot_dm_slash_263",
      title: "周报助手",
      kind: "bot_dm",
      botId: "bot_1",
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "",
      lastSeq: 1,
      createdAt: "2026-12-03T08:00:00.000Z",
      updatedAt: "2026-12-03T08:05:00.000Z"
    };
    const grpSession: SessionSummary = {
      id: "sess_grp_slash_263",
      title: "研发协同群",
      kind: "group",
      participants: [
        { type: "user", id: "u1", name: "张三" },
        { type: "bot", id: "bot_1", name: "周报助手" }
      ],
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "",
      lastSeq: 1,
      createdAt: "2026-12-03T08:00:00.000Z",
      updatedAt: "2026-12-03T08:06:00.000Z"
    };
    const directSession: SessionSummary = {
      id: "sess_direct_slash_263",
      title: "普通工作台对话",
      kind: "direct",
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "",
      lastSeq: 1,
      createdAt: "2026-12-03T08:00:00.000Z",
      updatedAt: "2026-12-03T08:07:00.000Z"
    };

    useHarnessStore.setState({
      executionMode: "cloud",
      authStatus: "authenticated",
      currentUser: {
        id: "u1",
        email: "zhangsan@bot.test",
        displayName: "张三",
        platformRole: "user",
        status: "active",
        createdAt: "2026-12-01T00:00:00.000Z"
      },
      sessions: [dmSession, grpSession, directSession],
      activeSessionId: dmSession.id,
      settings: baseSettings,
      skills: [
        {
          id: "weekly-report",
          name: "周报技能",
          description: "汇总周报",
          path: "/skills/weekly-report/SKILL.md",
          scope: "global",
          enabled: true,
          tokensEstimate: 120
        }
      ],
      init: vi.fn(async () => {}),
      bootstrapControlCenter: vi.fn(async () => {}),
      client: {
        call: callSpy,
        subscribe: () => () => {},
        getBaseUrl: () => "http://127.0.0.1:17721"
      } as unknown as ReturnType<typeof useHarnessStore.getState>["client"]
    });

    try {
      const { rerender } = render(
        <ContextMenuProvider>
          <WorkbenchLayout platformBridge={defaultBridge} />
        </ContextMenuProvider>
      );

      for (const targetSess of [dmSession, grpSession]) {
        act(() => {
          useHarnessStore.setState({ activeSessionId: targetSess.id });
        });
        rerender(
          <ContextMenuProvider>
            <WorkbenchLayout platformBridge={defaultBridge} />
          </ContextMenuProvider>
        );

        const input = screen.getByTestId("composer-input") as HTMLTextAreaElement;
        for (const probe of ["/", "/new", "/mode", "/weekly-report"]) {
          fireEvent.change(input, { target: { value: probe } });
          expect(screen.queryByTestId("composer-slash-palette")).toBeNull();
        }

        // 右键菜单不含「打开斜杠指令菜单」
        fireEvent.contextMenu(input);
        const menuPortal = document.querySelector('[data-context-menu-portal="true"]');
        expect(menuPortal).toBeTruthy();
        expect(within(menuPortal as HTMLElement).getByText("清空输入框")).toBeTruthy();
        expect(within(menuPortal as HTMLElement).queryByText("打开斜杠指令菜单")).toBeNull();
        fireEvent.keyDown(window, { key: "Escape" });

        // 直接发送斜杠文本与技能前缀，均作为普通聊天发送，不触发本地斜杠命令且不附带 skillId
        for (const slashText of [
          "/new",
          "/mode plan",
          "/routines",
          "/side 追问",
          "/compact",
          "/weekly-report 汇总"
        ]) {
          const prevSendCount = sentPayloads.length;
          fireEvent.change(input, { target: { value: slashText } });
          fireEvent.click(screen.getByRole("button", { name: "发送消息" }));
          await waitFor(() => {
            expect(sentPayloads.length).toBe(prevSendCount + 1);
          });
          const lastPayload = sentPayloads[sentPayloads.length - 1];
          expect(lastPayload).toMatchObject({
            sessionId: targetSess.id,
            content: slashText
          });
          expect(lastPayload?.skillId).toBeUndefined();
          expect(useHarnessStore.getState().activeSessionId).toBe(targetSess.id);
          expect(useHarnessStore.getState().routinesModalOpen).toBe(false);
          expect(useHarnessStore.getState().sideChatOpen).toBe(false);
        }
      }

      expect(callSpy.mock.calls.some(([m]) => m === "session.create")).toBe(false);
      expect(callSpy.mock.calls.some(([m]) => m === "session.updateMode")).toBe(false);
      expect(callSpy.mock.calls.some(([m]) => m === "session.compact")).toBe(false);

      // 切回 direct 普通工作台会话后，斜杠命令面板与右键菜单入口保持可用
      act(() => {
        useHarnessStore.setState({ activeSessionId: directSession.id });
      });
      rerender(
        <ContextMenuProvider>
          <WorkbenchLayout platformBridge={defaultBridge} />
        </ContextMenuProvider>
      );
      const directInput = screen.getByTestId("composer-input") as HTMLTextAreaElement;
      fireEvent.change(directInput, { target: { value: "/" } });
      expect(screen.getByTestId("composer-slash-palette")).toBeTruthy();

      fireEvent.contextMenu(directInput);
      const directMenuPortal = document.querySelector('[data-context-menu-portal="true"]');
      expect(directMenuPortal).toBeTruthy();
      expect(within(directMenuPortal as HTMLElement).getByText("打开斜杠指令菜单")).toBeTruthy();
    } finally {
      useHarnessStore.setState({
        skills: [],
        routinesModalOpen: false,
        sideChatOpen: false,
        bootstrapControlCenter: origBootstrapControlCenter
      });
    }
  }, 15_000);

  it("removes edit/fork/rewind/regenerate from user & assistant messages in bot_dm and group while keeping copy/quote and preserving direct session actions (#269)", async () => {
    const callSpy = vi.fn(async () => ({ ok: true }));
    const origBootstrap = useHarnessStore.getState().bootstrapControlCenter;
    const origEnvironment = useHarnessStore.getState().environment;

    const grpSession: SessionSummary = {
      id: "sess_grp_im_269",
      title: "项目协同群",
      kind: "group",
      participants: [
        { type: "user", id: "u_self", name: "张三" },
        { type: "user", id: "u_other", name: "李四" },
        { type: "bot", id: "bot_1", name: "周报助手" }
      ],
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "",
      lastSeq: 3,
      createdAt: "2026-12-03T08:00:00.000Z",
      updatedAt: "2026-12-03T08:05:00.000Z"
    };
    const dmSession: SessionSummary = {
      id: "sess_dm_im_269",
      title: "周报助手",
      kind: "bot_dm",
      botId: "bot_1",
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "",
      lastSeq: 2,
      createdAt: "2026-12-03T08:00:00.000Z",
      updatedAt: "2026-12-03T08:06:00.000Z"
    };
    const directSession: SessionSummary = {
      id: "sess_direct_269",
      title: "个人工作台会话",
      kind: "direct",
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "",
      lastSeq: 2,
      createdAt: "2026-12-03T08:00:00.000Z",
      updatedAt: "2026-12-03T08:07:00.000Z"
    };

    const groupMessages = [
      {
        id: "u_other_1",
        role: "user" as const,
        text: "李四的群内发言",
        sender: { kind: "user" as const, id: "u_other", name: "李四" },
        toolCalls: [],
        diffs: [],
        artifacts: [],
        createdAt: "2026-12-03T08:01:00.000Z",
        isStreaming: false
      },
      {
        id: "u_self_1",
        role: "user" as const,
        text: "张三的群内发言",
        sender: { kind: "user" as const, id: "u_self", name: "张三" },
        toolCalls: [],
        diffs: [],
        artifacts: [],
        createdAt: "2026-12-03T08:02:00.000Z",
        isStreaming: false
      },
      {
        id: "a_bot_1",
        role: "assistant" as const,
        text: "周报助手的群内回复",
        sender: { kind: "bot" as const, id: "bot_1", name: "周报助手" },
        turnUserMessageId: "u_self_1",
        checkpointId: "cp_grp_1",
        toolCalls: [],
        diffs: [],
        artifacts: [],
        createdAt: "2026-12-03T08:03:00.000Z",
        isStreaming: false
      }
    ];

    const dmMessages = [
      {
        id: "u_dm_1",
        role: "user" as const,
        text: "帮我整理本周进展",
        toolCalls: [],
        diffs: [],
        artifacts: [],
        createdAt: "2026-12-03T08:04:00.000Z",
        isStreaming: false
      },
      {
        id: "a_dm_1",
        role: "assistant" as const,
        text: "本周核心进展如下",
        turnUserMessageId: "u_dm_1",
        checkpointId: "cp_dm_1",
        toolCalls: [],
        diffs: [],
        artifacts: [],
        createdAt: "2026-12-03T08:05:00.000Z",
        isStreaming: false
      }
    ];

    const directMessages = [
      {
        id: "u_dir_1",
        role: "user" as const,
        text: "修复登录逻辑",
        toolCalls: [],
        diffs: [],
        artifacts: [],
        createdAt: "2026-12-03T08:06:00.000Z",
        isStreaming: false
      },
      {
        id: "a_dir_1",
        role: "assistant" as const,
        text: "已完成登录逻辑修复",
        turnUserMessageId: "u_dir_1",
        checkpointId: "cp_dir_1",
        toolCalls: [],
        diffs: [],
        artifacts: [],
        createdAt: "2026-12-03T08:07:00.000Z",
        isStreaming: false
      }
    ];

    useHarnessStore.setState({
      executionMode: "cloud",
      authStatus: "authenticated",
      currentUser: {
        id: "u_self",
        email: "zhangsan@bot.test",
        displayName: "张三",
        platformRole: "user",
        status: "active",
        createdAt: "2026-12-01T00:00:00.000Z"
      },
      sessions: [grpSession, dmSession, directSession],
      activeSessionId: grpSession.id,
      messages: groupMessages,
      checkpoints: [{ checkpointId: "cp_grp_1", seq: 1, userMessageId: "u_self_1", assistantMessageId: "a_bot_1", timestamp: "2026-12-03T08:03:00.000Z" }],
      settings: baseSettings,
      init: vi.fn(async () => {}),
      bootstrapControlCenter: vi.fn(async () => {}),
      client: {
        call: callSpy,
        subscribe: () => () => {},
        getBaseUrl: () => "http://127.0.0.1:17721"
      } as unknown as ReturnType<typeof useHarnessStore.getState>["client"]
    });

    try {
      const { rerender } = render(
        <ContextMenuProvider>
          <WorkbenchLayout platformBridge={defaultBridge} />
        </ContextMenuProvider>
      );

      // 1) 群聊中：他人消息、本人消息与 Bot 回复均只保留复制/引用，不提供编辑重发、分叉、回退、重新生成
      for (const userMsgId of ["u_other_1", "u_self_1"]) {
        const row = document.querySelector(`[data-user-message-id="${userMsgId}"]`) as HTMLElement;
        expect(row).toBeTruthy();
        const bar = within(row).getByTestId("user-message-actions");
        expect(within(bar).getByTestId("msg-action-copy")).toBeTruthy();
        expect(within(bar).queryByTestId("msg-action-edit")).toBeNull();
        expect(within(bar).queryByTestId("msg-action-fork")).toBeNull();
        expect(within(bar).queryByTestId("msg-action-rewind")).toBeNull();
        if (userMsgId === "u_other_1") {
          expect(bar.className).toContain("justify-start");
        } else {
          expect(bar.className).toContain("justify-end");
        }

        fireEvent.contextMenu(row);
        const menuPortal = document.querySelector('[data-context-menu-portal="true"]') as HTMLElement;
        expect(menuPortal).toBeTruthy();
        expect(within(menuPortal).getByText("复制消息")).toBeTruthy();
        expect(within(menuPortal).getByText("引用")).toBeTruthy();
        expect(within(menuPortal).queryByText("重新填入输入框")).toBeNull();
        expect(within(menuPortal).queryByText("编辑并重发")).toBeNull();
        expect(within(menuPortal).queryByText("从此消息分叉新会话")).toBeNull();
        expect(within(menuPortal).queryByText("回退到此消息之前")).toBeNull();
        fireEvent.keyDown(window, { key: "Escape" });
      }

      const grpAstRow = document.querySelector('[data-message-id="a_bot_1"]') as HTMLElement;
      expect(grpAstRow).toBeTruthy();
      const grpAstBar = within(grpAstRow).getByTestId("assistant-message-actions");
      expect(within(grpAstBar).getByTestId("msg-action-copy")).toBeTruthy();
      expect(within(grpAstBar).queryByTestId("msg-action-fork")).toBeNull();
      expect(within(grpAstBar).queryByTestId("msg-action-rewind")).toBeNull();

      fireEvent.contextMenu(grpAstRow);
      const grpAstMenu = document.querySelector('[data-context-menu-portal="true"]') as HTMLElement;
      expect(within(grpAstMenu).getByText("复制回复内容")).toBeTruthy();
      expect(within(grpAstMenu).getByText("引用")).toBeTruthy();
      expect(within(grpAstMenu).queryByText("重新生成回复")).toBeNull();
      expect(within(grpAstMenu).queryByText("从此处分叉新会话")).toBeNull();
      expect(within(grpAstMenu).queryByText("回退到此检查点")).toBeNull();
      expect(within(grpAstMenu).queryByText("撤销本回合")).toBeNull();
      fireEvent.keyDown(window, { key: "Escape" });

      // Store 守卫拦截直接调用
      expect(await useHarnessStore.getState().editAndResendMessage({ messageId: "u_other_1", content: "篡改" })).toBe(false);
      expect(await useHarnessStore.getState().regenerateMessage({ messageId: "a_bot_1", userMessageId: "u_self_1" })).toBe(false);
      expect(await useHarnessStore.getState().forkSession({ messageId: "a_bot_1" })).toBeNull();
      expect(await useHarnessStore.getState().rewindSession({ beforeMessageId: "u_self_1" })).toBe(false);
      expect(callSpy).not.toHaveBeenCalled();

      // 2) Bot 私聊中：本人消息与 Bot 回复同样不提供编辑重发、分叉、回退、重新生成
      act(() => {
        useHarnessStore.setState({
          activeSessionId: dmSession.id,
          messages: dmMessages,
          checkpoints: [{ checkpointId: "cp_dm_1", seq: 2, userMessageId: "u_dm_1", assistantMessageId: "a_dm_1", timestamp: "2026-12-03T08:05:00.000Z" }]
        });
      });
      rerender(
        <ContextMenuProvider>
          <WorkbenchLayout platformBridge={defaultBridge} />
        </ContextMenuProvider>
      );

      const dmUserRow = document.querySelector('[data-user-message-id="u_dm_1"]') as HTMLElement;
      expect(within(dmUserRow).getByTestId("msg-action-copy")).toBeTruthy();
      expect(within(dmUserRow).queryByTestId("msg-action-edit")).toBeNull();
      expect(within(dmUserRow).queryByTestId("msg-action-fork")).toBeNull();
      expect(within(dmUserRow).queryByTestId("msg-action-rewind")).toBeNull();

      const dmAstRow = document.querySelector('[data-message-id="a_dm_1"]') as HTMLElement;
      expect(within(dmAstRow).getByTestId("msg-action-copy")).toBeTruthy();
      expect(within(dmAstRow).queryByTestId("msg-action-fork")).toBeNull();
      fireEvent.contextMenu(dmAstRow);
      const dmAstMenu = document.querySelector('[data-context-menu-portal="true"]') as HTMLElement;
      expect(within(dmAstMenu).queryByText("重新生成回复")).toBeNull();
      expect(within(dmAstMenu).queryByText("从此处分叉新会话")).toBeNull();
      expect(within(dmAstMenu).queryByText("撤销本回合")).toBeNull();
      fireEvent.keyDown(window, { key: "Escape" });

      // 3) 切回普通 direct 会话（本机工作台模式）：完整恢复编辑重发、分叉、回退、重新生成
      act(() => {
        useHarnessStore.setState({
          executionMode: "local-daemon",
          environment: {
            mode: "local",
            hostLabel: "本机",
            platform: "win32",
            workspaceRoots: [],
            activeRoot: "",
            vncAvailable: false,
            isGitRepo: false
          },
          activeSessionId: directSession.id,
          messages: directMessages,
          checkpoints: [{ checkpointId: "cp_dir_1", seq: 3, userMessageId: "u_dir_1", assistantMessageId: "a_dir_1", timestamp: "2026-12-03T08:07:00.000Z" }]
        });
      });
      rerender(
        <ContextMenuProvider>
          <WorkbenchLayout platformBridge={defaultBridge} />
        </ContextMenuProvider>
      );

      const dirUserRow = document.querySelector('[data-user-message-id="u_dir_1"]') as HTMLElement;
      expect(within(dirUserRow).getByTestId("msg-action-edit")).toBeTruthy();
      expect(within(dirUserRow).getByTestId("msg-action-fork")).toBeTruthy();
      expect(within(dirUserRow).getByTestId("msg-action-rewind")).toBeTruthy();

      const dirAstRow = document.querySelector('[data-message-id="a_dir_1"]') as HTMLElement;
      expect(within(dirAstRow).getByTestId("msg-action-fork")).toBeTruthy();
      fireEvent.contextMenu(dirAstRow);
      const dirAstMenu = document.querySelector('[data-context-menu-portal="true"]') as HTMLElement;
      expect(within(dirAstMenu).getByText("重新生成回复")).toBeTruthy();
      expect(within(dirAstMenu).getByText("从此处分叉新会话")).toBeTruthy();
      expect(within(dirAstMenu).getByText("撤销本回合")).toBeTruthy();
    } finally {
      useHarnessStore.setState({
        checkpoints: [],
        environment: origEnvironment,
        bootstrapControlCenter: origBootstrap
      });
    }
  });

  it("drops side-chat follow-up entries from message context and selection menus in bot_dm and group while keeping them in direct sessions (#273)", async () => {
    const nowIso = "2026-12-03T10:00:00.000Z";
    const sendSideChatSpy = vi.fn(async () => {});
    const setModalOpenSpy = vi.fn();
    const origSendSideChat = useHarnessStore.getState().sendSideChat;
    const origSetModalOpen = useHarnessStore.getState().setModalOpen;
    const origBootstrap = useHarnessStore.getState().bootstrapControlCenter;
    const origEnvironment = useHarnessStore.getState().environment;

    const dmSession: SessionSummary = {
      id: "sess_dm_273",
      title: "周报助手",
      kind: "bot_dm",
      botId: "bot_1",
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "",
      lastSeq: 2,
      createdAt: nowIso,
      updatedAt: nowIso
    };
    const grpSession: SessionSummary = {
      id: "sess_grp_273",
      title: "协同群",
      kind: "group",
      participants: [
        { type: "user", id: "u_self", name: "张三" },
        { type: "bot", id: "bot_1", name: "周报助手" }
      ],
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "",
      lastSeq: 2,
      createdAt: nowIso,
      updatedAt: nowIso
    };
    const directSession: SessionSummary = {
      id: "sess_direct_273",
      title: "普通工作台会话",
      kind: "direct",
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "",
      lastSeq: 2,
      createdAt: nowIso,
      updatedAt: nowIso
    };

    const makeMessages = (prefix: string) => [
      {
        id: `u_${prefix}`,
        role: "user" as const,
        text: "请帮我整理进度",
        toolCalls: [],
        diffs: [],
        artifacts: [],
        createdAt: nowIso,
        isStreaming: false
      },
      {
        id: `a_${prefix}`,
        role: "assistant" as const,
        text: "本周关键进度已经整理完毕。",
        toolCalls: [],
        diffs: [],
        artifacts: [],
        createdAt: nowIso,
        isStreaming: false
      }
    ];

    const selectMessageText = (el: HTMLElement, text: string) => {
      Object.defineProperty(window, "getSelection", {
        configurable: true,
        value: () => ({
          toString: () => text,
          removeAllRanges: () => {},
          anchorNode: el
        })
      });
    };

    const clearSelectionMock = () => {
      Object.defineProperty(window, "getSelection", {
        configurable: true,
        value: () => ({
          toString: () => "",
          removeAllRanges: () => {}
        })
      });
    };

    try {
      useHarnessStore.setState({
        executionMode: "cloud",
        authStatus: "authenticated",
        sessions: [dmSession, grpSession, directSession],
        activeSessionId: dmSession.id,
        messages: makeMessages("dm"),
        settings: baseSettings,
        init: vi.fn(async () => {}),
        bootstrapControlCenter: vi.fn(async () => {}),
        sendSideChat: sendSideChatSpy,
        setModalOpen: setModalOpenSpy
      });

      const { rerender } = render(
        <ContextMenuProvider>
          <WorkbenchLayout platformBridge={defaultBridge} />
        </ContextMenuProvider>
      );

      // 1) bot_dm：整条消息右键与划选右键均不出现「在侧边对话中继续追问 / 追问」
      clearSelectionMock();
      const dmAst = document.querySelector('[data-message-id="a_dm"]') as HTMLElement;
      fireEvent.contextMenu(dmAst);
      let menu = document.querySelector('[data-context-menu-portal="true"]') as HTMLElement;
      expect(within(menu).getByText("复制回复内容")).toBeTruthy();
      expect(within(menu).getByText("引用")).toBeTruthy();
      expect(within(menu).queryByText("在侧边对话中继续追问")).toBeNull();
      expect(within(menu).queryByText("在侧边对话中追问")).toBeNull();
      fireEvent.keyDown(window, { key: "Escape" });

      selectMessageText(dmAst, "关键进度");
      fireEvent.contextMenu(dmAst);
      menu = document.querySelector('[data-context-menu-portal="true"]') as HTMLElement;
      expect(within(menu).getByText("复制选中内容")).toBeTruthy();
      expect(within(menu).getByText("引用")).toBeTruthy();
      expect(within(menu).queryByText("在侧边对话中追问")).toBeNull();
      fireEvent.keyDown(window, { key: "Escape" });

      // 2) group：整条消息右键与划选右键均不出现「在侧边对话中继续追问 / 追问」
      act(() => {
        useHarnessStore.setState({
          activeSessionId: grpSession.id,
          messages: makeMessages("grp")
        });
      });
      rerender(
        <ContextMenuProvider>
          <WorkbenchLayout platformBridge={defaultBridge} />
        </ContextMenuProvider>
      );
      clearSelectionMock();
      const grpAst = document.querySelector('[data-message-id="a_grp"]') as HTMLElement;
      fireEvent.contextMenu(grpAst);
      menu = document.querySelector('[data-context-menu-portal="true"]') as HTMLElement;
      expect(within(menu).getByText("复制回复内容")).toBeTruthy();
      expect(within(menu).getByText("引用")).toBeTruthy();
      expect(within(menu).queryByText("在侧边对话中继续追问")).toBeNull();
      fireEvent.keyDown(window, { key: "Escape" });

      selectMessageText(grpAst, "关键进度");
      fireEvent.contextMenu(grpAst);
      menu = document.querySelector('[data-context-menu-portal="true"]') as HTMLElement;
      expect(within(menu).getByText("复制选中内容")).toBeTruthy();
      expect(within(menu).queryByText("在侧边对话中追问")).toBeNull();
      fireEvent.keyDown(window, { key: "Escape" });

      expect(setModalOpenSpy).not.toHaveBeenCalledWith("sideChat", true);
      expect(sendSideChatSpy).not.toHaveBeenCalled();

      // 3) direct 普通会话：保留两个侧边对话入口且点击可送入侧边对话
      act(() => {
        useHarnessStore.setState({
          activeSessionId: directSession.id,
          messages: makeMessages("dir")
        });
      });
      rerender(
        <ContextMenuProvider>
          <WorkbenchLayout platformBridge={defaultBridge} />
        </ContextMenuProvider>
      );
      clearSelectionMock();
      const dirAst = document.querySelector('[data-message-id="a_dir"]') as HTMLElement;
      fireEvent.contextMenu(dirAst);
      menu = document.querySelector('[data-context-menu-portal="true"]') as HTMLElement;
      expect(within(menu).getByText("在侧边对话中继续追问")).toBeTruthy();
      fireEvent.keyDown(window, { key: "Escape" });

      selectMessageText(dirAst, "关键进度");
      fireEvent.contextMenu(dirAst);
      menu = document.querySelector('[data-context-menu-portal="true"]') as HTMLElement;
      const sideFollowUpBtn = within(menu).getByText("在侧边对话中追问");
      fireEvent.click(sideFollowUpBtn);
      expect(setModalOpenSpy).toHaveBeenCalledWith("sideChat", true);
      expect(sendSideChatSpy).toHaveBeenCalledWith("请结合上下文进一步解释：\n\n关键进度");
    } finally {
      clearSelectionMock();
      useHarnessStore.setState({
        sendSideChat: origSendSideChat,
        setModalOpen: origSetModalOpen,
        bootstrapControlCenter: origBootstrap,
        environment: origEnvironment
      });
    }
  });

  it("isolates per-session composer drafts and quote reply targets across sessions (#356)", async () => {
    const origSelectSession = useHarnessStore.getState().selectSession;
    const origSendMessage = useHarnessStore.getState().sendMessage;
    const origClient = useHarnessStore.getState().client;
    const botSession: SessionSummary = {
      id: "sess_356_bot",
      kind: "bot_dm",
      botId: "bot_356",
      title: "研发助手",
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "/workspace",
      lastSeq: 0,
      createdAt: "2026-12-05T08:00:00.000Z",
      updatedAt: "2026-12-05T08:00:00.000Z",
      lastMessagePreview: ""
    };
    const groupSession: SessionSummary = {
      id: "sess_356_group",
      kind: "group",
      title: "联调群",
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "/workspace",
      lastSeq: 0,
      ownerUserId: "usr_me",
      createdAt: "2026-12-05T08:05:00.000Z",
      updatedAt: "2026-12-05T08:05:00.000Z",
      lastMessagePreview: ""
    };
    const directSession: SessionSummary = {
      id: "sess_356_direct",
      kind: "direct",
      title: "工作台会话",
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "/workspace",
      lastSeq: 0,
      createdAt: "2026-12-05T08:10:00.000Z",
      updatedAt: "2026-12-05T08:10:00.000Z",
      lastMessagePreview: ""
    };

    const sendMock = vi.fn(async (content: string) => {
      if (content === "trigger-fail") {
        throw new Error("发送失败");
      }
      // sendMessage 成功逻辑中清理草稿的行为由真实 store 实现或等效逻辑验证；这里测试真实 store 切换到空 mock send
    });

    try {
      useHarnessStore.setState({
        executionMode: "cloud",
        authStatus: "authenticated",
        sessions: [botSession, groupSession, directSession],
        activeSessionId: botSession.id,
        messages: [],
        composerText: "",
        composerReplyTarget: null,
        composerDraftEpoch: 0,
        sessionDrafts: {},
        settings: baseSettings,
        selectSession: async (sessionId: string) => {
          const prev = useHarnessStore.getState();
          const drafts = { ...prev.sessionDrafts };
          if (prev.activeSessionId) {
            drafts[prev.activeSessionId] = {
              inlineComments: [...prev.inlineComments],
              pendingAttachments: [...prev.pendingAttachments],
              composerText: prev.composerText,
              replyTarget: prev.composerReplyTarget
            };
          }
          const nextDraft = drafts[sessionId];
          useHarnessStore.setState({
            sessionDrafts: drafts,
            activeSessionId: sessionId,
            messages: [],
            composerText: nextDraft?.composerText ?? "",
            composerReplyTarget: nextDraft?.replyTarget ?? null,
            composerDraftEpoch: prev.composerDraftEpoch + 1,
            inlineComments: [...(nextDraft?.inlineComments ?? [])],
            pendingAttachments: [...(nextDraft?.pendingAttachments ?? [])]
          });
        }
      });

      const Harness: React.FC = () => {
        const runtime = useHarnessRuntime();
        return (
          <AssistantRuntimeProvider runtime={runtime}>
            <ComposerDock platformBridge={defaultBridge} />
          </AssistantRuntimeProvider>
        );
      };
      render(<Harness />);

      const input = screen.getByTestId("composer-input") as HTMLTextAreaElement;
      expect(input.value).toBe("");

      // 1) 在 Bot 私聊输入草稿并设置引用目标
      fireEvent.change(input, { target: { value: "给 Bot 的未发草稿" } });
      act(() => {
        useHarnessStore.getState().setComposerReplyTarget({
          messageId: "m_bot_1",
          senderName: "研发助手",
          snippet: "请确认方案"
        });
      });
      await waitFor(() => {
        expect(input.value).toBe("给 Bot 的未发草稿");
        expect(screen.getByTestId("composer-reply-bar")).toBeTruthy();
      });

      // 2) 切换到群聊：旧草稿与引用条绝不能串入
      await act(async () => {
        await useHarnessStore.getState().selectSession(groupSession.id);
      });
      await waitFor(() => {
        expect((screen.getByTestId("composer-input") as HTMLTextAreaElement).value).toBe("");
        expect(screen.queryByTestId("composer-reply-bar")).toBeNull();
      });

      // 3) 在群聊输入独立草稿，切到普通工作台对话，再切回两个会话分别恢复各自草稿
      fireEvent.change(screen.getByTestId("composer-input"), {
        target: { value: "发往联调群的草稿" }
      });
      await waitFor(() => {
        expect(useHarnessStore.getState().composerText).toBe("发往联调群的草稿");
      });

      await act(async () => {
        await useHarnessStore.getState().selectSession(directSession.id);
      });
      await waitFor(() => {
        expect((screen.getByTestId("composer-input") as HTMLTextAreaElement).value).toBe("");
      });

      await act(async () => {
        await useHarnessStore.getState().selectSession(botSession.id);
      });
      await waitFor(() => {
        expect((screen.getByTestId("composer-input") as HTMLTextAreaElement).value).toBe(
          "给 Bot 的未发草稿"
        );
        expect(screen.getByTestId("composer-reply-bar").textContent).toContain("请确认方案");
      });

      await act(async () => {
        await useHarnessStore.getState().selectSession(groupSession.id);
      });
      await waitFor(() => {
        expect((screen.getByTestId("composer-input") as HTMLTextAreaElement).value).toBe(
          "发往联调群的草稿"
        );
        expect(screen.queryByTestId("composer-reply-bar")).toBeNull();
      });

      // 4) 使用真实 sendMessage 验证：发送失败保留草稿，发送成功清空当前会话草稿且不影响群聊草稿
      const fakeClient = {
        call: vi.fn(async (method: string, params?: Record<string, unknown>) => {
          if (method === "session.send") {
            await sendMock(String(params?.content ?? ""));
            return { runId: "run_356", messageId: "u_356_ok" };
          }
          return null;
        })
      };
      await act(async () => {
        await useHarnessStore.getState().selectSession(botSession.id);
      });
      useHarnessStore.setState({
        client: fakeClient as never,
        sendMessage: origSendMessage
      });
      let failedOk = true;
      await act(async () => {
        failedOk = await useHarnessStore.getState().sendMessage("trigger-fail");
      });
      expect(failedOk).toBe(false);
      expect(useHarnessStore.getState().composerText).toBe("给 Bot 的未发草稿");
      expect(useHarnessStore.getState().composerReplyTarget?.messageId).toBe("m_bot_1");

      let sentOk = false;
      await act(async () => {
        sentOk = await useHarnessStore.getState().sendMessage("  给 Bot 的未发草稿  ", {
          replyToMessageId: "m_bot_1",
          replyMode: "quote"
        });
      });
      expect(sentOk).toBe(true);
      expect(useHarnessStore.getState().composerText).toBe("");
      expect(useHarnessStore.getState().composerReplyTarget).toBeNull();
      expect(useHarnessStore.getState().sessionDrafts[groupSession.id]?.composerText).toBe(
        "发往联调群的草稿"
      );

      // 5) 真实 selectSession 在 session.get 加载中时用户立即输入，加载完成绝不可覆写清空刚刚输入的草稿
      let resolveDelayedGet!: (val: unknown) => void;
      const delayedGetPromise = new Promise((resolve) => {
        resolveDelayedGet = resolve;
      });
      const asyncSelectClient = {
        call: vi.fn((method: string) => {
          if (method === "session.get") return delayedGetPromise;
          return Promise.resolve(null);
        }),
        subscribe: vi.fn(() => () => {})
      };
      useHarnessStore.setState({
        client: asyncSelectClient as never,
        selectSession: origSelectSession
      });
      const pendingSelect = useHarnessStore.getState().selectSession(directSession.id, false);
      fireEvent.change(screen.getByTestId("composer-input"), {
        target: { value: "切会话加载途中刚打的字" }
      });
      await waitFor(() => {
        expect(useHarnessStore.getState().composerText).toBe("切会话加载途中刚打的字");
      });
      resolveDelayedGet({
        session: directSession,
        events: [],
        todos: [],
        diffs: [],
        artifacts: []
      });
      await act(async () => {
        await pendingSelect;
      });
      expect((screen.getByTestId("composer-input") as HTMLTextAreaElement).value).toBe(
        "切会话加载途中刚打的字"
      );
      expect(useHarnessStore.getState().composerText).toBe("切会话加载途中刚打的字");
    } finally {
      useHarnessStore.setState({
        selectSession: origSelectSession,
        sendMessage: origSendMessage,
        client: origClient,
        executionMode: "local-daemon",
        authStatus: "unauthenticated",
        sessions: [],
        activeSessionId: null,
        composerDraftSessionId: null,
        messages: [],
        composerText: "",
        composerReplyTarget: null,
        composerDraftEpoch: 0,
        sessionDrafts: {}
      });
    }
  });
});
