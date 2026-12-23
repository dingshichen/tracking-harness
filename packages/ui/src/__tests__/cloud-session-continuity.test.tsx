// @vitest-environment happy-dom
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
  beforeEach,
  describe,
  expect,
  it,
  vi
} from "vitest";
import type { HarnessSettings, SessionSummary } from "@tracking-harness/protocol";
import { createBrowserPlatformBridge } from "../bridge/platform-bridge.js";
import { WorkbenchLayout } from "../components/WorkbenchLayout.js";
import { useHarnessStore } from "../store/useHarnessStore.js";
import { ControlCenterClient } from "../client/control-center-client.js";
import { HarnessRpcClient } from "../client/harness-client.js";
import { buildSessionRowTooltip, formatSessionSyncStatusLabel, resolveSessionSyncMeta } from "../utils/cloud-session-sync.js";
import { formatSessionTitleForDisplay } from "../utils/labels.js";
import { readScopedActiveSessionId } from "../utils/preferences.js";
import { REAL_FETCH, registerUiWorkbenchHooks } from "./helpers/ui-test-helpers.js";

registerUiWorkbenchHooks();

describe("云端会话跨设备续用、深链与 Desktop 云端入口 (#169)", () => {
  const realClient = useHarnessStore.getState().client;
  const realControlCenterClient = useHarnessStore.getState().controlCenterClient;
  const realInit = useHarnessStore.getState().init;
  const realBootstrapControlCenter = useHarnessStore.getState().bootstrapControlCenter;
  const realSelectSession = useHarnessStore.getState().selectSession;
  const realRefreshControlCenterData = useHarnessStore.getState().refreshControlCenterData;
  const realSyncLocalDaemonRuntimeContext =
    useHarnessStore.getState().syncLocalDaemonRuntimeContext;

  const setTestBrowserUrl = (nextUrl: string) => {
    const win = window as unknown as { happyDOM?: { setURL?: (url: string) => void } };
    if (typeof win.happyDOM?.setURL === "function") {
      win.happyDOM.setURL(nextUrl);
      return;
    }
    window.history.replaceState({}, "", nextUrl);
  };

  const resetCloudTestState = () => {
    cleanup();
    window.localStorage.clear();
    setTestBrowserUrl("http://127.0.0.1:17723/");
    globalThis.fetch = REAL_FETCH;
    window.fetch = REAL_FETCH;
    useHarnessStore.setState({
      client: realClient,
      controlCenterClient: realControlCenterClient,
      platformBridge: null,
      authStatus: "checking",
      authError: null,
      executionMode: "cloud",
      switchingExecutionMode: false,
      deepLinkError: null,
      currentUser: null,
      activeOrg: null,
      orgRole: null,
      organizations: [],
      workspaces: [],
      activeWorkspaceId: null,
      sessions: [],
      activeSessionId: null,
      activeSessionStatus: "idle",
      messages: [],
      artifacts: [],
      todos: [],
      diffs: [],
      pendingInterrupt: null,
      connected: false,
      connectionError: null,
      environment: null,
      init: realInit,
      bootstrapControlCenter: realBootstrapControlCenter,
      selectSession: realSelectSession,
      refreshControlCenterData: realRefreshControlCenterData,
      syncLocalDaemonRuntimeContext: realSyncLocalDaemonRuntimeContext
    });
  };

  beforeEach(() => {
    resetCloudTestState();
  });

  afterEach(() => {
    resetCloudTestState();
    vi.restoreAllMocks();
  });

  function createSessionSummary(overrides: Partial<SessionSummary>): SessionSummary {
    const now = new Date().toISOString();
    return {
      id: "sess-default",
      title: "会话",
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "/workspace",
      lastSeq: 1,
      createdAt: now,
      updatedAt: now,
      ...overrides
    };
  }

  function installCloudFetchRouter(params: {
    cloudUrl: string;
    localUrl?: string;
    workspaces: Array<{
      id: string;
      name: string;
      lastActiveSessionId?: string | null;
      sessions: SessionSummary[];
      details: Record<string, { detail: unknown }>;
    }>;
    deniedWorkspaceIds?: string[];
    deniedSessionIds?: string[];
    localSessions?: SessionSummary[];
    localDetails?: Record<string, { detail: unknown }>;
    onPreferencePatch?: (workspaceId: string, lastActiveSessionId: string | null) => void;
  }) {
    const localSessions = params.localSessions ?? [];
    const localDetails = params.localDetails ?? {};

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.href
            : input.url;

      if (url.startsWith(`${params.cloudUrl}/api/me/workspaces`) && (!init?.method || init.method === "GET")) {
        return new Response(
          JSON.stringify(
            params.workspaces.map((ws) => ({
              id: ws.id,
              orgId: "org-1",
              ownerUserId: "user-1",
              name: ws.name,
              status: "active",
              sandboxStatus: "running",
              lastActiveSessionId: ws.lastActiveSessionId ?? null,
              createdAt: new Date().toISOString(),
              updatedAt: new Date().toISOString()
            }))
          ),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }

      const prefMatch = url.match(/\/api\/me\/workspaces\/([^/]+)\/preferences$/);
      if (prefMatch && init?.method === "PATCH") {
        const wsId = decodeURIComponent(prefMatch[1]!);
        const body = JSON.parse(String(init.body || "{}")) as { lastActiveSessionId: string | null };
        const ws = params.workspaces.find((item) => item.id === wsId);
        if (!ws) {
          return new Response(JSON.stringify({ error: "工作区不存在" }), { status: 404 });
        }
        ws.lastActiveSessionId = body.lastActiveSessionId;
        params.onPreferencePatch?.(wsId, body.lastActiveSessionId);
        return new Response(
          JSON.stringify({
            id: ws.id,
            orgId: "org-1",
            ownerUserId: "user-1",
            name: ws.name,
            status: "active",
            sandboxStatus: "running",
            lastActiveSessionId: ws.lastActiveSessionId,
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString()
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }

      if (url.endsWith("/api/me/cloud-preferences")) {
        if (init?.method === "PATCH") {
          const body = JSON.parse(String(init.body || "{}")) as { lastActiveSessionId: string | null };
          const targetWs = params.workspaces[0];
          if (targetWs) {
            targetWs.lastActiveSessionId = body.lastActiveSessionId;
          }
          params.onPreferencePatch?.(targetWs?.id ?? "cloud", body.lastActiveSessionId);
          return new Response(
            JSON.stringify({
              lastActiveSessionId: body.lastActiveSessionId,
              updatedAt: new Date().toISOString()
            }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          );
        }
        const activeId =
          params.workspaces.find((w) => w.lastActiveSessionId)?.lastActiveSessionId ?? null;
        return new Response(
          JSON.stringify({
            lastActiveSessionId: activeId,
            updatedAt: new Date().toISOString()
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }

      if (url.includes("/api/me/cloud-sessions/resolve")) {
        const parsedUrl = new URL(url);
        const targetSid = parsedUrl.searchParams.get("sessionId") ?? "";
        const targetWsId = parsedUrl.searchParams.get("workspaceId");
        if ((targetWsId && params.deniedWorkspaceIds?.includes(targetWsId)) || params.deniedSessionIds?.includes(targetSid)) {
          return new Response(JSON.stringify({ error: "会话不存在或当前账号无权访问。" }), {
            status: 403,
            headers: { "Content-Type": "application/json" }
          });
        }
        const candidates = targetWsId
          ? params.workspaces.filter((w) => w.id === targetWsId)
          : params.workspaces;
        for (const ws of candidates) {
          const hit = ws.sessions.find((s) => s.id === targetSid);
          if (hit) {
            return new Response(
              JSON.stringify({
                workspaceId: ws.id,
                workspaceName: ws.name,
                sessionId: hit.id,
                title: hit.title,
                status: hit.status
              }),
              { status: 200, headers: { "Content-Type": "application/json" } }
            );
          }
        }
        return new Response(JSON.stringify({ error: "会话不存在或当前账号无权访问。" }), {
          status: 404,
          headers: { "Content-Type": "application/json" }
        });
      }

      if (url.startsWith(`${params.cloudUrl}/api/me/catalog`)) {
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

      if (url.startsWith(`${params.cloudUrl}/api/me/runtime-context`)) {
        return new Response(
          JSON.stringify({
            managed: true,
            allowLocalCustomProviders: true,
            llmGatewayBaseUrl: `${params.cloudUrl}/llm`,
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

      if (url.startsWith(`${params.cloudUrl}/api/auth/me`)) {
        return new Response(
          JSON.stringify({
            user: {
              id: "user-1",
              email: "alice@example.com",
              displayName: "Alice",
              platformRole: "user",
              status: "active",
              createdAt: new Date().toISOString()
            },
            activeOrg: {
              id: "org-1",
              slug: "acme",
              name: "Acme",
              status: "active",
              defaultPermissionMode: "auto",
              allowedPermissionModes: ["manual", "plan", "accept_edits", "auto"],
              maxSandboxes: 5,
              maxRunningSandboxes: 5,
              sandboxImage: "img",
              systemInstructionsPrefix: "",
              createdAt: new Date().toISOString(),
              updatedAt: new Date().toISOString()
            },
            orgRole: "member",
            organizations: [],
            currentSessionId: "auth-sess-169"
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }

      if (url.startsWith(`${params.cloudUrl}/api/auth/ws-ticket`)) {
        return new Response(
          JSON.stringify({ ticket: "vnc-ticket-169", expiresAt: new Date().toISOString() }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }

      if (url.startsWith(`${params.cloudUrl}/api/`)) {
        return new Response(JSON.stringify({}), { status: 200 });
      }

      if (params.localUrl && url.startsWith(`${params.localUrl}/internal/runtime-context`)) {
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }

      if (url.endsWith("/rpc")) {
        const body = JSON.parse(String(init?.body || "{}")) as {
          id: unknown;
          method: string;
          params?: Record<string, unknown>;
        };
        const isLocal = Boolean(params.localUrl && url.startsWith(params.localUrl));
        const hdrs = new Headers(init?.headers);
        const wsId = hdrs.get("x-workspace-id") ?? params.workspaces[0]?.id;
        const ws = params.workspaces.find((w) => w.id === wsId) ?? params.workspaces[0]!;
        const allowedCloudWorkspaces = params.workspaces.filter(
          (item) => !params.deniedWorkspaceIds?.includes(item.id)
        );
        const cloudSessions = hdrs.get("x-workspace-id")
          ? ws.sessions
          : allowedCloudWorkspaces.flatMap((item) => item.sessions);
        const cloudDetails = hdrs.get("x-workspace-id")
          ? ws.details
          : Object.assign({}, ...allowedCloudWorkspaces.map((item) => item.details));
        const sessions = isLocal ? localSessions : cloudSessions;
        const details = isLocal ? localDetails : cloudDetails;

        let result: unknown = {};
        switch (body.method) {
          case "session.list":
            result = sessions;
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
            result = found.detail;
            break;
          }
          case "sessionGroup.list":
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
                  sandboxId: "sb-169",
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
    window.fetch = globalThis.fetch;
  }

  it("新设备空 localStorage 登录依据服务端 lastActiveSessionId 恢复会话并同步运行/挂起态", async () => {
    window.localStorage.clear();
    const cloudUrl = "http://127.0.0.1:17721";
    const sFirst = createSessionSummary({ id: "sess-first", title: "列表中首条会话" });
    const sTarget = createSessionSummary({
      id: "sess-takeover",
      title: "跨设备接管会话",
      status: "awaiting_takeover"
    });
    const patched: Array<{ wsId: string; sessionId: string | null }> = [];

    installCloudFetchRouter({
      cloudUrl,
      workspaces: [
        {
          id: "ws-cloud-1",
          name: "研发云工作区",
          lastActiveSessionId: sTarget.id,
          sessions: [sFirst, sTarget],
          details: {
            [sFirst.id]: {
              detail: {
                session: sFirst,
                events: [],
                todos: [],
                diffs: [],
                artifacts: []
              }
            },
            [sTarget.id]: {
              detail: {
                session: sTarget,
                events: [
                  {
                    seq: 1,
                    sessionId: sTarget.id,
                    runId: "run-1",
                    timestamp: new Date().toISOString(),
                    event: { type: "message.user", messageId: "u1", content: "登录校验门户" }
                  },
                  {
                    seq: 2,
                    sessionId: sTarget.id,
                    runId: "run-1",
                    timestamp: new Date().toISOString(),
                    event: {
                      type: "session.status",
                      status: "awaiting_takeover",
                      reason: "需要登录"
                    }
                  },
                  {
                    seq: 3,
                    sessionId: sTarget.id,
                    runId: "run-1",
                    timestamp: new Date().toISOString(),
                    event: {
                      type: "takeover.requested",
                      interruptId: "int-takeover-169",
                      reason: "login",
                      url: "https://portal.example.com/login",
                      vncUrl: "ws://127.0.0.1:17721/vnc/ws-cloud-1",
                      message: "请完成页面登录"
                    }
                  }
                ],
                todos: [],
                diffs: [],
                artifacts: [
                  {
                    artifactId: "art-169",
                    title: "Handoff Note",
                    kind: "markdown",
                    content: "# Handoff"
                  }
                ]
              }
            }
          }
        }
      ],
      onPreferencePatch: (wsId, sessionId) => patched.push({ wsId, sessionId })
    });

    const ccClient = new ControlCenterClient(cloudUrl);
    ccClient.setTokens("access-169", "refresh-169");
    vi.spyOn(ccClient, "refreshWithToken").mockResolvedValue({
      accessToken: "access-169",
      refreshToken: "refresh-169",
      expiresInSec: 900,
      user: {
        id: "user-1",
        email: "alice@example.com",
        displayName: "Alice",
        platformRole: "user",
        status: "active",
        createdAt: new Date().toISOString()
      },
      activeOrg: {
        id: "org-1",
        slug: "acme",
        name: "Acme",
        status: "active",
        defaultPermissionMode: "auto",
        allowedPermissionModes: ["manual", "plan", "accept_edits", "auto"],
        maxSandboxes: 5,
        maxRunningSandboxes: 5,
        maxRunningSessionSpaces: 5,
        maxRetainedSessionSpaces: 10,
        sessionSpaceRetentionDays: 30,
        sandboxImage: "img",
        systemInstructionsPrefix: "",
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString()
      },
      orgRole: "member",
      organizations: []
    });

    useHarnessStore.setState({ controlCenterClient: ccClient });

    const bridge = createBrowserPlatformBridge({
      platform: "web",
      isDesktop: false,
      runtimeMode: "cloud",
      defaultServerUrl: cloudUrl,
      defaultControlCenterUrl: cloudUrl,
      requireControlCenterAuth: true
    });
    await bridge.saveAuthSession?.({ controlCenterUrl: cloudUrl, refreshToken: "refresh-169" });

    await useHarnessStore.getState().bootstrapControlCenter(bridge);

    const st = useHarnessStore.getState();
    expect(st.authStatus).toBe("authenticated");
    expect(st.activeSessionId).toBe(sTarget.id);
    expect(st.activeSessionStatus).toBe("awaiting_takeover");
    expect(st.pendingInterrupt?.kind).toBe("takeover");
    expect(st.artifacts).toHaveLength(1);
    await waitFor(() => {
      const latest = useHarnessStore.getState();
      expect(
        latest.pendingInterrupt?.kind === "takeover" ? latest.pendingInterrupt.vncUrl : ""
      ).toContain("ticket=vnc-ticket-169");
    });

    // 切换到另一会话时主动回写服务端偏好
    await useHarnessStore.getState().selectSession(sFirst.id, true);
    expect(patched.some((p) => p.wsId === "ws-cloud-1" && p.sessionId === sFirst.id)).toBe(true);
  });

  it("支持 ?session= 深链直达云端运行/挂起态，并在越权或无效 ID 时展示中文错误横幅", async () => {
    const cloudUrl = "http://127.0.0.1:17721";
    const sRunning = createSessionSummary({
      id: "sess-running-169",
      title: "运行中深链会话",
      status: "running"
    });
    const sClarify = createSessionSummary({
      id: "sess-clarify-169",
      title: "澄清深链会话",
      status: "awaiting_clarification"
    });

    installCloudFetchRouter({
      cloudUrl,
      workspaces: [
        {
          id: "ws-default",
          name: "默认工作区",
          lastActiveSessionId: null,
          sessions: [],
          details: {}
        },
        {
          id: "ws-target",
          name: "专项工作区",
          lastActiveSessionId: null,
          sessions: [sRunning, sClarify],
          details: {
            [sRunning.id]: {
              detail: {
                session: sRunning,
                events: [
                  {
                    seq: 1,
                    sessionId: sRunning.id,
                    runId: "run-r",
                    timestamp: new Date().toISOString(),
                    event: { type: "message.user", messageId: "u1", content: "Run task" }
                  },
                  {
                    seq: 2,
                    sessionId: sRunning.id,
                    runId: "run-r",
                    timestamp: new Date().toISOString(),
                    event: { type: "session.status", status: "running" }
                  }
                ],
                todos: [],
                diffs: [],
                artifacts: []
              }
            },
            [sClarify.id]: {
              detail: {
                session: sClarify,
                events: [
                  {
                    seq: 1,
                    sessionId: sClarify.id,
                    runId: "run-c",
                    timestamp: new Date().toISOString(),
                    event: { type: "message.user", messageId: "u1", content: "Clarify me" }
                  },
                  {
                    seq: 2,
                    sessionId: sClarify.id,
                    runId: "run-c",
                    timestamp: new Date().toISOString(),
                    event: {
                      type: "session.status",
                      status: "awaiting_clarification",
                      reason: "Clarify scope"
                    }
                  },
                  {
                    seq: 3,
                    sessionId: sClarify.id,
                    runId: "run-c",
                    timestamp: new Date().toISOString(),
                    event: {
                      type: "clarification.requested",
                      interruptId: "int-clarify-169",
                      title: "Clarify task scope",
                      questions: [
                        { id: "q1", label: "Target", options: ["Web", "Desktop"], allowCustom: false }
                      ]
                    }
                  }
                ],
                todos: [],
                diffs: [],
                artifacts: []
              }
            }
          }
        }
      ]
    });

    const ccClient = new ControlCenterClient(cloudUrl);
    ccClient.setTokens("access-169", "refresh-169");
    vi.spyOn(ccClient, "refreshWithToken").mockResolvedValue({
      accessToken: "access-169",
      refreshToken: "refresh-169",
      expiresInSec: 900,
      user: {
        id: "user-1",
        email: "alice@example.com",
        displayName: "Alice",
        platformRole: "user",
        status: "active",
        createdAt: new Date().toISOString()
      },
      activeOrg: {
        id: "org-1",
        slug: "acme",
        name: "Acme",
        status: "active",
        defaultPermissionMode: "auto",
        allowedPermissionModes: ["manual", "plan", "accept_edits", "auto"],
        maxSandboxes: 5,
        maxRunningSandboxes: 5,
        maxRunningSessionSpaces: 5,
        maxRetainedSessionSpaces: 10,
        sessionSpaceRetentionDays: 30,
        sandboxImage: "img",
        systemInstructionsPrefix: "",
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString()
      },
      orgRole: "member",
      organizations: []
    });

    useHarnessStore.setState({ controlCenterClient: ccClient });
    const bridge = createBrowserPlatformBridge({
      platform: "web",
      isDesktop: false,
      runtimeMode: "cloud",
      defaultServerUrl: cloudUrl,
      defaultControlCenterUrl: cloudUrl,
      requireControlCenterAuth: true
    });
    await bridge.saveAuthSession?.({ controlCenterUrl: cloudUrl, refreshToken: "refresh-169" });

    setTestBrowserUrl(`http://127.0.0.1:17723/?session=${sClarify.id}`);
    await useHarnessStore.getState().bootstrapControlCenter(bridge);

    let st = useHarnessStore.getState();
    expect(st.activeWorkspaceId).toBeNull();
    expect(st.activeSessionId).toBe(sClarify.id);
    expect(st.activeSessionStatus).toBe("awaiting_clarification");
    expect(st.pendingInterrupt?.kind).toBe("clarification");

    // 深链切至 running 会话
    const okRunning = await useHarnessStore
      .getState()
      .openCloudSessionDeepLink(sRunning.id, "ws-target");
    expect(okRunning).toBe(true);
    st = useHarnessStore.getState();
    expect(st.activeSessionId).toBe(sRunning.id);
    expect(st.activeSessionStatus).toBe("running");

    // 无效深链触发中文错误横幅而不崩溃
    const okInvalid = await useHarnessStore
      .getState()
      .openCloudSessionDeepLink("missing-session-169");
    expect(okInvalid).toBe(false);

    render(<WorkbenchLayout platformBridge={bridge} />);
    const banner = await screen.findByTestId("session-deeplink-error");
    expect(banner.textContent).toContain("会话不存在或当前账号无权访问");
    fireEvent.click(screen.getByRole("button", { name: "关闭提示" }));
    expect(screen.queryByTestId("session-deeplink-error")).toBeNull();
  });

  it("Desktop 端展示「本机 | 云端」会话来源切换器，切换后列表与身份严格隔离互不覆盖", async () => {
    window.localStorage.clear();
    const cloudUrl = "http://127.0.0.1:17721";
    const localUrl = "http://127.0.0.1:14310";
    const localS1 = createSessionSummary({
      id: "local-s1",
      title: "本机代码调试",
      workspaceRoot: "D:/local-repo"
    });
    const cloudS1 = createSessionSummary({
      id: "cloud-s1",
      title: "云端同步会话",
      workspaceRoot: "/workspace"
    });

    installCloudFetchRouter({
      cloudUrl,
      localUrl,
      localSessions: [localS1],
      localDetails: {
        [localS1.id]: {
          detail: {
            session: localS1,
            events: [],
            todos: [],
            diffs: [],
            artifacts: [],
            environment: {
              hostLabel: "This computer",
              mode: "local",
              platform: "win32",
              workspaceRoots: ["D:/local-repo"],
              activeRoot: "D:/local-repo"
            }
          }
        }
      },
      workspaces: [
        {
          id: "ws-desktop-cloud",
          name: "云端开发沙箱",
          lastActiveSessionId: cloudS1.id,
          sessions: [cloudS1],
          details: {
            [cloudS1.id]: {
              detail: {
                session: cloudS1,
                events: [],
                todos: [],
                diffs: [],
                artifacts: [],
                environment: {
                  hostLabel: "Cloud Sandbox",
                  mode: "sandbox",
                  platform: "linux",
                  sandboxId: "sb-169",
                  workspaceRoots: ["/workspace"],
                  activeRoot: "/workspace"
                }
              }
            }
          }
        }
      ]
    });

    const ccClient = new ControlCenterClient(cloudUrl);
    ccClient.setTokens("access-desk", "refresh-desk");
    vi.spyOn(ccClient, "refreshWithToken").mockResolvedValue({
      accessToken: "access-desk",
      refreshToken: "refresh-desk",
      expiresInSec: 900,
      user: {
        id: "user-1",
        email: "alice@example.com",
        displayName: "Alice",
        platformRole: "user",
        status: "active",
        createdAt: new Date().toISOString()
      },
      activeOrg: {
        id: "org-1",
        slug: "acme",
        name: "Acme",
        status: "active",
        defaultPermissionMode: "auto",
        allowedPermissionModes: ["manual", "plan", "accept_edits", "auto"],
        maxSandboxes: 5,
        maxRunningSandboxes: 5,
        maxRunningSessionSpaces: 5,
        maxRetainedSessionSpaces: 10,
        sessionSpaceRetentionDays: 30,
        sandboxImage: "img",
        systemInstructionsPrefix: "",
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString()
      },
      orgRole: "member",
      organizations: []
    });

    useHarnessStore.setState({ controlCenterClient: ccClient });
    const bridge = createBrowserPlatformBridge({
      platform: "windows",
      isDesktop: true,
      runtimeMode: "local-daemon",
      supportsCloudSessions: true,
      defaultServerUrl: localUrl,
      localDaemonUrl: localUrl,
      defaultControlCenterUrl: cloudUrl,
      requireControlCenterAuth: true
    });
    await bridge.saveAuthSession?.({ controlCenterUrl: cloudUrl, refreshToken: "refresh-desk" });

    await useHarnessStore.getState().bootstrapControlCenter(bridge);
    expect(useHarnessStore.getState().executionMode).toBe("local-daemon");
    expect(useHarnessStore.getState().activeSessionId).toBe(localS1.id);

    render(<WorkbenchLayout platformBridge={bridge} />);

    // Desktop 合并视图不再展示「本机 | 云端」Tab，而是将本机与云端会话同时按时间展示（云端会话带云朵图标）
    const leftSidebar = screen.getByLabelText("左侧导航栏");
    expect(within(leftSidebar).queryByTestId("desktop-session-source-switch")).toBeNull();
    expect(screen.getByTestId("environment-host-label").textContent).toBe("本机");
    expect(within(leftSidebar).getByText("本机代码调试")).toBeTruthy();
    expect(within(leftSidebar).getByText("云端同步会话")).toBeTruthy();
    expect(within(leftSidebar).getByTestId(`session-cloud-icon-${cloudS1.id}`)).toBeTruthy();
    expect(within(leftSidebar).queryByTestId(`session-cloud-icon-${localS1.id}`)).toBeNull();

    // 点击云端会话平滑切到云端环境，侧边栏仍完整保留本机与云端两类会话
    fireEvent.click(within(leftSidebar).getByText("云端同步会话"));
    await waitFor(() => {
      expect(useHarnessStore.getState().executionMode).toBe("cloud");
      expect(useHarnessStore.getState().activeSessionId).toBe(cloudS1.id);
    });
    expect(within(leftSidebar).queryByTestId("desktop-cloud-workspace-bar")).toBeNull();
    expect(screen.getByTestId("environment-host-label").textContent).toBe("云端沙箱");
    expect(within(leftSidebar).getByText("云端同步会话")).toBeTruthy();
    expect(within(leftSidebar).getByText("本机代码调试")).toBeTruthy();

    // 再次点击本机会话平滑切回本机环境
    fireEvent.click(within(leftSidebar).getByText("本机代码调试"));
    await waitFor(() => {
      expect(useHarnessStore.getState().executionMode).toBe("local-daemon");
      expect(useHarnessStore.getState().activeSessionId).toBe(localS1.id);
    });
    expect(screen.getByTestId("environment-host-label").textContent).toBe("本机");
    expect(within(leftSidebar).getByText("本机代码调试")).toBeTruthy();
    expect(within(leftSidebar).getByText("云端同步会话")).toBeTruthy();
  });

  describe("#172 云端会话跨设备续用、深链越权与桌面列表隔离回归", () => {
    it("空 localStorage 登录后仅通过侧栏会话列表点击打开历史、运行与各类挂起会话并完整还原状态", async () => {
      window.localStorage.clear();
      const cloudUrl = "http://127.0.0.1:17721";
      const sLatest = createSessionSummary({ id: "sess-172-latest", title: "设备A最新会话" });
      const sHistory = createSessionSummary({ id: "sess-172-history", title: "历史含产物会话" });
      const sApproval = createSessionSummary({
        id: "sess-172-approval",
        title: "审批挂起会话",
        status: "awaiting_approval"
      });
      const sClarify = createSessionSummary({
        id: "sess-172-clarify",
        title: "澄清挂起会话",
        status: "awaiting_clarification"
      });
      const sTakeover = createSessionSummary({
        id: "sess-172-takeover",
        title: "接管挂起会话",
        status: "awaiting_takeover"
      });
      const sRunning = createSessionSummary({
        id: "sess-172-running",
        title: "运行中远控会话",
        status: "running",
        control: {
          controllerClientId: "device-a-172",
          controllerDeviceLabel: "设备 A",
          controlledAt: new Date().toISOString(),
          controlEpoch: 1,
          allowRemoteControl: true
        }
      });

      const now = new Date().toISOString();
      installCloudFetchRouter({
        cloudUrl,
        workspaces: [
          {
            id: "ws-172-main",
            name: "研发主工作区",
            lastActiveSessionId: sLatest.id,
            sessions: [sLatest, sHistory, sApproval, sClarify, sTakeover, sRunning],
            details: {
              [sLatest.id]: {
                detail: { session: sLatest, events: [], todos: [], diffs: [], artifacts: [] }
              },
              [sHistory.id]: {
                detail: {
                  session: sHistory,
                  events: [
                    {
                      seq: 1,
                      sessionId: sHistory.id,
                      runId: "run-h",
                      timestamp: now,
                      event: { type: "message.user", messageId: "u-h", content: "CrossDeviceHistory172" }
                    },
                    {
                      seq: 2,
                      sessionId: sHistory.id,
                      runId: "run-h",
                      timestamp: now,
                      event: {
                        type: "message.completed",
                        messageId: "a-h",
                        content: "CrossDeviceAssistantDone172"
                      }
                    }
                  ],
                  todos: [],
                  diffs: [],
                  artifacts: [
                    {
                      artifactId: "art-172",
                      title: "HandoffArtifact172",
                      kind: "markdown",
                      content: "# 172"
                    }
                  ]
                }
              },
              [sApproval.id]: {
                detail: {
                  session: sApproval,
                  events: [
                    {
                      seq: 1,
                      sessionId: sApproval.id,
                      runId: "run-a",
                      timestamp: now,
                      event: { type: "message.user", messageId: "u-a", content: "Run write" }
                    },
                    {
                      seq: 2,
                      sessionId: sApproval.id,
                      runId: "run-a",
                      timestamp: now,
                      event: {
                        type: "session.status",
                        status: "awaiting_approval",
                        reason: "Approval required"
                      }
                    },
                    {
                      seq: 3,
                      sessionId: sApproval.id,
                      runId: "run-a",
                      timestamp: now,
                      event: {
                        type: "approval.requested",
                        interruptId: "int-app-172",
                        toolName: "write_file",
                        args: { file_path: "/guarded.txt" },
                        description: "需要审批写文件",
                        allowedDecisions: ["approve", "edit", "reject"]
                      }
                    }
                  ],
                  todos: [],
                  diffs: [],
                  artifacts: []
                }
              },
              [sClarify.id]: {
                detail: {
                  session: sClarify,
                  events: [
                    {
                      seq: 1,
                      sessionId: sClarify.id,
                      runId: "run-c",
                      timestamp: now,
                      event: { type: "message.user", messageId: "u-c", content: "Need clarify" }
                    },
                    {
                      seq: 2,
                      sessionId: sClarify.id,
                      runId: "run-c",
                      timestamp: now,
                      event: {
                        type: "session.status",
                        status: "awaiting_clarification",
                        reason: "Clarify scope"
                      }
                    },
                    {
                      seq: 3,
                      sessionId: sClarify.id,
                      runId: "run-c",
                      timestamp: now,
                      event: {
                        type: "clarification.requested",
                        interruptId: "int-cla-172",
                        title: "Clarify172Title",
                        questions: [
                          {
                            id: "q1",
                            question: "Mode",
                            multiSelect: false,
                            allowFreeText: false,
                            options: [{ id: "fast", label: "Fast" }]
                          }
                        ]
                      }
                    }
                  ],
                  todos: [],
                  diffs: [],
                  artifacts: []
                }
              },
              [sTakeover.id]: {
                detail: {
                  session: sTakeover,
                  events: [
                    {
                      seq: 1,
                      sessionId: sTakeover.id,
                      runId: "run-t",
                      timestamp: now,
                      event: { type: "message.user", messageId: "u-t", content: "Login portal" }
                    },
                    {
                      seq: 2,
                      sessionId: sTakeover.id,
                      runId: "run-t",
                      timestamp: now,
                      event: {
                        type: "session.status",
                        status: "awaiting_takeover",
                        reason: "需要登录"
                      }
                    },
                    {
                      seq: 3,
                      sessionId: sTakeover.id,
                      runId: "run-t",
                      timestamp: now,
                      event: {
                        type: "takeover.requested",
                        interruptId: "int-tak-172",
                        reason: "login",
                        url: "https://example.com/login",
                        vncUrl: "ws://127.0.0.1:17721/vnc/ws-172-main",
                        message: "请完成页面登录"
                      }
                    }
                  ],
                  todos: [],
                  diffs: [],
                  artifacts: []
                }
              },
              [sRunning.id]: {
                detail: {
                  session: sRunning,
                  events: [
                    {
                      seq: 1,
                      sessionId: sRunning.id,
                      runId: "run-r",
                      timestamp: now,
                      event: { type: "message.user", messageId: "u-r", content: "Running172Task" }
                    },
                    {
                      seq: 2,
                      sessionId: sRunning.id,
                      runId: "run-r",
                      timestamp: now,
                      event: { type: "session.status", status: "running" }
                    }
                  ],
                  todos: [],
                  diffs: [],
                  artifacts: []
                }
              }
            }
          }
        ]
      });

      const ccClient = new ControlCenterClient(cloudUrl);
      ccClient.setTokens("access-172", "refresh-172");
      vi.spyOn(ccClient, "refreshWithToken").mockResolvedValue({
        accessToken: "access-172",
        refreshToken: "refresh-172",
        expiresInSec: 900,
        user: {
          id: "user-1",
          email: "alice@example.com",
          displayName: "Alice",
          platformRole: "user",
          status: "active",
          createdAt: now
        },
        activeOrg: {
          id: "org-1",
          slug: "acme",
          name: "Acme",
          status: "active",
          defaultPermissionMode: "auto",
          allowedPermissionModes: ["manual", "plan", "accept_edits", "auto"],
          maxSandboxes: 5,
          maxRunningSandboxes: 5,
          maxRunningSessionSpaces: 5,
          maxRetainedSessionSpaces: 10,
          sessionSpaceRetentionDays: 30,
          sandboxImage: "img",
          systemInstructionsPrefix: "",
          createdAt: now,
          updatedAt: now
        },
        orgRole: "member",
        organizations: []
      });

      useHarnessStore.setState({ controlCenterClient: ccClient, leftSidebarOpen: true });
      const bridge = createBrowserPlatformBridge({
        platform: "web",
        isDesktop: false,
        runtimeMode: "cloud",
        defaultServerUrl: cloudUrl,
        defaultControlCenterUrl: cloudUrl,
        requireControlCenterAuth: true
      });
      await bridge.saveAuthSession?.({ controlCenterUrl: cloudUrl, refreshToken: "refresh-172" });
      await useHarnessStore.getState().bootstrapControlCenter(bridge);

      render(<WorkbenchLayout platformBridge={bridge} />);
      const sidebar = screen.getByLabelText("左侧导航栏");

      // 1) 从侧栏打开 idle 历史会话，验证消息与产物一致
      fireEvent.click(within(sidebar).getByRole("button", { name: "历史含产物会话" }));
      await waitFor(() => {
        expect(useHarnessStore.getState().activeSessionId).toBe(sHistory.id);
      });
      expect(useHarnessStore.getState().activeSessionStatus).toBe("idle");
      expect(screen.getByTestId("main-conversation-column").textContent).toContain(
        "CrossDeviceHistory172"
      );
      expect(screen.getByTestId("main-conversation-column").textContent).toContain(
        "CrossDeviceAssistantDone172"
      );
      expect(useHarnessStore.getState().artifacts[0]?.title).toBe("HandoffArtifact172");

      // 2) 从侧栏打开 awaiting_approval，不得退化为 idle
      fireEvent.click(within(sidebar).getByRole("button", { name: "审批挂起会话" }));
      await waitFor(() => {
        expect(useHarnessStore.getState().activeSessionId).toBe(sApproval.id);
      });
      expect(useHarnessStore.getState().activeSessionStatus).toBe("awaiting_approval");
      expect(screen.getByText("需要工具审批：write_file")).toBeTruthy();
      expect(screen.getByTestId("composer-interrupt-guard")).toBeTruthy();

      // 3) 从侧栏打开 awaiting_clarification，不得退化为 idle
      fireEvent.click(within(sidebar).getByRole("button", { name: "澄清挂起会话" }));
      await waitFor(() => {
        expect(useHarnessStore.getState().activeSessionId).toBe(sClarify.id);
      });
      expect(useHarnessStore.getState().activeSessionStatus).toBe("awaiting_clarification");
      expect(screen.getByText("Clarify172Title")).toBeTruthy();

      // 4) 从侧栏打开 awaiting_takeover，不得退化为 idle
      fireEvent.click(within(sidebar).getByRole("button", { name: "接管挂起会话" }));
      await waitFor(() => {
        expect(useHarnessStore.getState().activeSessionId).toBe(sTakeover.id);
      });
      expect(useHarnessStore.getState().activeSessionStatus).toBe("awaiting_takeover");
      expect(screen.getByTestId("browser-takeover-pane")).toBeTruthy();

      // 5) 展开聊天记录再打开 running 远控会话，保持 running 观察者态
      expect(within(sidebar).queryByTestId("sidebar-running-sessions")).toBeNull();
      expect(within(sidebar).queryByRole("button", { name: sRunning.title })).toBeNull();
      fireEvent.click(within(sidebar).getByRole("button", { name: "展开全部聊天" }));
      fireEvent.click(within(sidebar).getByRole("button", { name: sRunning.title }));
      await waitFor(() => {
        expect(useHarnessStore.getState().activeSessionId).toBe(sRunning.id);
      });
      expect(useHarnessStore.getState().activeSessionStatus).toBe("running");
      expect(screen.getByTestId("remote-control-observer-banner")).toBeTruthy();
    });

    it("越权与无效 ?session= 深链展示简体中文错误且不泄露其他工作区数据", async () => {
      const cloudUrl = "http://127.0.0.1:17721";
      const mySession = createSessionSummary({ id: "sess-own-172", title: "我的正常会话" });
      const foreignSession = createSessionSummary({
        id: "sess-foreign-172",
        title: "他人绝密内容-172"
      });
      const now = new Date().toISOString();

      installCloudFetchRouter({
        cloudUrl,
        deniedWorkspaceIds: ["ws-foreign-172"],
        deniedSessionIds: [foreignSession.id],
        workspaces: [
          {
            id: "ws-own-172",
            name: "我的工作区",
            lastActiveSessionId: mySession.id,
            sessions: [mySession],
            details: {
              [mySession.id]: {
                detail: { session: mySession, events: [], todos: [], diffs: [], artifacts: [] }
              }
            }
          },
          {
            id: "ws-foreign-172",
            name: "机密跨用户工作区-172",
            lastActiveSessionId: foreignSession.id,
            sessions: [foreignSession],
            details: {
              [foreignSession.id]: {
                detail: { session: foreignSession, events: [], todos: [], diffs: [], artifacts: [] }
              }
            }
          }
        ]
      });

      const ccClient = new ControlCenterClient(cloudUrl);
      ccClient.setTokens("access-172-unauth", "refresh-172-unauth");
      vi.spyOn(ccClient, "refreshWithToken").mockResolvedValue({
        accessToken: "access-172-unauth",
        refreshToken: "refresh-172-unauth",
        expiresInSec: 900,
        user: {
          id: "user-2",
          email: "bob@example.com",
          displayName: "Bob",
          platformRole: "user",
          status: "active",
          createdAt: now
        },
        activeOrg: {
          id: "org-1",
          slug: "acme",
          name: "Acme",
          status: "active",
          defaultPermissionMode: "auto",
          allowedPermissionModes: ["manual", "plan", "accept_edits", "auto"],
          maxSandboxes: 5,
          maxRunningSandboxes: 5,
          maxRunningSessionSpaces: 5,
          maxRetainedSessionSpaces: 10,
          sessionSpaceRetentionDays: 30,
          sandboxImage: "img",
          systemInstructionsPrefix: "",
          createdAt: now,
          updatedAt: now
        },
        orgRole: "member",
        organizations: []
      });

      useHarnessStore.setState({ controlCenterClient: ccClient });
      const bridge = createBrowserPlatformBridge({
        platform: "web",
        isDesktop: false,
        runtimeMode: "cloud",
        defaultServerUrl: cloudUrl,
        defaultControlCenterUrl: cloudUrl,
        requireControlCenterAuth: true
      });
      await bridge.saveAuthSession?.({
        controlCenterUrl: cloudUrl,
        refreshToken: "refresh-172-unauth"
      });

      setTestBrowserUrl(
        `http://127.0.0.1:17723/?session=${foreignSession.id}&workspace=ws-foreign-172`
      );
      await useHarnessStore.getState().bootstrapControlCenter(bridge);

      render(<WorkbenchLayout platformBridge={bridge} />);
      const banner = await screen.findByTestId("session-deeplink-error");
      expect(banner.textContent).toContain("会话不存在或当前账号无权访问");
      expect(document.body.textContent).not.toContain("机密跨用户工作区-172");
      expect(document.body.textContent).not.toContain("他人绝密内容-172");
    });

    it("readScopedActiveSessionId 严格隔离本机与云端会话偏好，防止无本机会话时串读云端 activeSessionId", () => {
      expect(
        readScopedActiveSessionId("local-daemon", null, {
          localActiveSessionId: null,
          activeSessionId: "cloud-sess-999",
          cloudActiveSessionByWorkspace: { "ws-1": "cloud-sess-999" }
        })
      ).toBeNull();

      expect(
        readScopedActiveSessionId("local-daemon", null, {
          localActiveSessionId: "local-sess-1",
          activeSessionId: "cloud-sess-999",
          cloudActiveSessionByWorkspace: { "ws-1": "cloud-sess-999" }
        })
      ).toBe("local-sess-1");

      // 向下兼容无 localActiveSessionId 字段的旧版缓存
      expect(
        readScopedActiveSessionId("local-daemon", null, {
          activeSessionId: "legacy-local-1"
        })
      ).toBe("legacy-local-1");

      expect(
        readScopedActiveSessionId("cloud", "ws-1", {
          localActiveSessionId: "local-sess-1",
          cloudActiveSessionByWorkspace: { "ws-1": "cloud-sess-999" }
        })
      ).toBe("cloud-sess-999");
    });
  });

  it("云端模式打开即查：正常态不展示同步文案、悬停保留来源、冲突/离线只读不可在本机继续、断线重试恢复 (#167 / #222)", async () => {
    window.localStorage.clear();
    const longCloudTitle =
      "跨设备云端持久化长期追踪任务超长会话标题用于校验完整提示与单行截断效果";
    const sLatest = createSessionSummary({
      id: "sess-cloud-latest",
      title: longCloudTitle
    });
    const sConflict = createSessionSummary({
      id: "sess-cloud-conflict",
      title: "多端同时编辑中的云端任务"
    });
    const calledGetIds: string[] = [];

    const mockClient = {
      getBaseUrl: () => "http://127.0.0.1:17721",
      subscribe: vi.fn(() => () => {}),
      call: vi.fn(async (method: string, params?: { sessionId?: string }) => {
        if (method === "session.list") {
          return [sLatest, sConflict];
        }
        if (method === "session.get") {
          if (params?.sessionId) calledGetIds.push(params.sessionId);
          return {
            session: params?.sessionId === sConflict.id ? sConflict : sLatest,
            events: [],
            todos: [],
            diffs: [],
            artifacts: [],
            context: null,
            usage: null
          };
        }
        return {};
      })
    };

    const bridge = createBrowserPlatformBridge({
      platform: "web",
      isDesktop: false,
      runtimeMode: "cloud",
      defaultServerUrl: "http://127.0.0.1:17721",
      requireControlCenterAuth: false
    });
    const origInit = useHarnessStore.getState().init;
    try {
      useHarnessStore.setState({
        ...useHarnessStore.getState(),
        init: async () => {},
        platformBridge: bridge,
        authStatus: "authenticated",
        executionMode: "cloud",
        activeWorkspaceId: null,
        leftSidebarOpen: true,
        connected: true,
        client: mockClient as unknown as ReturnType<typeof useHarnessStore.getState>["client"],
        sessions: [sLatest, sConflict],
        activeSessionId: null,
        settings: {
          providers: [],
          models: [
            {
              id: "mock-model",
              providerId: "mock",
              modelId: "mock-model",
              label: "Mock Model",
              enabled: true,
              capabilities: []
            }
          ],
          activeModelId: "mock-model",
          mcpServers: [],
          plugins: [],
          permissionMode: "auto",
          gateways: []
        } as unknown as HarnessSettings,
        cloudSyncStatus: "synced",
        cloudSyncError: null,
        lastCloudSyncedAt: new Date().toISOString(),
        sessionSyncById: {},
        sessionSyncConflict: {
          sessionId: sConflict.id,
          deviceLabel: "MacBook Pro"
        },
        dismissedSyncBannerSessionId: null
      });

      const { rerender } = render(<WorkbenchLayout platformBridge={bridge} />);
      const sidebar = screen.getByLabelText("左侧导航栏");

      // #195 + #222：云端查询正常态下，侧栏不常驻提示条，悬停 title 仅保留来源且不得含「已同步/同步中/同步：」
      expect(within(sidebar).queryByTestId("sidebar-cloud-sync-bar")).toBeNull();
      expect(sidebar.textContent).not.toContain("已同步");
      expect(sidebar.textContent).not.toContain("同步中");
      expect(sidebar.textContent).not.toContain("云端同步");

      const latestRowBtn = within(sidebar).getByRole("button", {
        name: formatSessionTitleForDisplay(longCloudTitle)
      });
      const latestTooltip = latestRowBtn.getAttribute("title") ?? "";
      expect(latestTooltip).toContain(longCloudTitle);
      expect(latestTooltip).toContain("来源：云端");
      expect(latestTooltip).not.toContain("已同步");
      expect(latestTooltip).not.toContain("同步中");
      expect(latestTooltip).not.toContain("同步：");
      expect(within(sidebar).queryByText("云端 · 已同步")).toBeNull();
      expect(within(sidebar).getByText("其他设备 · 存在冲突")).toBeTruthy();

      // #196：空会话首屏不再渲染「最近云端会话」或「尚无可恢复的云端会话」引导卡片
      expect(screen.queryByTestId("cloud-resume-guidance-card")).toBeNull();
      expect(screen.queryByTestId("cloud-resume-empty-card")).toBeNull();
      fireEvent.click(latestRowBtn);
      await waitFor(() => {
        expect(useHarnessStore.getState().activeSessionId).toBe(sLatest.id);
      });

      // 多设备冲突横幅 -> 不再出现「在本机继续」或「重新同步」 -> 稍后查看
      await useHarnessStore.getState().selectSession(sConflict.id, true);
      rerender(<WorkbenchLayout platformBridge={bridge} />);
      const conflictBanner = screen.getByTestId("session-sync-banner");
      expect(conflictBanner.getAttribute("data-sync-kind")).toBe("conflict");
      expect(conflictBanner.textContent).toContain("MacBook Pro");
      expect(conflictBanner.textContent).not.toContain("重新同步");
      expect(screen.queryByTestId("sync-banner-continue-local-btn")).toBeNull();
      fireEvent.click(screen.getByTestId("sync-banner-defer-btn"));
      await waitFor(() => {
        expect(screen.queryByTestId("session-sync-banner")).toBeNull();
      });

      // 切换回无冲突会话后测试离线只读：无「在本机继续」入口，稍后查看仅收起横幅，输入框维持只读直至恢复在线
      await useHarnessStore.getState().selectSession(sLatest.id, true);
      act(() => {
        window.dispatchEvent(new Event("offline"));
      });
      const offlineBanner = await screen.findByTestId("session-sync-banner");
      expect(offlineBanner.getAttribute("data-sync-kind")).toBe("offline");
      expect(offlineBanner.textContent).not.toContain("已同步");
      expect(offlineBanner.textContent).not.toContain("在本机继续");
      expect(screen.queryByTestId("sync-banner-continue-local-btn")).toBeNull();

      const offlineSyncBar = within(sidebar).getByTestId("sidebar-cloud-sync-bar");
      expect(offlineSyncBar.getAttribute("data-sync-status")).toBe("offline");
      expect(within(offlineSyncBar).getByTestId("sidebar-cloud-sync-refresh-btn")).toBeTruthy();
      const offlineGuard = screen.getByTestId("composer-offline-readonly-guard");
      expect(offlineGuard.textContent).not.toContain("在本机继续");
      expect(screen.getByTestId("composer-offline-retry-btn")).toBeTruthy();

      const sendBlocked = await useHarnessStore.getState().sendMessage("offline blocked");
      expect(sendBlocked).toBe(false);

      // 点击「稍后查看」仅收起横幅，不得解锁离线只读
      fireEvent.click(screen.getByTestId("sync-banner-defer-btn"));
      await waitFor(() => {
        expect(screen.queryByTestId("session-sync-banner")).toBeNull();
      });
      expect(screen.getByTestId("composer-offline-readonly-guard")).toBeTruthy();
      expect(await useHarnessStore.getState().sendMessage("still blocked while offline")).toBe(false);

      // 恢复在线自动重新查询云端并解除离线只读
      act(() => {
        window.dispatchEvent(new Event("online"));
      });
      await waitFor(() => {
        expect(useHarnessStore.getState().cloudSyncStatus).toBe("synced");
        expect(screen.queryByTestId("composer-offline-readonly-guard")).toBeNull();
        expect(within(sidebar).queryByTestId("sidebar-cloud-sync-bar")).toBeNull();
      });

      // activeSessionId === null 时连接失败提示条不含「同步失败 / 云端同步」，点击重试恢复后隐藏且不请求 __workspace__
      act(() => {
        useHarnessStore.setState({
          activeSessionId: null,
          cloudSyncStatus: "error",
          cloudSyncError: "网关超时 (503)",
          sessionSyncConflict: null,
          dismissedSyncBannerSessionId: null
        });
      });
      const errBanner = await screen.findByTestId("session-sync-banner");
      expect(errBanner.getAttribute("data-sync-kind")).toBe("error");
      expect(errBanner.textContent).not.toContain("同步失败");
      expect(errBanner.textContent).not.toContain("重试同步");
      const errSyncBar = within(sidebar).getByTestId("sidebar-cloud-sync-bar");
      expect(errSyncBar.getAttribute("data-sync-status")).toBe("error");
      expect(errSyncBar.textContent).not.toContain("同步失败");
      expect(errSyncBar.getAttribute("title") ?? "").not.toContain("云端同步");
      fireEvent.click(within(errSyncBar).getByTestId("sidebar-cloud-sync-refresh-btn"));
      await waitFor(() => {
        expect(useHarnessStore.getState().cloudSyncStatus).toBe("synced");
      });
      expect(within(sidebar).queryByTestId("sidebar-cloud-sync-bar")).toBeNull();
      expect(calledGetIds).not.toContain("__workspace__");

      act(() => {
        window.dispatchEvent(new Event("offline"));
      });
      const offlineAfterRetry = await screen.findByTestId("session-sync-banner");
      expect(offlineAfterRetry.getAttribute("data-sync-kind")).toBe("offline");

      // #282/#350：恢复在线且无云端会话时，常驻通讯录、「新建 Bot」与「群聊」「聊天」分段且不渲染空态文案
      act(() => {
        useHarnessStore.setState({
          sessions: [],
          activeSessionId: null,
          cloudSyncStatus: "synced",
          cloudSyncError: null,
          sessionSyncConflict: null,
          dismissedSyncBannerSessionId: null
        });
      });
      expect(within(sidebar).queryByText("暂无对话记录")).toBeNull();
      expect(within(sidebar).queryByText("暂无对话")).toBeNull();
      expect(within(sidebar).getByTestId("sidebar-contacts-btn")).toBeTruthy();
      expect(within(sidebar).queryByTestId("sidebar-new-bot-btn")).toBeNull();
      expect(within(sidebar).getByTestId("sidebar-cloud-bots-section")).toBeTruthy();
      expect(within(sidebar).getByTestId("sidebar-bots-section-add-btn")).toBeTruthy();
      expect(within(sidebar).getByTestId("sidebar-cloud-groups-section")).toBeTruthy();
      expect(within(sidebar).getByTestId("sidebar-cloud-chats-section")).toBeTruthy();
      expect(within(sidebar).queryByTestId("sidebar-cloud-empty-hint")).toBeNull();
      expect(screen.queryByTestId("cloud-resume-empty-card")).toBeNull();
    } finally {
      useHarnessStore.setState({ init: origInit });
    }
  });

  it("cloud-session-sync 纯函数在正常态不输出同步文案且绝不将云端会话改为 local (#222)", () => {
    expect(formatSessionSyncStatusLabel("synced")).toBe("");
    expect(formatSessionSyncStatusLabel("syncing")).toBe("加载中");
    expect(formatSessionSyncStatusLabel("error")).toBe("连接失败");
    expect(formatSessionSyncStatusLabel("offline")).toBe("已离线");

    const now = "2026-12-01T00:00:00.000Z";
    const metaSynced = resolveSessionSyncMeta(
      { id: "s1", updatedAt: now },
      {
        executionMode: "cloud",
        cloudSyncStatus: "synced",
        cloudSyncError: null,
        lastCloudSyncedAt: now,
        sessionSyncById: {},
        sessionSyncConflict: null
      }
    );
    expect(metaSynced.origin).toBe("cloud");
    const tooltipSynced = buildSessionRowTooltip("正常云端会话", metaSynced);
    expect(tooltipSynced).toBe("正常云端会话\n来源：云端");
    expect(tooltipSynced).not.toContain("已同步");
    expect(tooltipSynced).not.toContain("同步：");

    const metaError = resolveSessionSyncMeta(
      { id: "s1", updatedAt: now },
      {
        executionMode: "cloud",
        cloudSyncStatus: "error",
        cloudSyncError: "网关超时",
        lastCloudSyncedAt: now,
        sessionSyncById: {},
        sessionSyncConflict: null
      }
    );
    const tooltipError = buildSessionRowTooltip("异常云端会话", metaError);
    expect(tooltipError).toContain("来源：云端 · 状态：连接失败");
    expect(tooltipError).toContain("网关超时");
    expect(tooltipError).not.toContain("同步失败");
  });

  it("云端离线/异常切回本机守护进程清空异常态与离线锁并严格隔离，离线上传与选会话失败不提示同步失败 (#222)", async () => {
    const cloudSess = createSessionSummary({ id: "sess-cloud-isolated", title: "云端会话" });
    const localSess = createSessionSummary({ id: "sess-local-isolated", title: "本机会话" });
    const localCalls: Array<{ method: string; params: unknown }> = [];

    const localClient = {
      getBaseUrl: () => "http://127.0.0.1:14310",
      subscribe: vi.fn(() => () => {}),
      call: vi.fn(async (method: string, params?: unknown) => {
        localCalls.push({ method, params });
        if (method === "session.list") return [localSess];
        if (method === "sessionGroup.list") return [];
        if (method === "settings.get") return { providers: [], models: [], gateways: [] };
        if (method === "skills.list") return [];
        if (method === "memories.list") return [];
        if (method === "presets.list") return [];
        if (method === "routines.list") return [];
        if (method === "workspace.tree") return { root: "/local", entries: [] };
        if (method === "workspace.env") return { activeRoot: "/local" };
        if (method === "session.get") {
          return {
            session: localSess,
            events: [],
            todos: [],
            diffs: [],
            artifacts: [],
            context: null,
            usage: null
          };
        }
        return {};
      })
    };
    const cloudFailingClient = {
      getBaseUrl: () => "http://127.0.0.1:17721",
      subscribe: vi.fn(() => () => {}),
      call: vi.fn(async (method: string) => {
        if (method === "session.get") {
          throw new Error("请求超时");
        }
        return [];
      })
    };

    const bridge = createBrowserPlatformBridge({
      platform: "macos",
      isDesktop: true,
      runtimeMode: "cloud",
      localDaemonUrl: "http://127.0.0.1:14310",
      defaultControlCenterUrl: "http://127.0.0.1:17721",
      requireControlCenterAuth: false
    });

    const origInit = useHarnessStore.getState().init;
    const origBootstrap = useHarnessStore.getState().bootstrapControlCenter;
    const origSyncCtx = useHarnessStore.getState().syncLocalDaemonRuntimeContext;
    const origRefreshActive = useHarnessStore.getState().refreshActiveCloudSessions;
    try {
      const initMock = vi.fn(async (url: string) => {
        if (url === "http://127.0.0.1:14310") {
          useHarnessStore.setState({
            connected: true,
            client: localClient as never,
            sessions: [localSess],
            activeSessionId: localSess.id
          });
        }
      });
      useHarnessStore.setState({
        ...useHarnessStore.getState(),
        init: initMock,
        bootstrapControlCenter: vi.fn(async () => {}),
        syncLocalDaemonRuntimeContext: vi.fn(async () => {}),
        refreshActiveCloudSessions: vi.fn(async () => {}),
        platformBridge: bridge,
        authStatus: "authenticated",
        executionMode: "cloud",
        activeWorkspaceId: "ws-cloud-1",
        connected: true,
        client: cloudFailingClient as never,
        sessions: [cloudSess],
        activeSessionId: cloudSess.id,
        cloudSyncStatus: "synced",
        cloudSyncError: null,
        sessionSyncById: {}
      });

      // 1. 云端 selectSession 失败写入 sessionLoadError 且不得含「同步失败」，并抑制重复 Toast (#222/#717)
      await useHarnessStore.getState().selectSession(cloudSess.id, false);
      expect(useHarnessStore.getState().cloudSyncStatus).toBe("error");
      expect(useHarnessStore.getState().sessionLoadError?.message).toBe("请求超时");
      expect(useHarnessStore.getState().cloudSyncError).not.toContain("同步失败");
      expect(useHarnessStore.getState().toastMessage?.text ?? "").not.toContain("无法加载云端会话");

      // 2. 云端离线时上传附件应被拦截且不含「在本机继续」
      act(() => {
        useHarnessStore.getState().setCloudSyncOffline(true);
      });
      expect(useHarnessStore.getState().cloudSyncError).not.toContain("只读状态");
      render(<WorkbenchLayout platformBridge={bridge} />);
      const fileInput = document.querySelector('input[type="file"][multiple]') as HTMLInputElement | null;
      if (fileInput) {
        const sampleFile = new File(["hello"], "note.txt", { type: "text/plain" });
        fireEvent.change(fileInput, { target: { files: [sampleFile] } });
        await waitFor(() => {
          expect(screen.getByText(/当前网络已离线，恢复连接后再上传附件/)).toBeTruthy();
        });
      }

      // 3. 切回本机守护进程：云端异常状态与离线锁被完全清除，不向本地守护进程请求云端会话 ID
      await act(async () => {
        await useHarnessStore.getState().switchToLocalDaemon();
      });
      const afterLocal = useHarnessStore.getState();
      expect(initMock).toHaveBeenCalledWith("http://127.0.0.1:14310");
      expect(afterLocal.executionMode).toBe("local-daemon");
      expect(afterLocal.cloudSyncStatus).toBe("synced");
      expect(afterLocal.cloudSyncError).toBeNull();
      expect(afterLocal.sessionSyncById).toEqual({});
      expect(afterLocal.sessionSyncConflict).toBeNull();
      expect(screen.queryByTestId("composer-offline-readonly-guard")).toBeNull();
      expect(screen.queryByTestId("sidebar-cloud-sync-bar")).toBeNull();
      expect(
        localCalls.some((c) => JSON.stringify(c.params ?? {}).includes(cloudSess.id))
      ).toBe(false);
    } finally {
      useHarnessStore.setState({
        init: origInit,
        bootstrapControlCenter: origBootstrap,
        syncLocalDaemonRuntimeContext: origSyncCtx,
        refreshActiveCloudSessions: origRefreshActive
      });
    }
  });

  describe("Desktop 本地守护进程就绪探测、切回重连与中文断线提示", () => {
    afterEach(() => {
      cleanup();
    });

    it("桌面端启动与从云端切回本机时先调用 ensureLocalDaemon 再同步上下文并初始化 RPC", async () => {
      const cloudUrl = "http://127.0.0.1:17721";
      const localUrl = "http://127.0.0.1:14310";
      const localS1 = createSessionSummary({
        id: "local-daemon-s1",
        title: "本地守护会话",
        workspaceRoot: "D:/local-repo"
      });
      const cloudS1 = createSessionSummary({
        id: "cloud-daemon-s1",
        title: "云端会话",
        workspaceRoot: "/workspace"
      });

      const callOrder: string[] = [];

      installCloudFetchRouter({
        cloudUrl,
        localUrl,
        localSessions: [localS1],
        localDetails: {
          [localS1.id]: {
            detail: {
              session: localS1,
              events: [],
              todos: [],
              diffs: [],
              artifacts: [],
              environment: {
                hostLabel: "This computer",
                mode: "local",
                platform: "win32",
                workspaceRoots: ["D:/local-repo"],
                activeRoot: "D:/local-repo"
              }
            }
          }
        },
        workspaces: [
          {
            id: "ws-desktop-switch",
            name: "云端沙箱",
            lastActiveSessionId: cloudS1.id,
            sessions: [cloudS1],
            details: {
              [cloudS1.id]: {
                detail: {
                  session: cloudS1,
                  events: [],
                  todos: [],
                  diffs: [],
                  artifacts: [],
                  environment: {
                    hostLabel: "Cloud Sandbox",
                    mode: "sandbox",
                    platform: "linux",
                    sandboxId: "sb-switch",
                    workspaceRoots: ["/workspace"],
                    activeRoot: "/workspace"
                  }
                }
              }
            }
          }
        ]
      });

      // 在 installCloudFetchRouter 之后再包一层记录顺序，确保能同时拦截两者
      const routedFetch = globalThis.fetch;
      vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (url.startsWith(`${localUrl}/internal/runtime-context`)) {
          callOrder.push("sync-runtime-context");
        } else if (url.startsWith(`${localUrl}/rpc`)) {
          const body = init?.body ? (JSON.parse(String(init.body)) as { method?: string }) : {};
          callOrder.push(`local-rpc:${body.method ?? ""}`);
        }
        return routedFetch(input, init);
      });

      const ccClient = new ControlCenterClient(cloudUrl);
      ccClient.setTokens("access-daemon-ok", "refresh-daemon-ok");
      vi.spyOn(ccClient, "refreshWithToken").mockResolvedValue({
        accessToken: "access-daemon-ok",
        refreshToken: "refresh-daemon-ok",
        expiresInSec: 900,
        user: {
          id: "user-1",
          email: "alice@example.com",
          displayName: "Alice",
          platformRole: "user",
          status: "active",
          createdAt: new Date().toISOString()
        },
        activeOrg: {
          id: "org-1",
          slug: "acme",
          name: "Acme",
          status: "active",
          defaultPermissionMode: "auto",
          allowedPermissionModes: ["manual", "plan", "accept_edits", "auto"],
          maxSandboxes: 5,
          maxRunningSandboxes: 5,
          maxRunningSessionSpaces: 5,
          maxRetainedSessionSpaces: 10,
          sessionSpaceRetentionDays: 30,
          sandboxImage: "img",
          systemInstructionsPrefix: "",
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString()
        },
        orgRole: "member",
        organizations: []
      });

      const ensureLocalDaemon = vi.fn(async () => {
        callOrder.push("ensure-local-daemon");
        return { ok: true, url: localUrl };
      });

      useHarnessStore.setState({ controlCenterClient: ccClient });
      const bridge = createBrowserPlatformBridge({
        platform: "windows",
        isDesktop: true,
        runtimeMode: "local-daemon",
        supportsCloudSessions: true,
        defaultServerUrl: localUrl,
        localDaemonUrl: localUrl,
        defaultControlCenterUrl: cloudUrl,
        requireControlCenterAuth: true,
        ensureLocalDaemon
      });
      await bridge.saveAuthSession?.({
        controlCenterUrl: cloudUrl,
        refreshToken: "refresh-daemon-ok"
      });

      await useHarnessStore.getState().bootstrapControlCenter(bridge);
      expect(ensureLocalDaemon).toHaveBeenCalledTimes(1);
      expect(callOrder[0]).toBe("ensure-local-daemon");
      const firstSyncIdx = callOrder.indexOf("sync-runtime-context");
      const firstRpcIdx = callOrder.findIndex((item) => item.startsWith("local-rpc:"));
      expect(firstSyncIdx).toBeGreaterThan(0);
      expect(firstRpcIdx).toBeGreaterThan(firstSyncIdx);
      expect(useHarnessStore.getState().connected).toBe(true);

      // 切到云端不触发 ensureLocalDaemon，断连后重试本机守护进程时再次触发且成功建连
      callOrder.length = 0;
      await useHarnessStore.getState().switchExecutionMode("cloud");
      expect(ensureLocalDaemon).toHaveBeenCalledTimes(1);
      expect(useHarnessStore.getState().executionMode).toBe("cloud");

      useHarnessStore.setState({ localConnected: false });
      await useHarnessStore.getState().switchExecutionMode("local-daemon");
      expect(ensureLocalDaemon).toHaveBeenCalledTimes(2);
      expect(callOrder[0]).toBe("ensure-local-daemon");
      expect(callOrder.indexOf("sync-runtime-context")).toBeGreaterThan(0);
      expect(useHarnessStore.getState().executionMode).toBe("local-daemon");
      expect(useHarnessStore.getState().connected).toBe(true);
      expect(useHarnessStore.getState().connectionError).toBeNull();
    });

    it("ensureLocalDaemon 首次失败后展示中文错误，点击顶栏重试后拉起守护进程并恢复连接", async () => {
      const cloudUrl = "http://127.0.0.1:17721";
      const localUrl = "http://127.0.0.1:14310";
      const localS1 = createSessionSummary({
        id: "local-retry-s1",
        title: "重试恢复会话",
        workspaceRoot: "D:/local-repo"
      });
      const cloudS1 = createSessionSummary({
        id: "cloud-retry-s1",
        title: "云端初始会话",
        workspaceRoot: "/workspace"
      });

      installCloudFetchRouter({
        cloudUrl,
        localUrl,
        localSessions: [localS1],
        localDetails: {
          [localS1.id]: {
            detail: {
              session: localS1,
              events: [],
              todos: [],
              diffs: [],
              artifacts: [],
              environment: {
                hostLabel: "This computer",
                mode: "local",
                platform: "win32",
                workspaceRoots: ["D:/local-repo"],
                activeRoot: "D:/local-repo"
              }
            }
          }
        },
        workspaces: [
          {
            id: "ws-retry",
            name: "云端沙箱",
            lastActiveSessionId: cloudS1.id,
            sessions: [cloudS1],
            details: {
              [cloudS1.id]: {
                detail: {
                  session: cloudS1,
                  events: [],
                  todos: [],
                  diffs: [],
                  artifacts: [],
                  environment: {
                    hostLabel: "Cloud Sandbox",
                    mode: "sandbox",
                    platform: "linux",
                    sandboxId: "sb-retry",
                    workspaceRoots: ["/workspace"],
                    activeRoot: "/workspace"
                  }
                }
              }
            }
          }
        ]
      });

      const routedFetch = globalThis.fetch;
      let runtimeSyncCount = 0;
      vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (url.startsWith(`${localUrl}/internal/runtime-context`)) {
          runtimeSyncCount += 1;
        }
        return routedFetch(input, init);
      });

      const ccClient = new ControlCenterClient(cloudUrl);
      ccClient.setTokens("access-retry", "refresh-retry");
      vi.spyOn(ccClient, "refreshWithToken").mockResolvedValue({
        accessToken: "access-retry",
        refreshToken: "refresh-retry",
        expiresInSec: 900,
        user: {
          id: "user-1",
          email: "alice@example.com",
          displayName: "Alice",
          platformRole: "user",
          status: "active",
          createdAt: new Date().toISOString()
        },
        activeOrg: {
          id: "org-1",
          slug: "acme",
          name: "Acme",
          status: "active",
          defaultPermissionMode: "auto",
          allowedPermissionModes: ["manual", "plan", "accept_edits", "auto"],
          maxSandboxes: 5,
          maxRunningSandboxes: 5,
          maxRunningSessionSpaces: 5,
          maxRetainedSessionSpaces: 10,
          sessionSpaceRetentionDays: 30,
          sandboxImage: "img",
          systemInstructionsPrefix: "",
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString()
        },
        orgRole: "member",
        organizations: []
      });

      const ensureLocalDaemon = vi
        .fn<() => Promise<{ ok: boolean; url?: string; error?: string }>>()
        .mockResolvedValueOnce({ ok: true, url: localUrl })
        .mockResolvedValueOnce({
          ok: false,
          url: localUrl,
          error: "未找到本地守护进程入口，请先执行 pnpm build"
        })
        .mockResolvedValueOnce({ ok: true, url: localUrl });

      useHarnessStore.setState({ controlCenterClient: ccClient });
      const bridge = createBrowserPlatformBridge({
        platform: "windows",
        isDesktop: true,
        runtimeMode: "local-daemon",
        supportsCloudSessions: true,
        defaultServerUrl: localUrl,
        localDaemonUrl: localUrl,
        defaultControlCenterUrl: cloudUrl,
        requireControlCenterAuth: true,
        ensureLocalDaemon
      });
      await bridge.saveAuthSession?.({ controlCenterUrl: cloudUrl, refreshToken: "refresh-retry" });

      await useHarnessStore.getState().bootstrapControlCenter(bridge);
      render(<WorkbenchLayout platformBridge={bridge} />);

      // 先切到云端，再模拟本地守护进程断连且重试启动失败
      await act(async () => {
        await useHarnessStore.getState().switchExecutionMode("cloud");
      });
      useHarnessStore.setState({ managedTokenExpiresAt: null, localConnected: false });
      runtimeSyncCount = 0;

      await act(async () => {
        await useHarnessStore.getState().switchExecutionMode("local-daemon");
      });

      expect(useHarnessStore.getState().connected).toBe(false);
      expect(useHarnessStore.getState().connectionError).toBe(
        "未找到本地守护进程入口，请先执行 pnpm build"
      );
      expect(screen.getByText("已断开（未找到本地守护进程入口，请先执行 pnpm build）")).toBeTruthy();
      expect(runtimeSyncCount).toBe(0);
      expect(ensureLocalDaemon).toHaveBeenCalledTimes(2);

      // 点击顶栏「重试」，再次触发 ensureLocalDaemon 并补做上下文同步后恢复连接
      fireEvent.click(screen.getByText("重试"));
      expect(ensureLocalDaemon).toHaveBeenCalledTimes(3);
      await waitFor(() => {
        expect(useHarnessStore.getState().connectionError).toBeNull();
        expect(useHarnessStore.getState().connected).toBe(true);
      });
      expect(ensureLocalDaemon).toHaveBeenCalledTimes(3);
      expect(runtimeSyncCount).toBe(1);
      expect(useHarnessStore.getState().connectionError).toBeNull();
    });

    it("无 ensureLocalDaemon 的本地模式遇到 Failed to fetch 时映射为中文断线提示", async () => {
      const localUrl = "http://127.0.0.1:14310";
      vi.spyOn(HarnessRpcClient.prototype, "call").mockRejectedValue(
        new TypeError("Failed to fetch")
      );

      const bridge = createBrowserPlatformBridge({
        platform: "windows",
        isDesktop: true,
        runtimeMode: "local-daemon",
        defaultServerUrl: localUrl,
        localDaemonUrl: localUrl
      });

      useHarnessStore.setState({
        platformBridge: bridge,
        executionMode: "local-daemon",
        authStatus: "authenticated"
      });

      await useHarnessStore.getState().init(localUrl);
      expect(useHarnessStore.getState().connected).toBe(false);
      expect(useHarnessStore.getState().connectionError).toBe(
        `无法连接本地守护进程（${localUrl}），请确认本地服务已启动`
      );
    });
  });
});
