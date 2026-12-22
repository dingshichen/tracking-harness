import { afterEach, describe, expect, it, vi } from "vitest";
import { createLocalDriver } from "@tracking-harness/driver-local";
import type { ManagedRuntimeContext } from "@tracking-harness/protocol";
import { createHarnessServer } from "../server.js";

/**
 * 验证本地守护进程（Desktop local-daemon，无 internalToken）在长回合中可自主经中控
 * `/api/auth/llm-token/refresh` 续期短期 LLM 执行令牌，不再因窗口后台节流或 15 分钟过期触发 401。
 *
 * @author ding.shichen
 */
describe("harness-server local daemon LLM gateway token self-refresh", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("refreshes expiring local-desktop llmToken via /api/auth/llm-token/refresh without internalToken", async () => {
    const driver = createLocalDriver({
      workspaceRoot: process.cwd(),
      dbPath: ":memory:",
      enableBrowser: false
    });
    const server = await createHarnessServer({
      driver,
      allowLocalCustomProviders: true
    });

    const refreshRequests: Array<{ url: string; body: unknown; internalTokenHeader: string | null }> =
      [];
    const freshExpiresAt = new Date(Date.now() + 900_000).toISOString();
    const origFetch = globalThis.fetch;
    vi.spyOn(globalThis, "fetch").mockImplementation((async (input: unknown, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : "";
      if (url === "http://control-plane.local:17721/api/auth/llm-token/refresh") {
        const headers = new Headers(init?.headers);
        refreshRequests.push({
          url,
          body: init?.body ? JSON.parse(String(init.body)) : null,
          internalTokenHeader: headers.get("x-harness-internal-token")
        });
        return new Response(
          JSON.stringify({
            llmToken: "local-refreshed-jwt-token",
            tokenExpiresAt: freshExpiresAt
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }
      return origFetch(input as Parameters<typeof fetch>[0], init);
    }) as typeof fetch);

    try {
      const expiredCtx: ManagedRuntimeContext = {
        managed: true,
        allowLocalCustomProviders: true,
        llmGatewayBaseUrl: "http://control-plane.local:17721/llm",
        llmToken: "local-expired-jwt-token",
        tokenExpiresAt: new Date(Date.now() - 30_000).toISOString(),
        models: []
      };

      const res = await server.app.inject({
        method: "POST",
        url: "/internal/runtime-context",
        payload: expiredCtx
      });
      expect(res.statusCode).toBe(200);

      const settingsService = (
        server.engine as unknown as {
          settingsService: {
            getManagedTokenResolver: () => (opts?: { forceRefresh?: boolean }) => Promise<string | undefined>;
          };
        }
      ).settingsService;
      const resolvedToken = await settingsService.getManagedTokenResolver()();

      expect(resolvedToken).toBe("local-refreshed-jwt-token");
      expect(refreshRequests).toEqual([
        {
          url: "http://control-plane.local:17721/api/auth/llm-token/refresh",
          body: { currentLlmToken: "local-expired-jwt-token" },
          internalTokenHeader: null
        }
      ]);
      expect(server.engine.getManagedContext()?.llmToken).toBe("local-refreshed-jwt-token");
      expect(server.engine.getManagedContext()?.tokenExpiresAt).toBe(freshExpiresAt);
    } finally {
      await server.close();
      await driver.close();
    }
  });

  it("still uses /api/auth/llm-token/refresh when local desktop daemon enables internalToken and allows trusted CORS OPTIONS preflight", async () => {
    const driver = createLocalDriver({
      workspaceRoot: process.cwd(),
      dbPath: ":memory:",
      enableBrowser: false
    });
    const localInternalToken = "desktop-local-daemon-secret-token";
    const server = await createHarnessServer({
      driver,
      internalToken: localInternalToken,
      allowLocalCustomProviders: true
    });

    const refreshRequests: Array<{ url: string; internalTokenHeader: string | null }> = [];
    const freshExpiresAt = new Date(Date.now() + 900_000).toISOString();
    const origFetch = globalThis.fetch;
    vi.spyOn(globalThis, "fetch").mockImplementation((async (input: unknown, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : "";
      if (url === "http://control-plane.local:17721/api/auth/llm-token/refresh") {
        const headers = new Headers(init?.headers);
        refreshRequests.push({
          url,
          internalTokenHeader: headers.get("x-harness-internal-token")
        });
        return new Response(
          JSON.stringify({
            llmToken: "local-refreshed-with-daemon-token",
            tokenExpiresAt: freshExpiresAt
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }
      return origFetch(input as Parameters<typeof fetch>[0], init);
    }) as typeof fetch);

    try {
      // 1. 可信桌面源 CORS 预检（不含 X-Harness-Internal-Token）不得被 401 误拒
      const preflightOk = await server.app.inject({
        method: "OPTIONS",
        url: "/rpc",
        headers: {
          origin: "http://tauri.localhost",
          "access-control-request-method": "POST",
          "access-control-request-headers": "content-type, x-harness-internal-token"
        }
      });
      expect(preflightOk.statusCode).toBe(204);

      // 非法跨站来源依然被 403 拒绝
      const preflightEvil = await server.app.inject({
        method: "OPTIONS",
        url: "/rpc",
        headers: {
          origin: "https://evil.example.com",
          "access-control-request-method": "POST"
        }
      });
      expect(preflightEvil.statusCode).toBe(403);

      // 2. 受保护端点仍要求携带桌面本地 internalToken
      const expiredCtx: ManagedRuntimeContext = {
        managed: true,
        allowLocalCustomProviders: true,
        llmGatewayBaseUrl: "http://control-plane.local:17721/llm",
        llmToken: "local-expired-jwt-token-2",
        tokenExpiresAt: new Date(Date.now() - 30_000).toISOString(),
        models: []
      };
      const unauthRes = await server.app.inject({
        method: "POST",
        url: "/internal/runtime-context",
        payload: expiredCtx
      });
      expect(unauthRes.statusCode).toBe(401);

      const authRes = await server.app.inject({
        method: "POST",
        url: "/internal/runtime-context",
        headers: { "x-harness-internal-token": localInternalToken },
        payload: expiredCtx
      });
      expect(authRes.statusCode).toBe(200);

      // 3. 本地守护进程续期中控短期 LLM 令牌时必须走 /api/auth/llm-token/refresh，且不透传桌面本地 internalToken
      const settingsService = (
        server.engine as unknown as {
          settingsService: {
            getManagedTokenResolver: () => (opts?: { forceRefresh?: boolean }) => Promise<string | undefined>;
          };
        }
      ).settingsService;
      const resolvedToken = await settingsService.getManagedTokenResolver()();
      expect(resolvedToken).toBe("local-refreshed-with-daemon-token");
      expect(refreshRequests).toEqual([
        {
          url: "http://control-plane.local:17721/api/auth/llm-token/refresh",
          internalTokenHeader: null
        }
      ]);
    } finally {
      await server.close();
      await driver.close();
    }
  });
});
