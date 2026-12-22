import { describe, expect, it, vi } from "vitest";
import { createLocalDriver } from "@tracking-harness/driver-local";
import { createHarnessServer } from "../server.js";

/**
 * Issue #673 回归测试：验证受保护的 POST /internal/shutdown 端点强制校验 internalToken，
 * 并在触发后执行优雅关闭与合规临时会话清理。
 * @author ding.shichen
 */
describe("Harness server internal graceful shutdown (#673)", () => {
  it("requires internalToken on POST /internal/shutdown and triggers shutdown callback", async () => {
    const driver = createLocalDriver({
      workspaceRoot: process.cwd(),
      dbPath: ":memory:",
      enableBrowser: false
    });
    const onShutdownRequested = vi.fn();
    const server = await createHarnessServer({
      driver,
      internalToken: "desktop-daemon-secret-token",
      onShutdownRequested
    });

    try {
      // 无令牌拒绝 401
      const unauth = await server.app.inject({
        method: "POST",
        url: "/internal/shutdown",
        payload: { drainTimeoutMs: 500 }
      });
      expect(unauth.statusCode).toBe(401);
      expect(onShutdownRequested).not.toHaveBeenCalled();

      // 错误令牌拒绝 401
      const badAuth = await server.app.inject({
        method: "POST",
        url: "/internal/shutdown",
        headers: { "x-harness-internal-token": "wrong-token" },
        payload: { drainTimeoutMs: 500 }
      });
      expect(badAuth.statusCode).toBe(401);
      expect(onShutdownRequested).not.toHaveBeenCalled();

      // 合法令牌接受并异步触发优雅停机回调
      const okRes = await server.app.inject({
        method: "POST",
        url: "/internal/shutdown",
        headers: { "x-harness-internal-token": "desktop-daemon-secret-token" },
        payload: { drainTimeoutMs: 1200 }
      });
      expect(okRes.statusCode).toBe(200);
      expect(okRes.json()).toEqual({ ok: true, shuttingDown: true });

      await new Promise((resolve) => setImmediate(resolve));
      expect(onShutdownRequested).toHaveBeenCalledWith({ drainTimeoutMs: 1200 });
    } finally {
      await server.close();
    }
  });
});
