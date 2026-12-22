import { afterEach, describe, expect, it, vi } from "vitest";
import type { IPlatformBridge } from "../bridge/platform-bridge.js";
import { createRpcClientForTarget } from "../store/helpers/session-cache-and-drafts.js";
import { useHarnessStore } from "../store/useHarnessStore.js";

/**
 * 回归测试：桌面端本地守护进程遇到 401（如更新重启后残留旧守护进程导致 token 失配或端口切换）时，
 * 自动经 ensureLocalDaemon 刷新令牌与端口地址并透明重试，避免侧边栏长期卡死在「本地守护进程未连接」。
 *
 * @author ding.shichen
 */
describe("local daemon RPC 401 token auto-recovery", () => {
  const originalState = useHarnessStore.getState();

  afterEach(() => {
    vi.restoreAllMocks();
    useHarnessStore.setState(originalState);
  });

  it("recovers from RPC HTTP 401 by invoking ensureLocalDaemon once, updating url/token, and retrying", async () => {
    let activeToken: string | null = "stale-token";
    let activeUrl = "http://127.0.0.1:14310";
    const ensureLocalDaemon = vi.fn(async () => {
      activeToken = "fresh-daemon-token";
      activeUrl = "http://127.0.0.1:14999";
      return {
        ok: true,
        url: activeUrl,
        token: activeToken
      };
    });

    const bridge: IPlatformBridge = {
      platform: "windows",
      isDesktop: true,
      runtimeMode: "local-daemon",
      get defaultServerUrl() {
        return activeUrl;
      },
      get localDaemonUrl() {
        return activeUrl;
      },
      get localDaemonToken() {
        return activeToken ?? undefined;
      },
      getLocalDaemonToken: () => activeToken,
      ensureLocalDaemon
    };

    useHarnessStore.setState({ platformBridge: bridge });

    const seenRequests: Array<{ url: string; token: string | null }> = [];
    vi.spyOn(globalThis, "fetch").mockImplementation((async (input: unknown, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : "";
      const headers = new Headers(init?.headers);
      const token = headers.get("x-harness-internal-token");
      seenRequests.push({ url, token });

      if (url === "http://127.0.0.1:14310/rpc" || token !== "fresh-daemon-token") {
        return new Response(JSON.stringify({ error: "Unauthorized: invalid internal token" }), {
          status: 401,
          headers: { "content-type": "application/json" }
        });
      }

      return new Response(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          result: []
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    }) as typeof fetch);

    const localClient = createRpcClientForTarget(
      "http://127.0.0.1:14310",
      "local-daemon",
      null,
      useHarnessStore.getState
    );

    // 模拟多个并发初始化只读 RPC 同时遭遇 401：应单飞去重仅调用一次 ensureLocalDaemon 并全部重试成功
    const [sessions, groups] = await Promise.all([
      localClient.call("session.list"),
      localClient.call("sessionGroup.list")
    ]);

    expect(sessions).toEqual([]);
    expect(groups).toEqual([]);
    expect(ensureLocalDaemon).toHaveBeenCalledTimes(1);
    expect(localClient.getBaseUrl()).toBe("http://127.0.0.1:14999");
    expect(seenRequests.filter((r) => r.url === "http://127.0.0.1:14999/rpc")).toEqual([
      { url: "http://127.0.0.1:14999/rpc", token: "fresh-daemon-token" },
      { url: "http://127.0.0.1:14999/rpc", token: "fresh-daemon-token" }
    ]);
  });

  it("retries /internal/runtime-context sync once after ensureLocalDaemon on 401", async () => {
    let activeToken: string | null = null;
    let activeUrl = "http://127.0.0.1:14310";
    const ensureLocalDaemon = vi.fn(async () => {
      activeToken = "recovered-runtime-token";
      activeUrl = "http://127.0.0.1:15123";
      return {
        ok: true,
        url: activeUrl,
        token: activeToken
      };
    });

    const bridge: IPlatformBridge = {
      platform: "windows",
      isDesktop: true,
      runtimeMode: "local-daemon",
      get defaultServerUrl() {
        return activeUrl;
      },
      get localDaemonUrl() {
        return activeUrl;
      },
      get localDaemonToken() {
        return activeToken ?? undefined;
      },
      getLocalDaemonToken: () => activeToken,
      ensureLocalDaemon
    };

    const getRuntimeContext = vi.fn(async () => ({
      managed: true as const,
      allowLocalCustomProviders: true,
      llmGatewayBaseUrl: "http://127.0.0.1:17721/llm",
      llmToken: "short-lived-llm-token",
      tokenExpiresAt: "2030-01-01T00:00:00.000Z",
      models: []
    }));

    const localClient = createRpcClientForTarget(
      "http://127.0.0.1:14310",
      "local-daemon",
      null,
      useHarnessStore.getState
    );

    useHarnessStore.setState({
      platformBridge: bridge,
      executionMode: "local-daemon",
      localClient,
      managedTokenExpiresAt: null,
      controlCenterClient: {
        ...originalState.controlCenterClient,
        getAccessToken: () => "cc-access-token",
        getRuntimeContext
      } as never
    });

    const runtimeSyncCalls: Array<{ url: string; token: string | null }> = [];
    vi.spyOn(globalThis, "fetch").mockImplementation((async (input: unknown, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : "";
      const headers = new Headers(init?.headers);
      const token = headers.get("x-harness-internal-token");
      runtimeSyncCalls.push({ url, token });

      if (token !== "recovered-runtime-token") {
        return new Response(JSON.stringify({ error: "Unauthorized: invalid internal token" }), {
          status: 401,
          headers: { "content-type": "application/json" }
        });
      }
      return new Response(JSON.stringify({ ok: true, managed: true, modelCount: 0 }), {
        status: 200,
        headers: { "content-type": "application/json" }
      });
    }) as typeof fetch);

    await useHarnessStore.getState().syncLocalDaemonRuntimeContext();

    expect(ensureLocalDaemon).toHaveBeenCalledTimes(1);
    expect(runtimeSyncCalls).toEqual([
      { url: "http://127.0.0.1:14310/internal/runtime-context", token: null },
      { url: "http://127.0.0.1:15123/internal/runtime-context", token: "recovered-runtime-token" }
    ]);
    expect(useHarnessStore.getState().managedTokenExpiresAt).toBe("2030-01-01T00:00:00.000Z");
    expect(localClient.getBaseUrl()).toBe("http://127.0.0.1:15123");
  });
});
