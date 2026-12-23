// @vitest-environment happy-dom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  BotTicketAttention,
  BotTicketCard,
  BotTicketDetail,
  HarnessEventEnvelope,
  HarnessSettings,
  SessionSummary
} from "@tracking-harness/protocol";
import { createBrowserPlatformBridge } from "../bridge/platform-bridge.js";
import { BotAttentionCards } from "../components/AttentionCard.js";
import { BotTasksPanel } from "../components/BotTasksPanel.js";
import { BuiltInBrowserPane } from "../components/BuiltInBrowserPane.js";
import { ClarificationCard } from "../components/chat-thread/ClarificationCard.js";
import { PendingInterruptCard } from "../components/chat-thread/PendingInterruptCard.js";
import { ContextMenuProvider } from "../components/ContextMenu.js";
import { LeftSidebar } from "../components/LeftSidebar.js";
import { ThreadPanel } from "../components/ThreadPanel.js";
import { WorkbenchLayout } from "../components/WorkbenchLayout.js";
import { resolveSessionControlRole } from "../store/selectors.js";
import { useHarnessStore } from "../store/useHarnessStore.js";
import { getTicketStopActionLabel } from "../utils/superagent-labels.js";

const nowIso = "2026-12-21T09:00:00.000Z";

const baseSettings: HarnessSettings = {
  activeModelId: "m1",
  providers: [],
  models: [
    {
      id: "m1",
      label: "GPT Test",
      provider: "openai",
      model: "gpt-4o",
      enabled: true,
      managed: true,
      reasoningEffort: "off",
      contextWindowTokens: 128000,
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
  activeGatewayId: "cloud",
  gateways: []
};

const origInit = useHarnessStore.getState().init;
const origClient = useHarnessStore.getState().client;

afterEach(() => {
  cleanup();
  useHarnessStore.setState({
    init: origInit,
    client: origClient,
    authStatus: "authenticated",
    executionMode: "cloud",
    settings: baseSettings,
    sessions: [],
    activeSessionId: null,
    activeSessionStatus: "idle",
    activeSessionControl: null,
    sessionControlTakenOverBy: null,
    messages: [],
    pendingInterrupt: null,
    interruptSubmitting: false,
    interruptError: null,
    sessionLoadError: null,
    cloudSyncStatus: "synced",
    cloudSyncError: null,
    sessionSyncById: {},
    sessionSyncConflict: null,
    dismissedSyncBannerSessionId: null,
    toastMessage: null,
    openPanels: [],
    activeArtifactId: null,
    activeThreadRootId: null,
    activeThreadRootEvent: null,
    activeThreadEvents: [],
    activeThreadTickets: [],
    activeThreadLoading: false,
    activeThreadError: null,
    pendingBotAttentions: [],
    sessionTickets: [],
    selectedTicketDetail: null,
    selectedTicketLoading: false,
    dismissedAttentionIds: {}
  });
});

describe("Issue #713: ThreadPanel placeholder, empty state, timestamp alignment & duplicate open-thread suppression", () => {
  it("renders 回复此话题… placeholder, 0-reply empty state, aligned root timestamp, and suppresses duplicate open-thread buttons when activeThreadRootId matches", () => {
    const rootEnv: HarnessEventEnvelope = {
      sessionId: "sess_group_713",
      runId: "run_root_713",
      seq: 1,
      timestamp: nowIso,
      event: {
        type: "message.user",
        messageId: "msg_root_713",
        content: "请帮我核查节点延迟",
        attachments: []
      }
    };
    const detail: BotTicketDetail = {
      ticketId: "tkt_713",
      botId: "bot_713",
      botName: "发布协同助手",
      sessionId: "sess_group_713",
      title: "排查节点延迟",
      shortName: "check-latency",
      state: "working",
      strength: "explicit",
      preview: "",
      scope: "排查节点延迟",
      requestedBy: "张工",
      originTriggerId: "trg_713",
      canRetry: false,
      threadRootId: "msg_root_713",
      createdAt: nowIso,
      updatedAt: nowIso,
      threads: [
        {
          thread: "chat:sess_group_713:msg_root_713",
          threadRootId: "msg_root_713",
          label: "排查话题"
        }
      ],
      assignments: []
    };

    useHarnessStore.setState({
      executionMode: "cloud",
      activeSessionId: "sess_group_713",
      sessions: [
        {
          id: "sess_group_713",
          title: "运维值班群",
          kind: "group",
          status: "idle",
          workspaceRoot: "/workspace",
          permissionMode: "auto",
          createdAt: nowIso,
          updatedAt: nowIso,
          lastSeq: 1
        }
      ],
      activeThreadRootId: "msg_root_713",
      activeThreadRootEvent: rootEnv,
      activeThreadEvents: [rootEnv],
      activeThreadTickets: [],
      activeThreadLoading: false,
      activeThreadError: null,
      selectedTicketDetail: detail
    });

    const bridge = createBrowserPlatformBridge({ isDesktop: false });
    render(
      <>
        <ThreadPanel platformBridge={bridge} />
        <BotTasksPanel />
      </>
    );

    // 1. 话题回复框具有引导 placeholder，且 0 回复时呈现轻量空态
    const replyInput = screen.getByTestId("im-thread-reply-input") as HTMLTextAreaElement;
    expect(replyInput.getAttribute("placeholder")).toBe("回复此话题…");
    expect(screen.getByTestId("im-thread-empty-replies").textContent).toContain("暂无回复");

    // 2. 根消息姓名不拉满 flex-1，时间戳紧随姓名并带 tabular-nums
    const rootMsgEl = screen.getByTestId("im-thread-root-message");
    const rootHeader = rootMsgEl.firstElementChild as HTMLElement;
    const nameSpan = rootHeader.querySelector("span.font-medium") as HTMLElement;
    expect(nameSpan.className).not.toContain("flex-1");
    expect(rootHeader.querySelector("span.tabular-nums")).toBeTruthy();

    // 3. 当该话题已在左侧展开时，任务详情不再渲染任何重复的可点击「打开话题」按钮
    expect(screen.queryByTestId("bot-ticket-open-thread-btn")).toBeNull();
    const detailView = screen.getByTestId("bot-ticket-detail-view");
    expect(within(detailView).queryByRole("button", { name: "打开话题" })).toBeNull();
    expect(within(detailView).getByTestId("bot-ticket-thread-opened-label").textContent).toBe("已打开");

    // 4. 关闭话题抽屉后，任务详情仅在操作栏渲染唯一一枚「打开话题」按钮（不与关注话题列表重复）
    act(() => {
      useHarnessStore.setState({ activeThreadRootId: null });
    });
    expect(within(detailView).getAllByRole("button", { name: "打开话题" })).toHaveLength(1);
  });
});

describe("Issue #714: AttentionCard input primary switch, unified copy & failed ticket close label", () => {
  it("switches primary button to 发送回复 when user types custom text, unifies 打开话题/查看任务, and labels failed tickets 关闭任务", () => {
    const attention: BotTicketAttention = {
      id: "att_714",
      ticketId: "tkt_q_714",
      ticketTitle: "发布审批",
      botId: "bot_714",
      botName: "发布助手",
      sessionId: "sess_714",
      kind: "question",
      question: "是否继续发布灰度批次？",
      threadRootId: "msg_root_714",
      createdAt: nowIso
    };
    const failedTicket: BotTicketCard = {
      ticketId: "tkt_fail_714",
      botId: "bot_714",
      botName: "发布助手",
      sessionId: "sess_714",
      title: "镜像构建任务",
      shortName: "build-img",
      state: "person/failed",
      strength: "explicit",
      canRetry: true,
      threadRootId: "msg_root_714_b",
      preview: "镜像推送超时",
      createdAt: nowIso,
      updatedAt: nowIso
    };

    useHarnessStore.setState({
      executionMode: "cloud",
      activeSessionId: "sess_714",
      sessions: [
        {
          id: "sess_714",
          title: "发布助手",
          kind: "bot_dm",
          botId: "bot_714",
          status: "idle",
          workspaceRoot: "/workspace",
          permissionMode: "auto",
          createdAt: nowIso,
          updatedAt: nowIso,
          lastSeq: 1
        }
      ],
      pendingBotAttentions: [attention],
      sessionTickets: [failedTicket]
    });

    render(<BotAttentionCards />);

    const qCard = screen.getByTestId("bot-attention-card-att_714");
    const input = within(qCard).getByTestId("bot-attention-input-att_714") as HTMLInputElement;
    expect(input.getAttribute("placeholder")).toBe("输入补充回复…");

    // 统一左下角文案：「打开话题」+「查看任务」
    expect(within(qCard).getByTestId("bot-attention-thread-att_714").textContent).toContain("打开话题");
    expect(within(qCard).getByTestId("bot-attention-detail-att_714").textContent).toContain("查看任务");

    // 空输入态：快捷选项可见，发送为禁用态
    expect(within(qCard).getByTestId("bot-attention-approve-att_714")).toBeTruthy();
    expect((within(qCard).getByTestId("bot-attention-send-att_714") as HTMLButtonElement).disabled).toBe(true);

    // 输入自定义回复后：主按钮切换为「发送回复」，隐藏冲突的「同意继续」避免误点丢字
    fireEvent.change(input, { target: { value: "先发布 10% 灰度并观察 5 分钟" } });
    expect(within(qCard).queryByTestId("bot-attention-approve-att_714")).toBeNull();
    const sendBtn = within(qCard).getByTestId("bot-attention-send-att_714") as HTMLButtonElement;
    expect(sendBtn.disabled).toBe(false);
    expect(sendBtn.textContent).toContain("发送回复");
    expect(within(qCard).getByTestId("bot-attention-clear-att_714")).toBeTruthy();

    // 失败工单结束动作称「关闭任务」而非「停止」
    const failedCard = screen.getByTestId("bot-ticket-attention-card-tkt_fail_714");
    expect(within(failedCard).getByTestId("bot-ticket-attention-stop-tkt_fail_714").textContent).toContain("关闭任务");
    expect(getTicketStopActionLabel("person/failed")).toBe("关闭任务");
    expect(getTicketStopActionLabel("person/blocked")).toBe("关闭任务");
    expect(getTicketStopActionLabel("person/delivery")).toBe("关闭任务");
    expect(getTicketStopActionLabel("working")).toBe("停止");
  });
});

describe("Issue #715: ClarificationCard free-text separation & cancel action", () => {
  it("separates custom input visually from radio options and allows cancelling clarification via abortRun", async () => {
    const callSpy = vi.fn(async () => ({ aborted: true }));
    useHarnessStore.setState({
      client: { call: callSpy, subscribe: () => () => {} } as never,
      activeSessionId: "sess_715",
      activeSessionStatus: "awaiting_clarification",
      pendingInterrupt: {
        kind: "clarification",
        interruptId: "int_715",
        title: "确认部署环境",
        questions: [
          {
            id: "q1",
            question: "请选择目标集群",
            multiSelect: false,
            allowFreeText: true,
            options: [
              { id: "opt_a", label: "华东生产集群" },
              { id: "opt_b", label: "华北预发集群" }
            ]
          }
        ]
      }
    });

    const bridge = createBrowserPlatformBridge({ isDesktop: false });
    render(<PendingInterruptCard platformBridge={bridge} />);

    // 自由输入区与单选组视觉分隔并明示互斥
    const freeTextSection = screen.getByTestId("clarification-freetext-section");
    expect(freeTextSection.className).toContain("border-t");
    expect(freeTextSection.textContent).toContain("或自定义回答");
    expect(freeTextSection.textContent).toContain("输入后将替代上方选项");
    const customInput = within(freeTextSection).getByRole("textbox");
    expect(customInput.className).toContain("bg-composer");

    // 点击「取消」调用 session.abort 并解除等待澄清态
    const cancelBtn = screen.getByTestId("clarification-cancel-btn");
    fireEvent.click(cancelBtn);

    await waitFor(() => {
      expect(callSpy).toHaveBeenCalledWith("session.abort", { sessionId: "sess_715" });
    });
    expect(useHarnessStore.getState().pendingInterrupt).toBeNull();
    expect(useHarnessStore.getState().activeSessionStatus).toBe("idle");
  });

  it("supports custom onCancel callback directly on ClarificationCard", async () => {
    const onCancel = vi.fn(async () => {});
    render(
      <ClarificationCard
        interrupt={{
          kind: "clarification",
          interruptId: "int_direct_715",
          title: "选择输出格式",
          questions: [
            {
              id: "q1",
              question: "格式",
              multiSelect: false,
              allowFreeText: true,
              options: [{ id: "md", label: "Markdown" }]
            }
          ]
        }}
        storeSubmitting={false}
        storeError={null}
        onSubmit={vi.fn(async () => {})}
        onCancel={onCancel}
      />
    );
    fireEvent.click(screen.getByTestId("clarification-cancel-btn"));
    await waitFor(() => {
      expect(onCancel).toHaveBeenCalledTimes(1);
    });
  });
});

describe("Issue #716: BuiltInBrowserPane history navigation, presets & compact TakeoverCard", () => {
  it("provides back/forward navigation, disables empty 前往 without loud orange, hides 17723 self-nesting preset in cloud mode, and collapses TakeoverCard when browser pane is open", () => {
    useHarnessStore.setState({
      executionMode: "cloud",
      browserPaneMode: "preview",
      openPanels: ["browser"],
      activeArtifactId: null,
      pendingInterrupt: null
    });

    const bridge = createBrowserPlatformBridge({ isDesktop: false });
    const { rerender } = render(<BuiltInBrowserPane platformBridge={bridge} />);

    // 1. 空地址栏时「前往」禁用且非实心亮橙主按钮；云端剔除 127.0.0.1:17723 自套娃预设
    const goBtn = screen.getByRole("button", { name: "前往" }) as HTMLButtonElement;
    expect(goBtn.disabled).toBe(true);
    expect(goBtn.className).not.toContain("bg-accent");
    expect(document.querySelector('button[data-browser-preset="http://127.0.0.1:17723"]')).toBeNull();

    // 2. 面板内后退/前进导航
    const backBtn = screen.getByTestId("browser-back-btn") as HTMLButtonElement;
    const forwardBtn = screen.getByTestId("browser-forward-btn") as HTMLButtonElement;
    expect(backBtn.disabled).toBe(true);
    expect(forwardBtn.disabled).toBe(true);

    const addressInput = screen.getByLabelText("浏览器地址") as HTMLInputElement;
    fireEvent.change(addressInput, { target: { value: "http://127.0.0.1:3000" } });
    expect(goBtn.disabled).toBe(false);
    fireEvent.click(goBtn);

    fireEvent.change(addressInput, { target: { value: "http://127.0.0.1:5173" } });
    fireEvent.click(goBtn);

    expect(backBtn.disabled).toBe(false);
    expect(forwardBtn.disabled).toBe(true);

    fireEvent.click(backBtn);
    expect(addressInput.value).toBe("http://127.0.0.1:3000");
    expect(backBtn.disabled).toBe(true);
    expect(forwardBtn.disabled).toBe(false);

    fireEvent.click(forwardBtn);
    expect(addressInput.value).toBe("http://127.0.0.1:5173");

    // 3. 人工接管态展开右侧面板时：回退视图居中排版，主画布 TakeoverCard 自动收敛为单行轻量条
    act(() => {
      useHarnessStore.setState({
        activeSessionStatus: "awaiting_takeover",
        pendingInterrupt: {
          kind: "takeover",
          interruptId: "tk_716",
          reason: "login",
          target: "browser",
          url: "https://auth.example.com/login",
          message: "请完成企业单点登录后交还控制权"
        }
      });
    });

    rerender(
      <>
        <PendingInterruptCard platformBridge={bridge} />
        <BuiltInBrowserPane platformBridge={bridge} />
      </>
    );

    const fallbackView = screen.getByTestId("takeover-fallback-view");
    expect(fallbackView.className).toContain("justify-center");

    const takeoverCard = screen.getByTestId("chat-takeover-card");
    expect(takeoverCard.getAttribute("data-takeover-compact")).toBe("true");
    // 收敛态不再重复展示冗长的 URL 与重复取消接管按钮
    expect(takeoverCard.textContent).not.toContain("https://auth.example.com/login");
    expect(within(takeoverCard).queryByRole("button", { name: "取消接管" })).toBeNull();
  });
});

describe("Issue #717: Idle releases cross-device lock & cloud session load error suppresses 5x alert storm", () => {
  it("releases forced read-only lock when session enters idle and keeps sidebar status badge concise", () => {
    expect(
      resolveSessionControlRole({
        clientId: "client-a",
        activeSessionStatus: "idle",
        activeSessionControl: {
          controllerClientId: "client-b",
          controllerDeviceLabel: "设备 B",
          controlledAt: nowIso,
          controlEpoch: 2,
          allowRemoteControl: true
        },
        sessionControlTakenOverBy: {
          clientId: "client-b",
          deviceLabel: "设备 B",
          takenOverAt: nowIso
        }
      })
    ).toBe("controller");

    const runningSess: SessionSummary = {
      id: "sess_717_run",
      title: "跨端运行任务",
      kind: "direct",
      status: "running",
      workspaceRoot: "/workspace",
      permissionMode: "auto",
      createdAt: nowIso,
      updatedAt: nowIso,
      lastSeq: 1,
      control: {
        controllerClientId: "client-b",
        controllerDeviceLabel: "设备 B",
        controlledAt: nowIso,
        controlEpoch: 2,
        allowRemoteControl: false
      }
    };

    useHarnessStore.setState({
      clientId: "client-a",
      executionMode: "local-daemon",
      sessions: [runningSess],
      activeSessionId: runningSess.id,
      activeSessionStatus: "running",
      activeSessionControl: runningSess.control ?? null,
      sessionControlTakenOverBy: {
        clientId: "client-b",
        deviceLabel: "设备 B",
        takenOverAt: nowIso
      }
    });

    // 侧栏状态胶囊仅展示紧凑短状态，不再拼长串触发硬截断
    render(
      <ContextMenuProvider>
        <LeftSidebar />
      </ContextMenuProvider>
    );
    const badge = screen.getByTestId("session-status-badge-sess_717_run");
    expect(badge.textContent?.trim()).toBe("运行中");
    expect(badge.getAttribute("title")).toContain("未开放接管");

    // 收到 session.status = idle 后，原设备 A 的 sessionControlTakenOverBy 被清除并恢复控制权
    act(() => {
      useHarnessStore.getState().applyEventEnvelope({
        sessionId: runningSess.id,
        runId: "run_717",
        seq: 2,
        timestamp: nowIso,
        event: {
          type: "session.status",
          status: "idle"
        }
      });
    });
    expect(useHarnessStore.getState().sessionControlTakenOverBy).toBeNull();
    expect(
      resolveSessionControlRole({
        clientId: "client-a",
        activeSessionStatus: useHarnessStore.getState().activeSessionStatus,
        activeSessionControl: useHarnessStore.getState().activeSessionControl,
        sessionControlTakenOverBy: useHarnessStore.getState().sessionControlTakenOverBy
      })
    ).toBe("controller");
  });

  it("suppresses duplicate top red banner and toast when cloud session load error card is shown, shows session title in header, and locks composer", async () => {
    const targetSession: SessionSummary = {
      id: "sess_717_cloud",
      title: "季度复盘分析",
      kind: "direct",
      status: "idle",
      workspaceRoot: "/workspace",
      permissionMode: "auto",
      createdAt: nowIso,
      updatedAt: nowIso,
      lastSeq: 3
    };
    const callSpy = vi.fn(async (method: string) => {
      if (method === "session.get") {
        throw new Error("模拟云端连接超时 (503)");
      }
      return {};
    });

    useHarnessStore.setState({
      init: vi.fn(async () => {}),
      client: { call: callSpy, subscribe: () => () => {} } as never,
      authStatus: "authenticated",
      executionMode: "cloud",
      settings: baseSettings,
      sessions: [targetSession],
      activeSessionId: null,
      messages: [],
      sessionLoadError: null,
      toastMessage: null
    });

    const bridge = createBrowserPlatformBridge({ isDesktop: false });
    render(<WorkbenchLayout platformBridge={bridge} />);

    await act(async () => {
      await useHarnessStore.getState().selectSession(targetSession.id, false);
    });

    // 1. 仅展示居中主错误卡，抑制顶部重复红横幅与同义 Toast
    expect(screen.getByTestId("chat-session-load-error")).toBeTruthy();
    expect(screen.queryByTestId("session-sync-banner")).toBeNull();
    expect(screen.queryByTestId("workbench-toast")).toBeNull();

    // 2. 顶栏显示目标会话标题而非「新对话」
    const header = document.querySelector("main header");
    expect(header?.textContent).toContain("季度复盘分析");
    expect(header?.textContent).not.toContain("新对话");

    // 3. 底部输入栏同步锁定不可输入
    const composerInput = screen.getByTestId("composer-input");
    expect(composerInput.getAttribute("aria-disabled")).toBe("true");
    expect(composerInput.getAttribute("contenteditable")).toBe("false");
  });
});
