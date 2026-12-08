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
});
