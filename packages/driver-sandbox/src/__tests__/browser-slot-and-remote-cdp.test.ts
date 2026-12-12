import { describe, expect, it, vi } from "vitest";
import {
  assertSafeBrowserNavigationUrl,
  createSandboxDriver,
  RemoteCdpBrowserDriver
} from "../index.js";

function createFakePage(overrides?: { isClosed?: () => boolean }) {
  return {
    isClosed: overrides?.isClosed ?? (() => false),
    goto: vi.fn(async () => {}),
    url: () => "https://example.com/dashboard",
    title: async () => "仪表盘",
    innerText: async () => "总览指标 99%",
    content: async () => "<html><body>OK</body></html>",
    locator: () => ({ count: async () => 0 }),
    screenshot: vi.fn(async () => Buffer.from("fake-jpeg-bytes")),
    click: vi.fn(async () => {}),
    fill: vi.fn(async () => {}),
    mouse: { wheel: vi.fn(async () => {}) },
    keyboard: { press: vi.fn(async () => {}) },
    waitForTimeout: vi.fn(async () => {})
  };
}

describe("RemoteCdpBrowserDriver", () => {
  it("lazily acquires remote lease, passes auth headers to connectOverCDP, releases before closing CDP, and derives per-ticket scope", async () => {
    expect(() => assertSafeBrowserNavigationUrl("file:///etc/passwd")).toThrow();
    expect(() => assertSafeBrowserNavigationUrl("javascript:alert(1)")).toThrow();
    expect(assertSafeBrowserNavigationUrl("https://example.com/app")).toBe(
      "https://example.com/app"
    );

    const events: string[] = [];
    const calls: Array<{ url: string; body: Record<string, unknown>; headers: Record<string, string> }> = [];
    const fakeFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      const headers = (init?.headers ?? {}) as Record<string, string>;
      calls.push({ url, body, headers });

      if (url.endsWith("/acquire")) {
        events.push("fetch:acquire");
        return new Response(
          JSON.stringify({
            leaseId: `lease_${String(body.ticketId ?? "main")}`,
            cdpWsUrl: "ws://control-plane:17721/internal/browser/leases/lease_t1/cdp",
            vncUrl: "ws://control-plane:17721/vnc/lease/lease_t1",
            channel: "vnc"
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      if (url.endsWith("/takeover/open")) {
        events.push("fetch:takeover_open");
        return new Response(
          JSON.stringify({
            leaseId: "lease_t1",
            vncUrl: "ws://control-plane:17721/vnc/lease/lease_t1",
            channel: "vnc",
            expiresAt: "2026-12-12T12:00:00.000Z"
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      if (url.endsWith("/release")) {
        events.push("fetch:release");
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" }
      });
    });

    const fakePage = createFakePage();
    const fakeBrowser = {
      isConnected: () => true,
      contexts: () => [{ pages: () => [fakePage], newPage: async () => fakePage }],
      newContext: async () => ({ pages: () => [fakePage], newPage: async () => fakePage }),
      close: vi.fn(async () => {
        events.push("browser:close");
      })
    };

    const connectSpy = vi.fn(async (_ws: string, _opts?: { headers?: Record<string, string> }) => {
      return fakeBrowser as unknown as import("playwright").Browser;
    });

    const rootDriver = new RemoteCdpBrowserDriver({
      controlPlaneUrl: "http://control-plane:17721",
      internalToken: "sb-token",
      fetchImpl: fakeFetch as unknown as typeof fetch,
      connectOverCdp: connectSpy
    });

    const workerDriver = rootDriver.withLeaseScope({
      scopeKind: "bot",
      scopeId: "bot_1",
      ticketId: "t1",
      callbackToken: "cb-hmac-token"
    });

    expect(calls).toHaveLength(0);

    const nav = await workerDriver.navigate("https://example.com/dashboard");
    expect(nav.title).toBe("仪表盘");
    expect(calls[0]?.url).toContain("/internal/browser/leases/acquire");
    expect(calls[0]?.headers["x-superagent-callback-token"]).toBe("cb-hmac-token");
    // 验证 connectOverCDP 必须透传认证 Header 给中控受控 CDP 代理
    expect(connectSpy).toHaveBeenCalledWith(
      "ws://control-plane:17721/internal/browser/leases/lease_t1/cdp",
      {
        headers: {
          "x-superagent-callback-token": "cb-hmac-token",
          "x-harness-internal-token": "sb-token"
        }
      }
    );

    const shot = await workerDriver.screenshot({ format: "jpeg" });
    expect(shot.mimeType).toBe("image/jpeg");
    expect(shot.base64).toBe(Buffer.from("fake-jpeg-bytes").toString("base64"));

    expect(workerDriver.isTakeoverActive?.()).toBe(false);
    const tk = await workerDriver.beginTakeover?.("login", "https://example.com/login");
    expect(tk?.leaseId).toBe("lease_t1");
    expect(workerDriver.isTakeoverActive?.()).toBe(true);

    await workerDriver.endTakeover?.("resumed");
    expect(workerDriver.isTakeoverActive?.()).toBe(false);
    await workerDriver.close();

    // 验证先释放租约导出 storageState，再关闭本地 CDP 连接（修复 P1-9）
    expect(events.indexOf("fetch:release")).toBeGreaterThan(-1);
    expect(events.indexOf("browser:close")).toBeGreaterThan(events.indexOf("fetch:release"));
  });

  it("reuses existing lease when page closes or reconnects over CDP without leaking leases (P1-7)", async () => {
    let acquireCount = 0;
    let releaseCount = 0;
    const fakeFetch = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith("/acquire")) {
        acquireCount += 1;
        return new Response(
          JSON.stringify({
            leaseId: `lease_${acquireCount}`,
            cdpWsUrl: `ws://control-plane:17721/internal/browser/leases/lease_${acquireCount}/cdp`
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      if (url.endsWith("/release")) {
        releaseCount += 1;
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });

    let page1Closed = false;
    let browserConnected = true;
    const page1 = createFakePage({ isClosed: () => page1Closed });
    const page2 = createFakePage();
    const newPageSpy = vi.fn(async () => page2);
    const ctx = {
      pages: () => (page1Closed ? [] : [page1]),
      newPage: newPageSpy
    };
    const fakeBrowser = {
      isConnected: () => browserConnected,
      contexts: () => [ctx],
      newContext: async () => ctx,
      close: vi.fn(async () => {})
    };

    const connectSpy = vi.fn(async () => fakeBrowser as unknown as import("playwright").Browser);
    const driver = new RemoteCdpBrowserDriver({
      controlPlaneUrl: "http://control-plane:17721",
      internalToken: "tok",
      fetchImpl: fakeFetch as unknown as typeof fetch,
      connectOverCdp: connectSpy
    });

    await driver.navigate("https://example.com/a");
    expect(acquireCount).toBe(1);

    // 1. 仅标签页关闭但浏览器仍连接：应在原上下文开新页，不重复 acquire
    page1Closed = true;
    await driver.navigate("https://example.com/b");
    expect(acquireCount).toBe(1);
    expect(newPageSpy).toHaveBeenCalledTimes(1);

    // 2. CDP 断连（如蓝绿切流）：先尝试按原 lease_1 的 cdpWsUrl 原地重连，仍不重复 acquire
    browserConnected = false;
    connectSpy.mockImplementationOnce(async () => {
      browserConnected = true;
      return fakeBrowser as unknown as import("playwright").Browser;
    });
    await driver.navigate("https://example.com/c");
    expect(acquireCount).toBe(1);
    expect(releaseCount).toBe(0);

    // 3. 若原地重连失败：必须先释放旧租约再申请新租约，防止旧租约泄漏
    browserConnected = false;
    connectSpy.mockRejectedValueOnce(new Error("410 Gone"));
    connectSpy.mockImplementationOnce(async () => {
      browserConnected = true;
      return fakeBrowser as unknown as import("playwright").Browser;
    });
    await driver.navigate("https://example.com/d");
    expect(releaseCount).toBe(1);
    expect(acquireCount).toBe(2);

    await driver.close();
  });

  it("propagates beginTakeover failure without entering takeover state (P1-10) and works with enableDesktop=false", async () => {
    const fakePage = createFakePage();
    const fakeBrowser = {
      isConnected: () => true,
      contexts: () => [{ pages: () => [fakePage], newPage: async () => fakePage }],
      newContext: async () => ({ pages: () => [fakePage], newPage: async () => fakePage }),
      close: vi.fn(async () => {})
    };
    const fakeFetch = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith("/acquire")) {
        return new Response(
          JSON.stringify({
            leaseId: "lease_err",
            cdpWsUrl: "ws://control-plane:17721/internal/browser/leases/lease_err/cdp"
          }),
          { status: 200 }
        );
      }
      if (url.endsWith("/takeover/open")) {
        return new Response(JSON.stringify({ error: "VNC failed to start" }), { status: 500 });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });

    const driver = new RemoteCdpBrowserDriver({
      controlPlaneUrl: "http://control-plane:17721",
      internalToken: "tok",
      fetchImpl: fakeFetch as unknown as typeof fetch,
      connectOverCdp: async () => fakeBrowser as unknown as import("playwright").Browser
    });

    await expect(driver.beginTakeover("login", "https://example.com/login")).rejects.toThrow(
      /VNC failed/
    );
    expect(driver.isTakeoverActive()).toBe(false);
    await driver.close();

    const drv = createSandboxDriver({
      sandboxId: "th-sandbox-bot_rt_1",
      enableDesktop: false,
      browserMode: "remote_pool",
      browserPoolControlUrl: "http://control-plane:17721",
      internalToken: "tok"
    });
    expect(drv.browser).toBeDefined();
    expect(drv.browser?.isGuiCapable).toBe(true);
  });
});
