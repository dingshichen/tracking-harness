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
  HarnessEventEnvelope,
  PermissionMode,
  SessionGroup,
  SessionSummary,
  SkillSummary
} from "@tracking-harness/protocol";
import { createBrowserPlatformBridge } from "../bridge/platform-bridge.js";
import { WorkbenchLayout } from "../components/WorkbenchLayout.js";
import { ContextMenuProvider } from "../components/ContextMenu.js";
import { LeftSidebar } from "../components/LeftSidebar.js";
import { CustomizeModal } from "../components/Modals.js";
import { useHarnessStore } from "../store/useHarnessStore.js";
import { ControlCenterClient } from "../client/control-center-client.js";
import { HarnessRpcClient } from "../client/harness-client.js";
import { SKELETON_SHOW_DELAY_MS } from "../primitives/index.js";
import {
  clearAllSessionBuckets,
  clearCloudSessionBuckets,
  DEFAULT_SESSION_BUCKET_CACHE_TTL_MS,
  getValidSessionBucketCache,
  resolveSessionBucketKey,
  setSessionBucketCacheTtlMs,
  upsertSessionBucketActiveSession,
  upsertSessionBucketList
} from "../utils/session-memory-cache.js";
import { registerUiWorkbenchHooks } from "./helpers/ui-test-helpers.js";

registerUiWorkbenchHooks();

describe("#223 会话列表与点开对话过渡骨架加载态（云端与本机）", () => {
  const initialStoreSnapshot = useHarnessStore.getState();

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    cleanup();
    useHarnessStore.setState(initialStoreSnapshot, true);
  });

  function createDeferred<T>() {
    let resolve!: (value: T) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  }

  function makeSessionSummary(overrides: Partial<SessionSummary> & { id: string; title: string }): SessionSummary {
    const now = "2026-12-01T00:00:00.000Z";
    return {
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "/workspace",
      lastSeq: 0,
      createdAt: now,
      updatedAt: now,
      ...overrides
    };
  }

  for (const mode of ["local-daemon", "cloud"] as const) {
    it(`${mode} 模式下 session.list 在 150ms 内返回不闪骨架且不闪「暂无对话记录」，超时后展示列表骨架并在返回空态/列表后切换`, async () => {
      vi.useFakeTimers();
      const firstList = createDeferred<SessionSummary[]>();
      const secondList = createDeferred<SessionSummary[]>();
      let listCallCount = 0;

      const callSpy = vi
        .spyOn(HarnessRpcClient.prototype, "call")
        .mockImplementation((async (method: string) => {
          if (method === "session.list") {
            listCallCount += 1;
            return listCallCount === 1 ? firstList.promise : secondList.promise;
          }
          if (method === "sessionGroup.list") return [];
          if (method === "settings.get") {
            return { providers: [], models: [], gateways: [] };
          }
          if (method === "skills.list") return [];
          if (method === "memories.list") return [];
          if (method === "preset.list") return [];
          if (method === "routine.list") return [];
          if (method === "workspace.tree") return [];
          if (method === "workspace.env") return { activeRoot: "/workspace" };
          if (method === "session.context") {
            return { categories: [], totalTokens: 128000, usedTokens: 0, remainingTokens: 128000 };
          }
          return {};
        }) as never);
      vi.spyOn(HarnessRpcClient.prototype, "subscribe").mockReturnValue(() => {});

      useHarnessStore.setState({
        ...initialStoreSnapshot,
        executionMode: mode,
        leftSidebarOpen: true,
        authStatus: "authenticated",
        sessions: [],
        sessionsLoading: false
      });

      render(
        <ContextMenuProvider>
          <LeftSidebar />
        </ContextMenuProvider>
      );

      // 1. 快速返回（<150ms）：发起 init 并只推进 80ms -> 不出现骨架也不闪「暂无对话记录」
      const fastInit = useHarnessStore.getState().init(
        mode === "cloud" ? "http://127.0.0.1:17721" : "http://127.0.0.1:14310",
        { skipEnsureLocalDaemon: true }
      );
      await act(async () => {
        vi.advanceTimersByTime(80);
      });
      expect(useHarnessStore.getState().sessionsLoading).toBe(true);
      expect(screen.queryByTestId("sidebar-sessions-skeleton")).toBeNull();
      expect(screen.getByTestId("sidebar-sessions-loading-pending").getAttribute("aria-busy")).toBe(
        "true"
      );
      expect(screen.queryByTestId("sidebar-cloud-direct-im-section")).toBeNull();
      expect(screen.queryByTestId("sidebar-cloud-groups-section")).toBeNull();
      expect(screen.queryByTestId("sidebar-cloud-chats-section")).toBeNull();
      expect(screen.queryByText("暂无对话记录")).toBeNull();
      expect(screen.queryByText(/同步中/)).toBeNull();

      await act(async () => {
        firstList.resolve([]);
        await fastInit;
      });
      expect(useHarnessStore.getState().sessionsLoading).toBe(false);
      expect(screen.queryByTestId("sidebar-sessions-skeleton")).toBeNull();
      if (mode === "cloud") {
        expect(screen.queryByText("暂无对话记录")).toBeNull();
        expect(screen.queryByText("暂无对话")).toBeNull();
        expect(screen.getByTestId("sidebar-contacts-btn")).toBeTruthy();
        expect(screen.queryByTestId("sidebar-new-bot-btn")).toBeNull();
        expect(screen.getByTestId("sidebar-cloud-bots-section")).toBeTruthy();
        expect(screen.getByTestId("sidebar-bots-section-add-btn")).toBeTruthy();
        expect(screen.getByTestId("sidebar-cloud-groups-section")).toBeTruthy();
        expect(screen.getByTestId("sidebar-cloud-chats-section")).toBeTruthy();
      } else {
        expect(screen.queryByText("暂无对话记录")).toBeNull();
        expect(screen.queryByText("暂无对话")).toBeNull();
      }

      // 2. 慢查询（>=150ms）：切入重新查询，超过 150ms 后展示列表骨架且无 data-session-id / 同步中
      await act(async () => {
        useHarnessStore.setState({
          sessions: [],
          sessionsLoading: true
        });
      });
      await act(async () => {
        vi.advanceTimersByTime(SKELETON_SHOW_DELAY_MS + 10);
      });
      const skeleton = screen.getByTestId("sidebar-sessions-skeleton");
      expect(skeleton.getAttribute("aria-busy")).toBe("true");
      expect(skeleton.querySelectorAll("[data-session-id]").length).toBe(0);
      expect(screen.queryByTestId("sidebar-cloud-direct-im-section")).toBeNull();
      expect(screen.queryByTestId("sidebar-cloud-bots-section")).toBeNull();
      expect(screen.queryByTestId("sidebar-cloud-groups-section")).toBeNull();
      expect(screen.queryByTestId("sidebar-cloud-chats-section")).toBeNull();
      expect(screen.queryByText("暂无对话记录")).toBeNull();
      expect(screen.queryByText(/正在加载会话/)).toBeNull();

      const item = makeSessionSummary({ id: `sess-${mode}-loaded`, title: "已加载会话" });
      await act(async () => {
        useHarnessStore.setState({ sessions: [item], sessionsLoading: false });
      });
      expect(screen.queryByTestId("sidebar-sessions-skeleton")).toBeNull();
      expect(screen.getByText("已加载会话")).toBeTruthy();

      // 3. refreshSessions() 后台轮询不得触发骨架屏
      const slowPoll = createDeferred<SessionSummary[]>();
      callSpy.mockImplementation((async (method: string) => {
        if (method === "session.list") return slowPoll.promise;
        return {};
      }) as never);
      const pollPromise = useHarnessStore.getState().refreshSessions();
      await act(async () => {
        vi.advanceTimersByTime(SKELETON_SHOW_DELAY_MS + 50);
      });
      expect(useHarnessStore.getState().sessionsLoading).toBe(false);
      expect(screen.queryByTestId("sidebar-sessions-skeleton")).toBeNull();
      expect(screen.getByText("已加载会话")).toBeTruthy();
      await act(async () => {
        slowPoll.resolve([item]);
        await pollPromise;
      });
    });

    it(`${mode} 模式下点击会话立即高亮选中、隐藏旧消息并走 <150ms 防闪烁 / >=150ms 对话骨架、并发切换与失败重试`, async () => {
      vi.useFakeTimers();
      const s1 = makeSessionSummary({ id: `sess-${mode}-1`, title: "会话一" });
      const s2 = makeSessionSummary({ id: `sess-${mode}-2`, title: "会话二" });
      const s3 = makeSessionSummary({ id: `sess-${mode}-3`, title: "会话三" });

      const get2Deferred = createDeferred<{
        session: SessionSummary;
        events: HarnessEventEnvelope[];
        todos: [];
        diffs: [];
        artifacts: [];
        context: null;
        usage: null;
      }>();
      const get3Deferred = createDeferred<{
        session: SessionSummary;
        events: HarnessEventEnvelope[];
        todos: [];
        diffs: [];
        artifacts: [];
        context: null;
        usage: null;
      }>();
      let failS2Once = false;

      const mockClient = {
        getBaseUrl: () =>
          mode === "cloud" ? "http://127.0.0.1:17721" : "http://127.0.0.1:14310",
        subscribe: vi.fn(() => () => {}),
        call: vi.fn(async (method: string, params?: { sessionId?: string }): Promise<unknown> => {
          if (method === "session.get") {
            if (params?.sessionId === s2.id) {
              if (failS2Once) {
                throw new Error("连接超时 (504)");
              }
              return get2Deferred.promise;
            }
            if (params?.sessionId === s3.id) {
              return get3Deferred.promise;
            }
          }
          if (method === "session.context") {
            return { categories: [], totalTokens: 128000, usedTokens: 0, remainingTokens: 128000 };
          }
          return {};
        })
      };

      const bridge = createBrowserPlatformBridge({
        platform: "web",
        isDesktop: mode === "local-daemon",
        runtimeMode: mode,
        requireControlCenterAuth: false
      });

      useHarnessStore.setState({
        ...initialStoreSnapshot,
        init: vi.fn(async () => {}),
        bootstrapControlCenter: vi.fn(async () => {}),
        platformBridge: bridge,
        executionMode: mode,
        authStatus: "authenticated",
        leftSidebarOpen: true,
        connected: true,
        client: mockClient as never,
        sessions: [s1, s2, s3],
        activeSessionId: s1.id,
        messages: [
          {
            id: "msg-old-1",
            role: "assistant",
            text: "旧会话一的历史回答",
            toolCalls: [],
            diffs: [],
            artifacts: [],
            createdAt: "2026-12-01T00:00:00.000Z"
          }
        ]
      });

      render(<WorkbenchLayout platformBridge={bridge} />);
      expect(screen.getByText("旧会话一的历史回答")).toBeTruthy();

      // 1. 点击会话二：立即高亮会话二、顶栏切为会话二标题、隐藏旧消息与欢迎区；150ms 前不闪骨架
      const row2Btn = screen.getByRole("button", { name: "会话二" });
      fireEvent.click(row2Btn);
      expect(useHarnessStore.getState().loadingSessionId).toBe(s2.id);
      expect(screen.queryByText("旧会话一的历史回答")).toBeNull();
      expect(screen.queryByTestId("empty-session-welcome-wrapper")).toBeNull();
      expect(screen.queryByTestId("chat-thread-skeleton")).toBeNull();
      expect(screen.getByTestId("chat-thread-loading-pending").getAttribute("aria-busy")).toBe(
        "true"
      );
      expect(document.querySelector(`[data-session-id="${s2.id}"]`)?.className).toContain(
        "bg-active"
      );

      // 2. 超过 150ms 后展现对话骨架屏
      await act(async () => {
        vi.advanceTimersByTime(SKELETON_SHOW_DELAY_MS + 10);
      });
      const chatSkeleton = screen.getByTestId("chat-thread-skeleton");
      expect(chatSkeleton.getAttribute("aria-busy")).toBe("true");
      expect(screen.queryByText(/思考中/)).toBeNull();

      // 3. 在途期间快速点击会话三（并发竞态）：立即切到会话三加载态，迟到的会话二响应被丢弃
      fireEvent.click(screen.getByRole("button", { name: "会话三" }));
      expect(useHarnessStore.getState().loadingSessionId).toBe(s3.id);

      await act(async () => {
        get2Deferred.resolve({
          session: s2,
          events: [
            {
              sessionId: s2.id,
              runId: "r2",
              seq: 1,
              timestamp: "2026-12-01T00:01:00.000Z",
              event: {
                type: "message.completed",
                messageId: "m2",
                content: "会话二的延迟内容"
              }
            }
          ],
          todos: [],
          diffs: [],
          artifacts: [],
          context: null,
          usage: null
        });
        await Promise.resolve();
      });
      expect(useHarnessStore.getState().activeSessionId).toBe(s1.id);
      expect(useHarnessStore.getState().loadingSessionId).toBe(s3.id);
      expect(screen.queryByText("会话二的延迟内容")).toBeNull();

      await act(async () => {
        get3Deferred.resolve({
          session: s3,
          events: [
            {
              sessionId: s3.id,
              runId: "r3",
              seq: 1,
              timestamp: "2026-12-01T00:02:00.000Z",
              event: {
                type: "message.completed",
                messageId: "m3",
                content: "会话三的正文内容"
              }
            }
          ],
          todos: [],
          diffs: [],
          artifacts: [],
          context: null,
          usage: null
        });
        await Promise.resolve();
      });
      expect(useHarnessStore.getState().activeSessionId).toBe(s3.id);
      expect(useHarnessStore.getState().loadingSessionId).toBeNull();
      expect(screen.queryByTestId("chat-thread-skeleton")).toBeNull();
      expect(screen.getByText("会话三的正文内容")).toBeTruthy();

      // 4. 同会话静默刷新（已有消息）不得清空为骨架屏
      const sameRefresh = createDeferred<{
        session: SessionSummary;
        events: HarnessEventEnvelope[];
        todos: [];
        diffs: [];
        artifacts: [];
        context: null;
        usage: null;
      }>();
      mockClient.call.mockImplementationOnce(async () => sameRefresh.promise);
      const sameRefreshPromise = useHarnessStore.getState().selectSession(s3.id, false);
      await act(async () => {
        vi.advanceTimersByTime(SKELETON_SHOW_DELAY_MS + 10);
      });
      expect(screen.queryByTestId("chat-thread-skeleton")).toBeNull();
      expect(screen.getByText("会话三的正文内容")).toBeTruthy();
      await act(async () => {
        sameRefresh.resolve({
          session: s3,
          events: [
            {
              sessionId: s3.id,
              runId: "r3",
              seq: 1,
              timestamp: "2026-12-01T00:02:00.000Z",
              event: {
                type: "message.completed",
                messageId: "m3",
                content: "会话三的正文内容"
              }
            }
          ],
          todos: [],
          diffs: [],
          artifacts: [],
          context: null,
          usage: null
        });
        await sameRefreshPromise;
      });

      // 5. 请求失败展示克制中文错误卡片与重试（不含「同步失败」），点击重试恢复成功
      failS2Once = true;
      await act(async () => {
        await useHarnessStore.getState().selectSession(s2.id, true);
      });
      const loadErrorCard = screen.getByTestId("chat-session-load-error");
      expect(loadErrorCard.textContent).toContain("无法加载该会话");
      expect(loadErrorCard.textContent).toContain("连接超时 (504)");
      expect(loadErrorCard.textContent).not.toContain("同步失败");
      expect(useHarnessStore.getState().toastMessage?.text).not.toContain("同步失败");

      failS2Once = false;
      mockClient.call.mockImplementation(async (method: string, params?: { sessionId?: string }) => {
        if (method === "session.get" && params?.sessionId === s2.id) {
          return {
            session: s2,
            events: [
              {
                sessionId: s2.id,
                runId: "r2-ok",
                seq: 1,
                timestamp: "2026-12-01T00:03:00.000Z",
                event: {
                  type: "message.completed",
                  messageId: "m2-ok",
                  content: "重试后加载的会话二内容"
                }
              }
            ],
            todos: [],
            diffs: [],
            artifacts: [],
            context: null,
            usage: null
          };
        }
        return {};
      });
      await act(async () => {
        fireEvent.click(screen.getByTestId("chat-session-load-retry-btn"));
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(screen.queryByTestId("chat-session-load-error")).toBeNull();
      expect(screen.getByText("重试后加载的会话二内容")).toBeTruthy();
    });
  }
});

describe("#227 本机/云端切换会话列表与当前对话内存缓存与后台刷新", () => {
  const initialStoreSnapshot = useHarnessStore.getState();
  const CLOUD_URL = "http://127.0.0.1:17721";
  const LOCAL_URL = "http://127.0.0.1:14310";

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    cleanup();
    clearAllSessionBuckets();
    setSessionBucketCacheTtlMs(DEFAULT_SESSION_BUCKET_CACHE_TTL_MS);
    window.localStorage.clear();
    useHarnessStore.setState(initialStoreSnapshot, true);
  });

  function createDeferred<T = void>() {
    let resolve!: (value: T | PromiseLike<T>) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  }

  function makeSummary(overrides: Partial<SessionSummary> & { id: string; title: string }): SessionSummary {
    const now = "2026-12-01T00:00:00.000Z";
    return {
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "/workspace",
      lastSeq: 1,
      createdAt: now,
      updatedAt: now,
      ...overrides
    };
  }

  function makeMessageEvent(
    sessionId: string,
    msgId: string,
    content: string,
    seq = 1
  ): HarnessEventEnvelope {
    return {
      sessionId,
      runId: `run-${msgId}`,
      seq,
      timestamp: "2026-12-01T00:00:00.000Z",
      event: {
        type: "message.completed",
        messageId: msgId,
        content
      }
    };
  }

  interface MockBucketState {
    id: string;
    name: string;
    lastActiveSessionId: string | null;
    sessions: SessionSummary[];
    groups: SessionGroup[];
    details: Record<
      string,
      {
        session: SessionSummary;
        events: HarnessEventEnvelope[];
      }
    >;
  }

  function setupMultiModeRouter(config: {
    localSessions: SessionSummary[];
    localGroups?: SessionGroup[];
    localDetails: Record<string, { session: SessionSummary; events: HarnessEventEnvelope[] }>;
    workspacesByOrg?: Record<string, MockBucketState[]>;
  }) {
    let currentOrgId = "org-1";
    const orgNames: Record<string, string> = {
      "org-1": "Acme Org",
      "org-2": "Beta Org"
    };
    const workspacesByOrg: Record<string, MockBucketState[]> = config.workspacesByOrg ?? {};
    const localSessions = [...config.localSessions];
    const localGroups = [...(config.localGroups ?? [])];
    const localDetails = { ...config.localDetails };
    const localRpcLog: Array<{ method: string; params?: unknown }> = [];
    const cloudRpcLog: Array<{ workspaceId: string; method: string; params?: unknown }> = [];
    let localGate: Promise<void> | null = null;
    let cloudGate: Promise<void> | null = null;
    let localFailMethod: { method: string; message: string } | null = null;
    let cloudFailMethod: { method: string; message: string } | null = null;
    let createdSeq = 0;

    const makeOrg = (id: string) => ({
      id,
      slug: id,
      name: orgNames[id] ?? id,
      status: "active" as const,
      defaultPermissionMode: "auto" as const,
      allowedPermissionModes: ["manual", "plan", "accept_edits", "auto"] as PermissionMode[],
      maxSandboxes: 5,
      maxRunningSandboxes: 5,
      maxRunningSessionSpaces: 5,
      maxRetainedSessionSpaces: 10,
      sessionSpaceRetentionDays: 30,
      sandboxImage: "img",
      systemInstructionsPrefix: "",
      createdAt: "2026-12-01T00:00:00.000Z",
      updatedAt: "2026-12-01T00:00:00.000Z"
    });

    const getOrgWorkspaces = () => workspacesByOrg[currentOrgId] ?? [];

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.href
            : input.url;

      if (url.startsWith(`${CLOUD_URL}/api/me/workspaces`) && (!init?.method || init.method === "GET")) {
        return new Response(
          JSON.stringify(
            getOrgWorkspaces().map((ws) => ({
              id: ws.id,
              orgId: currentOrgId,
              ownerUserId: "user-1",
              name: ws.name,
              status: "active",
              sandboxStatus: "running",
              lastActiveSessionId: ws.lastActiveSessionId,
              createdAt: "2026-12-01T00:00:00.000Z",
              updatedAt: "2026-12-01T00:00:00.000Z"
            }))
          ),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }

      const prefMatch = url.match(/\/api\/me\/workspaces\/([^/]+)\/preferences$/);
      if (prefMatch && init?.method === "PATCH") {
        const wsId = decodeURIComponent(prefMatch[1]!);
        const body = JSON.parse(String(init.body || "{}")) as { lastActiveSessionId: string | null };
        const ws = getOrgWorkspaces().find((item) => item.id === wsId);
        if (ws) {
          ws.lastActiveSessionId = body.lastActiveSessionId;
          return new Response(
            JSON.stringify({
              id: ws.id,
              orgId: currentOrgId,
              ownerUserId: "user-1",
              name: ws.name,
              status: "active",
              sandboxStatus: "running",
              lastActiveSessionId: ws.lastActiveSessionId,
              createdAt: "2026-12-01T00:00:00.000Z",
              updatedAt: "2026-12-01T00:00:00.000Z"
            }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          );
        }
      }

      if (url.endsWith("/api/me/cloud-preferences")) {
        if (init?.method === "PATCH") {
          const body = JSON.parse(String(init.body || "{}")) as { lastActiveSessionId: string | null };
          const ws = getOrgWorkspaces()[0];
          if (ws) {
            ws.lastActiveSessionId = body.lastActiveSessionId;
          }
          return new Response(
            JSON.stringify({
              lastActiveSessionId: body.lastActiveSessionId,
              updatedAt: "2026-12-01T00:00:00.000Z"
            }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          );
        }
        return new Response(
          JSON.stringify({
            lastActiveSessionId: getOrgWorkspaces()[0]?.lastActiveSessionId ?? null,
            updatedAt: "2026-12-01T00:00:00.000Z"
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }

      if (url.startsWith(`${CLOUD_URL}/api/me/catalog`)) {
        return new Response(
          JSON.stringify({
            models: [],
            policy: {
              defaultPermissionMode: "auto",
              allowedPermissionModes: ["manual", "plan", "accept_edits", "auto"],
              systemInstructionsPrefix: ""
            }
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }

      if (url.startsWith(`${CLOUD_URL}/api/me/runtime-context`)) {
        return new Response(
          JSON.stringify({
            managed: true,
            allowLocalCustomProviders: true,
            llmGatewayBaseUrl: `${CLOUD_URL}/llm`,
            llmToken: "llm-tok",
            models: [],
            policy: {
              defaultPermissionMode: "auto",
              allowedPermissionModes: ["manual", "plan", "accept_edits", "auto"],
              systemInstructionsPrefix: ""
            }
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }

      if (url.startsWith(`${CLOUD_URL}/api/auth/me`)) {
        return new Response(
          JSON.stringify({
            user: {
              id: "user-1",
              email: "alice@example.com",
              displayName: "Alice",
              platformRole: "user",
              status: "active",
              createdAt: "2026-12-01T00:00:00.000Z"
            },
            activeOrg: makeOrg(currentOrgId),
            orgRole: "member",
            organizations: [],
            currentSessionId: "auth-sess-227"
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }

      if (url.startsWith(`${CLOUD_URL}/api/`)) {
        return new Response(JSON.stringify({}), { status: 200 });
      }

      if (url.startsWith(`${LOCAL_URL}/internal/runtime-context`)) {
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }

      if (url.endsWith("/rpc")) {
        const body = JSON.parse(String(init?.body || "{}")) as {
          id: unknown;
          method: string;
          params?: Record<string, unknown>;
        };
        const isLocal = url.startsWith(LOCAL_URL);
        if (isLocal) {
          localRpcLog.push({ method: body.method, params: body.params });
          if (localGate && (body.method === "session.list" || body.method === "session.get")) {
            await localGate;
          }
          if (localFailMethod && body.method === localFailMethod.method) {
            return new Response(
              JSON.stringify({
                jsonrpc: "2.0",
                id: body.id,
                error: { code: -32000, message: localFailMethod.message }
              }),
              { status: 200, headers: { "Content-Type": "application/json" } }
            );
          }
        } else {
          const hdrs = new Headers(init?.headers);
          const reqWsId = hdrs.get("x-workspace-id") ?? getOrgWorkspaces()[0]?.id ?? "";
          cloudRpcLog.push({ workspaceId: reqWsId, method: body.method, params: body.params });
          if (cloudGate && (body.method === "session.list" || body.method === "session.get")) {
            await cloudGate;
          }
          if (cloudFailMethod && body.method === cloudFailMethod.method) {
            return new Response(
              JSON.stringify({
                jsonrpc: "2.0",
                id: body.id,
                error: { code: -32000, message: cloudFailMethod.message }
              }),
              { status: 200, headers: { "Content-Type": "application/json" } }
            );
          }
        }

        const hdrs = new Headers(init?.headers);
        const wsId = hdrs.get("x-workspace-id") ?? getOrgWorkspaces()[0]?.id;
        const ws = getOrgWorkspaces().find((w) => w.id === wsId) ?? getOrgWorkspaces()[0];
        const sessions = isLocal ? localSessions : (ws?.sessions ?? []);
        const groups = isLocal ? localGroups : (ws?.groups ?? []);
        const details = isLocal ? localDetails : (ws?.details ?? {});

        let result: unknown = {};
        switch (body.method) {
          case "session.list":
            result = [...sessions];
            break;
          case "sessionGroup.list":
            result = [...groups];
            break;
          case "session.get": {
            const sid = String(body.params?.sessionId ?? "");
            const found = details[sid];
            if (!found) {
              return new Response(
                JSON.stringify({
                  jsonrpc: "2.0",
                  id: body.id,
                  error: { code: -32000, message: `Session not found: ${sid}` }
                }),
                { status: 200, headers: { "Content-Type": "application/json" } }
              );
            }
            result = {
              session: found.session,
              events: found.events,
              todos: [],
              diffs: [],
              artifacts: [],
              environment: isLocal
                ? {
                    hostLabel: "This computer",
                    mode: "local",
                    platform: "win32",
                    workspaceRoots: ["D:/local-repo"],
                    activeRoot: "D:/local-repo"
                  }
                : {
                    hostLabel: "Cloud Sandbox",
                    mode: "sandbox",
                    platform: "linux",
                    sandboxId: `sb-${ws?.id ?? "default"}`,
                    workspaceRoots: ["/workspace"],
                    activeRoot: "/workspace"
                  }
            };
            break;
          }
          case "session.update": {
            const sid = String(body.params?.sessionId ?? "");
            const idx = sessions.findIndex((s) => s.id === sid);
            if (idx >= 0) {
              const prev = sessions[idx]!;
              const next: SessionSummary = {
                ...prev,
                ...(typeof body.params?.title === "string" ? { title: body.params.title } : {}),
                ...(typeof body.params?.isPinned === "boolean"
                  ? { isPinned: body.params.isPinned }
                  : {}),
                ...(typeof body.params?.isArchived === "boolean"
                  ? { isArchived: body.params.isArchived }
                  : {}),
                ...(typeof body.params?.isUnread === "boolean"
                  ? { isUnread: body.params.isUnread }
                  : {}),
                ...(body.params && Object.prototype.hasOwnProperty.call(body.params, "groupId")
                  ? { groupId: (body.params.groupId as string | null) ?? undefined }
                  : {}),
                updatedAt: "2026-12-01T01:00:00.000Z"
              };
              sessions[idx] = next;
              if (details[sid]) {
                details[sid] = { ...details[sid]!, session: next };
              }
              result = next;
            }
            break;
          }
          case "session.delete": {
            const sid = String(body.params?.sessionId ?? "");
            const idx = sessions.findIndex((s) => s.id === sid);
            if (idx >= 0) sessions.splice(idx, 1);
            delete details[sid];
            result = { deleted: true };
            break;
          }
          case "sessionGroup.create": {
            createdSeq += 1;
            const grp: SessionGroup = {
              id: `grp-created-${createdSeq}`,
              name: String(body.params?.name ?? "分组"),
              sortOrder: createdSeq,
              createdAt: "2026-12-01T00:00:00.000Z",
              updatedAt: "2026-12-01T00:00:00.000Z"
            };
            groups.push(grp);
            result = grp;
            break;
          }
          case "sessionGroup.delete": {
            const gid = String(body.params?.groupId ?? "");
            const idx = groups.findIndex((g) => g.id === gid);
            if (idx >= 0) groups.splice(idx, 1);
            result = { deleted: true };
            break;
          }
          case "skills.list":
          case "memories.list":
          case "preset.list":
          case "routine.list":
          case "workspace.tree":
            result = [];
            break;
          case "settings.get":
            result = {
              providers: [],
              models: [],
              mcpServers: [],
              plugins: [],
              gateways: [],
              permissionMode: "auto"
            };
            break;
          case "workspace.env":
            result = isLocal
              ? {
                  hostLabel: "This computer",
                  mode: "local",
                  platform: "win32",
                  workspaceRoots: ["D:/local-repo"],
                  activeRoot: "D:/local-repo"
                }
              : {
                  hostLabel: "Cloud Sandbox",
                  mode: "sandbox",
                  platform: "linux",
                  sandboxId: `sb-${ws?.id ?? "default"}`,
                  workspaceRoots: ["/workspace"],
                  activeRoot: "/workspace"
                };
            break;
          case "workspace.contextPreview":
            result = null;
            break;
          default:
            result = {};
        }
        return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result }), {
          status: 200,
          headers: { "Content-Type": "application/json" }
        });
      }

      return new Response(JSON.stringify({}), { status: 200 });
    }) as unknown as typeof fetch;

    globalThis.fetch = fetchMock;
    window.fetch = fetchMock;

    const ccClient = new ControlCenterClient(CLOUD_URL);
    ccClient.setTokens("access-227", "refresh-227");
    vi.spyOn(ccClient, "refreshWithToken").mockImplementation(async (_rt, orgId) => {
      if (orgId) {
        currentOrgId = orgId;
      }
      return {
        accessToken: `access-${currentOrgId}`,
        refreshToken: `refresh-${currentOrgId}`,
        expiresInSec: 900,
        user: {
          id: "user-1",
          email: "alice@example.com",
          displayName: "Alice",
          platformRole: "user",
          status: "active",
          createdAt: "2026-12-01T00:00:00.000Z"
        },
        activeOrg: makeOrg(currentOrgId),
        orgRole: "member",
        organizations: []
      };
    });
    useHarnessStore.setState({ controlCenterClient: ccClient });

    return {
      localSessions,
      localGroups,
      localDetails,
      localRpcLog,
      cloudRpcLog,
      setLocalGate: (p: Promise<void> | null) => {
        localGate = p;
      },
      setCloudGate: (p: Promise<void> | null) => {
        cloudGate = p;
      },
      setLocalFailure: (method: string | null, message = "本机查询异常") => {
        localFailMethod = method ? { method, message } : null;
      },
      setCloudFailure: (method: string | null, message = "云端网关连接失败") => {
        cloudFailMethod = method ? { method, message } : null;
      },
      setOrg: (orgId: string) => {
        currentOrgId = orgId;
      }
    };
  }

  it("内存分桶工具函数支持按模式与组织账号分桶、过滤临时会话、TTL 失效及组织/登出隔离，且绝不写入 localStorage", () => {
    window.localStorage.clear();
    const setItemSpy = vi.spyOn(Storage.prototype, "setItem");
    const localS = makeSummary({ id: "l-1", title: "本机缓存会话" });
    const ephemeralS = makeSummary({ id: "eph-1", title: "临时会话", isEphemeral: true });
    const cloudS = makeSummary({ id: "c-1", title: "云端缓存会话" });
    const scopeA = { orgId: "org-1", userId: "user-1" };
    const scopeB = { orgId: "org-2", userId: "user-1" };

    expect(resolveSessionBucketKey("local-daemon")).toBe("local-daemon");
    expect(resolveSessionBucketKey("cloud", scopeA)).toBe("cloud:org-1:user-1");
    expect(resolveSessionBucketKey("cloud", null)).toBeNull();

    upsertSessionBucketList(
      "local-daemon",
      {
        scope: "local-daemon",
        workspaceId: null,
        orgId: scopeA.orgId,
        userId: scopeA.userId,
        sessions: [localS, ephemeralS],
        sessionGroups: []
      },
      1_000
    );
    upsertSessionBucketActiveSession(
      "local-daemon",
      {
        sessionId: localS.id,
        session: localS,
        status: "idle",
        events: [makeMessageEvent(localS.id, "m-l1", "本机消息内容")],
        messages: [],
        checkpoints: [],
        todos: [],
        diffs: [],
        artifacts: [],
        contextSnapshot: null,
        compactions: [],
        sessionUsage: null,
        environment: null,
        pendingInterrupt: null,
        sessionError: null,
        mcpWarnings: [],
        activeSessionControl: null,
        lastSeenSeq: 1,
        activeArtifactId: null,
        cachedAt: 1_000
      },
      scopeA,
      undefined,
      1_000
    );

    upsertSessionBucketList(
      "cloud:org-1:user-1",
      {
        scope: "cloud",
        workspaceId: null,
        orgId: scopeA.orgId,
        userId: scopeA.userId,
        sessions: [cloudS],
        sessionGroups: []
      },
      1_000
    );

    const localHit = getValidSessionBucketCache("local-daemon", scopeA, 2_000);
    expect(localHit?.sessions.map((s) => s.id)).toEqual(["l-1"]);
    expect(localHit?.activeSession?.sessionId).toBe("l-1");
    expect(getValidSessionBucketCache("cloud:org-1:user-1", scopeA, 2_000)?.sessions.map((s) => s.id)).toEqual(["c-1"]);

    // 切组织（scopeB）读取云端桶应失效隔离，清理云端桶时保留本机桶
    expect(getValidSessionBucketCache("cloud:org-1:user-1", scopeB, 2_000)).toBeNull();
    clearCloudSessionBuckets();
    expect(getValidSessionBucketCache("cloud:org-1:user-1", scopeA, 2_000)).toBeNull();
    expect(getValidSessionBucketCache("local-daemon", scopeA, 2_000)?.sessions.length).toBe(1);

    // TTL 过期立即失效
    setSessionBucketCacheTtlMs(500);
    expect(getValidSessionBucketCache("local-daemon", scopeA, 1_600)).toBeNull();

    expect(setItemSpy).not.toHaveBeenCalled();
    expect(window.localStorage.length).toBe(0);
  });

  it("Desktop 本机 ⇄ 云端往返切换时命中内存缓存先立即展示列表与对话，再后台无闪刷新并保持身份隔离", async () => {
    window.localStorage.clear();
    const localS1 = makeSummary({
      id: "local-cache-s1",
      title: "本机缓存任务一",
      groupId: "grp-local-1",
      workspaceRoot: "D:/local-repo"
    });
    const localS2 = makeSummary({
      id: "local-server-s2",
      title: "本机后台新增任务二",
      workspaceRoot: "D:/local-repo"
    });
    const localGroup: SessionGroup = {
      id: "grp-local-1",
      name: "本地调试分组",
      sortOrder: 0,
      createdAt: "2026-12-01T00:00:00.000Z",
      updatedAt: "2026-12-01T00:00:00.000Z"
    };
    const cloudS1 = makeSummary({
      id: "cloud-cache-s1",
      title: "云端缓存任务一",
      workspaceRoot: "/workspace"
    });
    const cloudS2 = makeSummary({
      id: "cloud-server-s2",
      title: "云端后台新增任务二",
      workspaceRoot: "/workspace"
    });

    const cloudWs1: MockBucketState = {
      id: "ws-cloud-1",
      name: "云端工作区一",
      lastActiveSessionId: cloudS1.id,
      sessions: [cloudS1],
      groups: [],
      details: {
        [cloudS1.id]: {
          session: cloudS1,
          events: [makeMessageEvent(cloudS1.id, "m-c1", "云端消息正文 v1", 1)]
        }
      }
    };

    const router = setupMultiModeRouter({
      localSessions: [localS1],
      localGroups: [localGroup],
      localDetails: {
        [localS1.id]: {
          session: localS1,
          events: [makeMessageEvent(localS1.id, "m-l1", "本机消息正文 v1", 1)]
        }
      },
      workspacesByOrg: {
        "org-1": [cloudWs1]
      }
    });

    const bridge = createBrowserPlatformBridge({
      platform: "windows",
      isDesktop: true,
      runtimeMode: "local-daemon",
      supportsCloudSessions: true,
      defaultServerUrl: LOCAL_URL,
      localDaemonUrl: LOCAL_URL,
      defaultControlCenterUrl: CLOUD_URL,
      requireControlCenterAuth: true
    });
    await bridge.saveAuthSession?.({ controlCenterUrl: CLOUD_URL, refreshToken: "refresh-227" });
    await useHarnessStore.getState().bootstrapControlCenter(bridge);

    render(<WorkbenchLayout platformBridge={bridge} />);
    const sidebar = screen.getByLabelText("左侧导航栏");
    await waitFor(() => {
      expect(screen.getByText("本机消息正文 v1")).toBeTruthy();
    });

    // 1. 首次切云端（未命中缓存 + 慢查询）：走 #223 骨架加载态，不闪空态或欢迎页
    const firstCloudGate = createDeferred<void>();
    router.setCloudGate(firstCloudGate.promise);
    const firstCloudSwitch = useHarnessStore.getState().switchExecutionMode("cloud");
    await waitFor(() => {
      expect(within(sidebar).getByTestId("sidebar-sessions-skeleton")).toBeTruthy();
      expect(screen.getByTestId("chat-thread-skeleton")).toBeTruthy();
    });
    expect(within(sidebar).queryByText("暂无对话记录")).toBeNull();
    expect(screen.queryByTestId("empty-session-welcome-wrapper")).toBeNull();

    await act(async () => {
      firstCloudGate.resolve();
      await firstCloudSwitch;
    });
    await waitFor(() => {
      expect(screen.getByText("云端消息正文 v1")).toBeTruthy();
    });

    // 云端期间服务端本机列表和正文发生变化
    router.localSessions.unshift(localS2);
    router.localDetails[localS1.id] = {
      session: localS1,
      events: [
        makeMessageEvent(localS1.id, "m-l1", "本机消息正文 v1", 1),
        makeMessageEvent(localS1.id, "m-l2", "本机消息正文 v2（后台更新）", 2)
      ]
    };

    // 2. 切回本机（命中缓存，阻塞后台 RPC）：0ms 立即展示本机列表、分组与缓存对话，绝不闪骨架/空态/同步文案
    const localSlowGate = createDeferred<void>();
    router.setLocalGate(localSlowGate.promise);
    router.localRpcLog.length = 0;

    let switchBackLocalPromise!: Promise<void>;
    act(() => {
      switchBackLocalPromise = useHarnessStore.getState().switchExecutionMode("local-daemon");
    });

    expect(useHarnessStore.getState().executionMode).toBe("local-daemon");
    expect(useHarnessStore.getState().sessionsLoading).toBe(false);
    expect(within(sidebar).queryByTestId("sidebar-sessions-skeleton")).toBeNull();
    expect(screen.queryByTestId("chat-thread-skeleton")).toBeNull();
    expect(screen.queryByTestId("empty-session-welcome-wrapper")).toBeNull();
    expect(within(sidebar).queryByText("暂无对话记录")).toBeNull();
    expect(within(sidebar).getByText("本地调试分组")).toBeTruthy();
    expect(within(sidebar).getByText("本机缓存任务一")).toBeTruthy();
    expect(screen.getByText("本机消息正文 v1")).toBeTruthy();
    expect(within(sidebar).queryByText("云端缓存任务一")).toBeNull();
    expect(document.body.textContent).not.toContain("同步中");
    expect(document.body.textContent).not.toContain("已同步");

    // 释放后台 RPC，验证无闪刷新出本机新增会话与最新消息，且本机 RPC 绝未携带云端会话 ID
    await act(async () => {
      localSlowGate.resolve();
      await switchBackLocalPromise;
    });
    await waitFor(() => {
      expect(within(sidebar).getByText("本机后台新增任务二")).toBeTruthy();
      expect(screen.getByText("本机消息正文 v2（后台更新）")).toBeTruthy();
    });
    expect(
      router.localRpcLog.some((entry) => JSON.stringify(entry.params ?? {}).includes(cloudS1.id))
    ).toBe(false);

    // 3. 在本机期间服务端云端发生变化，切回云端（命中缓存 + 慢查询）先展示缓存再后台刷新
    const cloudSlowGate = createDeferred<void>();
    router.setCloudGate(cloudSlowGate.promise);
    cloudWs1.sessions.unshift(cloudS2);
    cloudWs1.details[cloudS1.id] = {
      session: cloudS1,
      events: [
        makeMessageEvent(cloudS1.id, "m-c1", "云端消息正文 v1", 1),
        makeMessageEvent(cloudS1.id, "m-c2", "云端消息正文 v2（后台更新）", 2)
      ]
    };
    router.cloudRpcLog.length = 0;

    let switchBackCloudPromise!: Promise<void>;
    act(() => {
      switchBackCloudPromise = useHarnessStore.getState().switchExecutionMode("cloud");
    });

    expect(useHarnessStore.getState().executionMode).toBe("cloud");
    expect(within(sidebar).queryByTestId("sidebar-sessions-skeleton")).toBeNull();
    expect(screen.queryByTestId("chat-thread-skeleton")).toBeNull();
    expect(within(sidebar).getByText("云端缓存任务一")).toBeTruthy();
    expect(screen.getByText("云端消息正文 v1")).toBeTruthy();
    expect(within(sidebar).queryByText("本机缓存任务一")).toBeNull();

    await act(async () => {
      cloudSlowGate.resolve();
      await switchBackCloudPromise;
    });
    await waitFor(() => {
      expect(within(sidebar).getByText("云端后台新增任务二")).toBeTruthy();
      expect(screen.getByText("云端消息正文 v2（后台更新）")).toBeTruthy();
    });
    expect(
      router.cloudRpcLog.some((entry) => JSON.stringify(entry.params ?? {}).includes(localS1.id))
    ).toBe(false);

    // 验证 localStorage 仅保存会话 ID 等偏好，不包含消息正文或会话标题列表
    const rawPrefs = window.localStorage.getItem("tracking-harness:ui-prefs") ?? "";
    expect(rawPrefs).not.toContain("本机消息正文");
    expect(rawPrefs).not.toContain("云端消息正文");
    expect(rawPrefs).not.toContain("本机缓存任务一");
    expect(rawPrefs).not.toContain("云端缓存任务一");
  });

  it("云端按组织与账号独立分桶缓存并在跨组织切换时隔离清理 (#246)", async () => {
    window.localStorage.clear();
    const sA = makeSummary({ id: "org1-s1", title: "组织一云端会话" });
    const sB = makeSummary({ id: "org2-s1", title: "组织二云端会话" });

    const router = setupMultiModeRouter({
      localSessions: [],
      localDetails: {},
      workspacesByOrg: {
        "org-1": [
          {
            id: "space-org1",
            name: "组织一空间",
            lastActiveSessionId: sA.id,
            sessions: [sA],
            groups: [],
            details: {
              [sA.id]: { session: sA, events: [makeMessageEvent(sA.id, "ma", "组织一会话内容", 1)] }
            }
          }
        ],
        "org-2": [
          {
            id: "space-org2",
            name: "组织二空间",
            lastActiveSessionId: sB.id,
            sessions: [sB],
            groups: [],
            details: {
              [sB.id]: { session: sB, events: [makeMessageEvent(sB.id, "mb", "组织二会话内容", 1)] }
            }
          }
        ]
      }
    });

    const bridge = createBrowserPlatformBridge({
      platform: "web",
      isDesktop: false,
      runtimeMode: "cloud",
      defaultServerUrl: CLOUD_URL,
      defaultControlCenterUrl: CLOUD_URL,
      requireControlCenterAuth: true
    });
    await bridge.saveAuthSession?.({ controlCenterUrl: CLOUD_URL, refreshToken: "refresh-227" });
    await useHarnessStore.getState().bootstrapControlCenter(bridge);

    render(<WorkbenchLayout platformBridge={bridge} />);
    const sidebar = screen.getByLabelText("左侧导航栏");
    await waitFor(() => {
      expect(screen.getByText("组织一会话内容")).toBeTruthy();
    });
    expect(useHarnessStore.getState().activeWorkspaceId).toBeNull();
    expect(useHarnessStore.getState().workspaces).toEqual([]);
    expect(
      getValidSessionBucketCache("cloud:org-1:user-1", { orgId: "org-1", userId: "user-1" })
        ?.sessions.map((s) => s.id)
    ).toEqual(["org1-s1"]);

    // 切换组织至 org-2：走骨架并隔离清理 org-1 分桶
    const org2Gate = createDeferred<void>();
    router.setCloudGate(org2Gate.promise);
    const switchP = useHarnessStore.getState().switchOrganization("org-2");
    await waitFor(() => {
      expect(within(sidebar).getByTestId("sidebar-sessions-skeleton")).toBeTruthy();
      expect(screen.getByTestId("chat-thread-skeleton")).toBeTruthy();
    });

    await act(async () => {
      org2Gate.resolve();
      await switchP;
    });
    await waitFor(() => {
      expect(screen.getByText("组织二会话内容")).toBeTruthy();
    });
    expect(
      getValidSessionBucketCache("cloud:org-1:user-1", { orgId: "org-1", userId: "user-1" })
    ).toBeNull();
    expect(
      getValidSessionBucketCache("cloud:org-2:user-1", { orgId: "org-2", userId: "user-1" })
        ?.sessions.map((s) => s.id)
    ).toEqual(["org2-s1"]);
  });

  it("本地写操作同步刷新内存缓存；切换组织、登出与 TTL 过期均安全清理旧缓存", async () => {
    window.localStorage.clear();
    const localS1 = makeSummary({ id: "mut-l1", title: "原本地标题" });
    const localS2 = makeSummary({ id: "mut-l2", title: "待删除本地会话" });
    const org1CloudS = makeSummary({ id: "org1-c1", title: "组织一绝密会话" });
    const org2CloudS = makeSummary({ id: "org2-c1", title: "组织二专属会话" });

    const router = setupMultiModeRouter({
      localSessions: [localS1, localS2],
      localDetails: {
        [localS1.id]: { session: localS1, events: [makeMessageEvent(localS1.id, "ml1", "本地一正文", 1)] },
        [localS2.id]: { session: localS2, events: [makeMessageEvent(localS2.id, "ml2", "待删正文", 1)] }
      },
      workspacesByOrg: {
        "org-1": [
          {
            id: "ws-org1",
            name: "组织一工作区",
            lastActiveSessionId: org1CloudS.id,
            sessions: [org1CloudS],
            groups: [],
            details: {
              [org1CloudS.id]: {
                session: org1CloudS,
                events: [makeMessageEvent(org1CloudS.id, "mc1", "组织一机密正文", 1)]
              }
            }
          }
        ],
        "org-2": [
          {
            id: "ws-org2",
            name: "组织二工作区",
            lastActiveSessionId: org2CloudS.id,
            sessions: [org2CloudS],
            groups: [],
            details: {
              [org2CloudS.id]: {
                session: org2CloudS,
                events: [makeMessageEvent(org2CloudS.id, "mc2", "组织二全新正文", 1)]
              }
            }
          }
        ]
      }
    });

    const bridge = createBrowserPlatformBridge({
      platform: "windows",
      isDesktop: true,
      runtimeMode: "local-daemon",
      supportsCloudSessions: true,
      defaultServerUrl: LOCAL_URL,
      localDaemonUrl: LOCAL_URL,
      defaultControlCenterUrl: CLOUD_URL,
      requireControlCenterAuth: true
    });
    await bridge.saveAuthSession?.({ controlCenterUrl: CLOUD_URL, refreshToken: "refresh-227" });
    await useHarnessStore.getState().bootstrapControlCenter(bridge);

    render(<WorkbenchLayout platformBridge={bridge} />);
    const sidebar = screen.getByLabelText("左侧导航栏");
    await waitFor(() => {
      expect(screen.getByText("本地一正文")).toBeTruthy();
    });

    // 重命名、置顶、删除会话后，切去云端再慢速切回本机：缓存立即反映写操作结果
    await act(async () => {
      await useHarnessStore.getState().renameSession(localS1.id, "已重命名本地标题");
      await useHarnessStore.getState().toggleSessionPin(localS1.id);
      await useHarnessStore.getState().deleteSession(localS2.id);
    });

    await act(async () => {
      await useHarnessStore.getState().switchExecutionMode("cloud");
    });
    await waitFor(() => {
      expect(screen.getByText("组织一机密正文")).toBeTruthy();
    });

    const slowLocalBack = createDeferred<void>();
    router.setLocalGate(slowLocalBack.promise);
    let localBackP!: Promise<void>;
    act(() => {
      localBackP = useHarnessStore.getState().switchExecutionMode("local-daemon");
    });
    expect(within(sidebar).getByText("已重命名本地标题")).toBeTruthy();
    expect(within(sidebar).queryByText("原本地标题")).toBeNull();
    expect(within(sidebar).queryByText("待删除本地会话")).toBeNull();
    await act(async () => {
      slowLocalBack.resolve();
      await localBackP;
    });

    // 切到云端并切换组织至 org-2：必须彻底清理 org-1 云端缓存且不闪现组织一会话
    await act(async () => {
      await useHarnessStore.getState().switchExecutionMode("cloud");
    });
    const org2Gate = createDeferred<void>();
    router.setCloudGate(org2Gate.promise);
    const switchOrgP = useHarnessStore.getState().switchOrganization("org-2");
    await waitFor(() => {
      expect(within(sidebar).queryByText("组织一绝密会话")).toBeNull();
      expect(screen.queryByText("组织一机密正文")).toBeNull();
      expect(within(sidebar).getByTestId("sidebar-sessions-skeleton")).toBeTruthy();
    });
    await act(async () => {
      org2Gate.resolve();
      await switchOrgP;
    });
    await waitFor(() => {
      expect(screen.getByText("组织二全新正文")).toBeTruthy();
    });

    // TTL 过期后（在切走前设为 0ms），切回本机走骨架而非过期缓存
    setSessionBucketCacheTtlMs(0);
    const expiredLocalGate = createDeferred<void>();
    router.setLocalGate(expiredLocalGate.promise);
    const expiredP = useHarnessStore.getState().switchExecutionMode("local-daemon");
    await waitFor(() => {
      expect(within(sidebar).getByTestId("sidebar-sessions-skeleton")).toBeTruthy();
    });
    await act(async () => {
      expiredLocalGate.resolve();
      await expiredP;
    });

    // 登出后清空所有内存分桶缓存
    setSessionBucketCacheTtlMs(DEFAULT_SESSION_BUCKET_CACHE_TTL_MS);
    await act(async () => {
      await useHarnessStore.getState().logoutFromControlCenter();
    });
    expect(
      getValidSessionBucketCache("local-daemon", { orgId: "org-2", userId: "user-1" })
    ).toBeNull();
    expect(
      getValidSessionBucketCache("cloud:org-2:user-1", { orgId: "org-2", userId: "user-1" })
    ).toBeNull();
  });

  it("后台刷新失败时保留已展示缓存并提供克制中文提示与重试（云端与本机），重试后无缝恢复最新内容", async () => {
    window.localStorage.clear();
    const localS = makeSummary({ id: "err-l1", title: "本机缓存会话" });
    const cloudS = makeSummary({ id: "err-c1", title: "云端缓存会话" });

    const cloudErrWs: MockBucketState = {
      id: "ws-err",
      name: "测试工作区",
      lastActiveSessionId: cloudS.id,
      sessions: [cloudS],
      groups: [],
      details: {
        [cloudS.id]: {
          session: cloudS,
          events: [makeMessageEvent(cloudS.id, "emc1", "云端缓存旧消息", 1)]
        }
      }
    };

    const router = setupMultiModeRouter({
      localSessions: [localS],
      localDetails: {
        [localS.id]: { session: localS, events: [makeMessageEvent(localS.id, "eml1", "本机缓存旧消息", 1)] }
      },
      workspacesByOrg: {
        "org-1": [cloudErrWs]
      }
    });

    const bridge = createBrowserPlatformBridge({
      platform: "windows",
      isDesktop: true,
      runtimeMode: "local-daemon",
      supportsCloudSessions: true,
      defaultServerUrl: LOCAL_URL,
      localDaemonUrl: LOCAL_URL,
      defaultControlCenterUrl: CLOUD_URL,
      requireControlCenterAuth: true
    });
    await bridge.saveAuthSession?.({ controlCenterUrl: CLOUD_URL, refreshToken: "refresh-227" });
    await useHarnessStore.getState().bootstrapControlCenter(bridge);

    render(<WorkbenchLayout platformBridge={bridge} />);
    const sidebar = screen.getByLabelText("左侧导航栏");
    await waitFor(() => {
      expect(screen.getByText("本机缓存旧消息")).toBeTruthy();
    });

    // 先加载云端以填入云端缓存，再切回本机
    await act(async () => {
      await useHarnessStore.getState().switchExecutionMode("cloud");
    });
    await waitFor(() => {
      expect(screen.getByText("云端缓存旧消息")).toBeTruthy();
    });
    await act(async () => {
      await useHarnessStore.getState().switchExecutionMode("local-daemon");
    });

    // 1. 云端后台 session.get 失败：保留缓存列表与缓存对话，显示克制错误条（不含「同步失败」），重试后更新
    cloudErrWs.details[cloudS.id] = {
      session: cloudS,
      events: [
        makeMessageEvent(cloudS.id, "emc1", "云端缓存旧消息", 1),
        makeMessageEvent(cloudS.id, "emc2", "云端重试后最新消息", 2)
      ]
    };
    router.setCloudFailure("session.get", "网关连接超时 (504)");
    await act(async () => {
      await useHarnessStore.getState().switchExecutionMode("cloud");
    });
    expect(within(sidebar).getByText("云端缓存会话")).toBeTruthy();
    expect(screen.getByText("云端缓存旧消息")).toBeTruthy();
    expect(screen.queryByTestId("chat-session-load-error")).toBeNull();
    const syncBanner = screen.getByTestId("session-sync-banner");
    expect(syncBanner.textContent).not.toContain("同步失败");

    router.setCloudFailure(null);
    await act(async () => {
      fireEvent.click(screen.getByTestId("sync-banner-retry-btn"));
    });
    await waitFor(() => {
      expect(screen.queryByTestId("session-sync-banner")).toBeNull();
      expect(screen.getByText("云端重试后最新消息")).toBeTruthy();
    });

    // 2. 本机后台 session.get 失败：保留缓存列表与对话，展示 cached-refresh-error-banner，点击重试刷新出最新内容
    router.localDetails[localS.id] = {
      session: localS,
      events: [
        makeMessageEvent(localS.id, "eml1", "本机缓存旧消息", 1),
        makeMessageEvent(localS.id, "eml2", "本机重试后最新消息", 2)
      ]
    };
    router.setLocalFailure("session.get", "守护进程查询超时");
    await act(async () => {
      await useHarnessStore.getState().switchExecutionMode("local-daemon");
    });
    expect(within(sidebar).getByText("本机缓存会话")).toBeTruthy();
    expect(screen.getByText("本机缓存旧消息")).toBeTruthy();
    expect(screen.queryByTestId("chat-session-load-error")).toBeNull();
    const cachedErrBanner = screen.getByTestId("cached-refresh-error-banner");
    expect(cachedErrBanner.textContent).toContain("未能获取最新对话，当前展示缓存内容");
    expect(cachedErrBanner.textContent).not.toContain("同步失败");

    router.setLocalFailure(null);
    await act(async () => {
      fireEvent.click(screen.getByTestId("cached-refresh-retry-btn"));
    });
    await waitFor(() => {
      expect(screen.queryByTestId("cached-refresh-error-banner")).toBeNull();
      expect(screen.getByText("本机重试后最新消息")).toBeTruthy();
    });
  });

  it("#181 CustomizeSkillsSection 支持新建、编辑已有技能、目录导入及非法输入中文拦截", async () => {
    let serverSkills: SkillSummary[] = [
      {
        id: "existing-helper",
        name: "existing-helper",
        description: "Existing project skill",
        path: "/skills/existing-helper/SKILL.md",
        scope: "project",
        enabled: true,
        tokensEstimate: 30
      }
    ];
    const skillContents = new Map<string, string>([
      ["existing-helper", "---\nname: existing-helper\ndescription: Existing project skill\n---\n\n# Existing V1"]
    ]);

    const call = vi.fn(async (method: string, params?: unknown) => {
      if (method === "skills.list") return serverSkills;
      if (method === "skills.read") {
        const p = params as { id?: string };
        const id = p.id ?? "existing-helper";
        return {
          id,
          path: `/skills/${id}/SKILL.md`,
          content: skillContents.get(id) ?? ""
        };
      }
      if (method === "skills.write") {
        const p = params as { id: string; scope: "project" | "global"; content: string; mode?: "create" | "edit" };
        skillContents.set(p.id, p.content);
        const next: SkillSummary = {
          id: p.id,
          name: p.id,
          description: p.mode === "edit" ? "Updated helper desc" : "Created skill desc",
          path: `/skills/${p.id}/SKILL.md`,
          scope: p.scope,
          enabled: true,
          tokensEstimate: Math.ceil(p.content.length / 4)
        };
        serverSkills = serverSkills.some((s) => s.id === p.id)
          ? serverSkills.map((s) => (s.id === p.id ? next : s))
          : [...serverSkills, next];
        return next;
      }
      if (method === "skills.import") {
        const p = params as {
          id: string;
          scope: "project" | "global";
          files: Array<{ relativePath: string; content: string }>;
        };
        const manifest = p.files.find((f) => f.relativePath === "SKILL.md");
        if (!manifest) throw new Error("导入的技能目录缺少顶层 SKILL.md 文件。");
        skillContents.set(p.id, manifest.content);
        const imported: SkillSummary = {
          id: p.id,
          name: p.id,
          description: "Imported folder skill",
          path: `/skills/${p.id}/SKILL.md`,
          scope: p.scope,
          enabled: true,
          tokensEstimate: Math.ceil(manifest.content.length / 4)
        };
        serverSkills = [...serverSkills, imported];
        return imported;
      }
      if (method === "session.get") {
        return {
          context: {
            modelId: "gpt-4.1",
            contextWindow: 128_000,
            totalTokens: 1000,
            usedPercent: 1,
            autocompactTriggerPercent: 85,
            autocompactAtTokens: 108_800,
            categories: [],
            skillsList: serverSkills.map((s) => ({
              id: s.id,
              name: s.name,
              source: s.path,
              tokens: s.tokensEstimate
            }))
          }
        };
      }
      return undefined;
    });

    useHarnessStore.setState({
      client: { call } as never,
      activeSessionId: "sess-181",
      customizeModalOpen: true,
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
      skills: serverSkills,
      memories: []
    });

    render(<CustomizeModal />);

    // 1. 新建技能：先测试非法标识直接前端报错不发 RPC，再正常创建全局技能
    fireEvent.click(screen.getByRole("button", { name: "新建技能" }));
    const idInput = screen.getByLabelText("技能标识");
    fireEvent.change(idInput, { target: { value: "../bad-id" } });
    fireEvent.click(screen.getByRole("button", { name: "创建技能" }));
    expect((await screen.findByRole("alert")).textContent).toContain("路径穿越");
    expect(call).not.toHaveBeenCalledWith("skills.write", expect.anything());

    fireEvent.click(screen.getByRole("button", { name: "全局" }));
    fireEvent.change(idInput, { target: { value: "ui-global-skill" } });
    fireEvent.change(screen.getByLabelText("新建技能 SKILL.md 编辑器"), {
      target: { value: "---\nname: ui-global-skill\ndescription: UI Created Global\n---\n\n# Global UI" }
    });
    fireEvent.click(screen.getByRole("button", { name: "创建技能" }));
    await waitFor(() => {
      expect(call).toHaveBeenCalledWith("skills.write", {
        id: "ui-global-skill",
        scope: "global",
        content: "---\nname: ui-global-skill\ndescription: UI Created Global\n---\n\n# Global UI",
        mode: "create"
      });
      expect(screen.getByTestId("skill-item-ui-global-skill")).toBeTruthy();
      expect(screen.getByRole("status").textContent).toContain("已创建技能「ui-global-skill」");
    });

    // 2. 编辑已有技能并保存，随后在预览中确认内容已更新
    fireEvent.click(screen.getByRole("button", { name: "编辑 existing-helper 的 SKILL.md" }));
    const editTextarea = (await screen.findByLabelText("编辑 existing-helper 的 SKILL.md 内容")) as HTMLTextAreaElement;
    fireEvent.change(editTextarea, {
      target: { value: "---\nname: existing-helper\ndescription: Updated helper desc\n---\n\n# Existing V2 Updated" }
    });
    fireEvent.click(screen.getByRole("button", { name: "保存技能" }));
    await waitFor(() => {
      expect(call).toHaveBeenCalledWith("skills.write", {
        id: "existing-helper",
        scope: "project",
        content: "---\nname: existing-helper\ndescription: Updated helper desc\n---\n\n# Existing V2 Updated",
        mode: "edit"
      });
      expect(screen.getByRole("status").textContent).toContain("已保存技能「existing-helper」");
    });

    // 3. 本地目录导入：缺 SKILL.md 时中文提示拦截，含 SKILL.md 时成功导入
    fireEvent.click(screen.getByRole("button", { name: "导入技能" }));
    const fileInput = screen.getByLabelText("选择要导入的技能目录") as HTMLInputElement;
    const makeFakeDirFile = (relPath: string, textBody: string) =>
      ({
        name: relPath.split("/").pop() || "file",
        webkitRelativePath: relPath,
        text: async () => textBody
      }) as unknown as File;

    await act(async () => {
      fireEvent.change(fileInput, {
        target: { files: [makeFakeDirFile("bad-folder/README.md", "missing manifest")] }
      });
    });
    expect((await screen.findByRole("alert")).textContent).toContain("缺少顶层 SKILL.md");

    await act(async () => {
      fireEvent.change(fileInput, {
        target: {
          files: [
            makeFakeDirFile("imported-ui-skill/SKILL.md", "---\ndescription: UI Imported\n---\n\n# Imported"),
            makeFakeDirFile("imported-ui-skill/notes/extra.md", "extra")
          ]
        }
      });
    });
    fireEvent.click(screen.getByRole("button", { name: "确认导入" }));
    await waitFor(() => {
      expect(call).toHaveBeenCalledWith("skills.import", {
        id: "imported-ui-skill",
        scope: "project",
        files: [
          { relativePath: "SKILL.md", content: "---\ndescription: UI Imported\n---\n\n# Imported" },
          { relativePath: "notes/extra.md", content: "extra" }
        ],
        overwrite: false
      });
      expect(screen.getByTestId("skill-item-imported-ui-skill")).toBeTruthy();
      expect(screen.getByRole("status").textContent).toContain("已导入技能「imported-ui-skill」");
    });
  });
});
