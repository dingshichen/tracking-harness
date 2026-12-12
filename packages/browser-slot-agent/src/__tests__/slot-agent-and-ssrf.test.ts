import http from "node:http";
import net from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocket, WebSocketServer } from "ws";

async function getFreeTcpPort(): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const srv = net.createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}
import {
  assertSafeBrowserUrl,
  BrowserSlotAgent,
  isRestrictedIpAddress,
  PlaywrightBrowserSlotLauncher,
  resolveAndAssertSafeHost,
  startLocalEgressSsrfProxy,
  type BrowserSlotLauncher,
  type BrowserSlotProcessController,
  type BrowserStorageState
} from "../index.js";

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

function createFakeProcessController(): BrowserSlotProcessController & { events: string[] } {
  let xvfb = false;
  let vnc = false;
  const events: string[] = [];
  return {
    events,
    isXvfbRunning: () => xvfb,
    isVncRunning: () => vnc,
    ensureXvfb: async (display) => {
      events.push(`xvfb:start:${display}`);
      xvfb = true;
    },
    startVnc: async (display, vncPort, novncPort) => {
      events.push(`vnc:start:${display}:${vncPort}:${novncPort}`);
      vnc = true;
    },
    stopVnc: async () => {
      if (vnc) events.push("vnc:stop");
      vnc = false;
    },
    stopAll: async () => {
      events.push("all:stop");
      vnc = false;
      xvfb = false;
    }
  };
}

describe("BrowserSlotAgent security, SSRF egress proxy & real Chromium lifecycle", () => {
  it("blocks private, loopback, metadata, compressed IPv4-mapped IPv6, and DNS-rebinding targets", async () => {
    expect(isRestrictedIpAddress("127.0.0.1")).toBe(true);
    expect(isRestrictedIpAddress("169.254.169.254")).toBe(true);
    expect(isRestrictedIpAddress("10.0.0.1")).toBe(true);
    expect(isRestrictedIpAddress("172.16.5.1")).toBe(true);
    expect(isRestrictedIpAddress("192.168.1.2")).toBe(true);
    expect(isRestrictedIpAddress("100.64.0.1")).toBe(true);
    expect(isRestrictedIpAddress("::1")).toBe(true);
    expect(isRestrictedIpAddress("::")).toBe(true);
    expect(isRestrictedIpAddress("fe80::1")).toBe(true);
    expect(isRestrictedIpAddress("fd00:ec2::254")).toBe(true);
    expect(isRestrictedIpAddress("::ffff:127.0.0.1")).toBe(true);
    expect(isRestrictedIpAddress("::ffff:7f00:1")).toBe(true);
    expect(isRestrictedIpAddress("::ffff:a9fe:a9fe")).toBe(true);
    expect(isRestrictedIpAddress("::127.0.0.1")).toBe(true);
    expect(isRestrictedIpAddress("::169.254.169.254")).toBe(true);
    expect(isRestrictedIpAddress("64:ff9b::7f00:1")).toBe(true);
    expect(isRestrictedIpAddress("64:ff9b:1::1")).toBe(true);
    expect(isRestrictedIpAddress("2001:0::1")).toBe(true);
    expect(isRestrictedIpAddress("93.184.216.34")).toBe(false);

    expect(() => assertSafeBrowserUrl("http://[::ffff:7f00:1]/secret")).toThrow();
    expect(() => assertSafeBrowserUrl("http://[::ffff:169.254.169.254]/latest")).toThrow();
    expect(() => assertSafeBrowserUrl("http://th-sandbox-abc:14310/rpc")).toThrow();
    expect(() => assertSafeBrowserUrl("http://th-browser-slot_1:14320/internal/health")).toThrow();
    expect(() => assertSafeBrowserUrl("http://metadata.google.internal/")).toThrow();
    expect(assertSafeBrowserUrl("https://example.com/ok")).toBe("https://example.com/ok");

    // DNS 解析到私网地址时拦截（防 DNS Rebinding）
    await expect(
      resolveAndAssertSafeHost("evil-rebind.example", {
        dnsLookup: async () => [{ address: "169.254.169.254", family: 4 }]
      })
    ).rejects.toThrow(/受保护的内网或元数据/);

    const safeResolved = await resolveAndAssertSafeHost("public.example", {
      dnsLookup: async () => [{ address: "93.184.216.34", family: 4 }]
    });
    expect(safeResolved.address).toBe("93.184.216.34");
  });

  it("enforces token-authenticated CDP/VNC WebSocket proxy on port 14320 and hides leaseId from unauthenticated health", async () => {
    // 本地模拟 127.0.0.1 CDP 与 noVNC 上游 WS
    const mockCdpServer = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    mockCdpServer.on("connection", (ws) => {
      ws.on("message", (msg) => ws.send(`cdp-echo:${msg.toString()}`));
    });
    const mockVncServer = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    mockVncServer.on("connection", (ws) => {
      ws.on("message", (msg) => ws.send(`vnc-echo:${msg.toString()}`));
    });
    await Promise.all([
      new Promise<void>((r) => mockCdpServer.once("listening", () => r())),
      new Promise<void>((r) => mockVncServer.once("listening", () => r()))
    ]);
    cleanups.push(async () => {
      await new Promise<void>((r) => mockCdpServer.close(() => r()));
      await new Promise<void>((r) => mockVncServer.close(() => r()));
    });

    const cdpPort = (mockCdpServer.address() as { port: number }).port;
    const vncPort = (mockVncServer.address() as { port: number }).port;

    const procCtrl = createFakeProcessController();
    const launcher: BrowserSlotLauncher = {
      launch: async () => ({
        cdpWsUrl: `ws://127.0.0.1:${cdpPort}/devtools/browser/local-only`,
        exportStorageState: async () => ({
          cookies: [{ name: "sid", value: "tok1", domain: "example.com" }],
          origins: []
        }),
        close: async () => {}
      })
    };

    const agent = new BrowserSlotAgent({
      slotId: "slot-sec-1",
      host: "127.0.0.1",
      port: 0,
      internalToken: "super-slot-secret",
      advertiseHost: "127.0.0.1",
      localVncWsUrl: `ws://127.0.0.1:${vncPort}`,
      processController: procCtrl,
      browserLauncher: launcher
    });
    const { url } = await agent.listen();
    cleanups.push(() => agent.close());

    const authHeaders = {
      "Content-Type": "application/json",
      "x-browser-slot-token": "super-slot-secret"
    };

    // 打开会话
    const openRes = await fetch(`${url}/internal/session/open`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ leaseId: "lease_sec_1" })
    });
    expect(openRes.status).toBe(200);
    const openJson = (await openRes.json()) as { cdpWsUrl: string };
    expect(openJson.cdpWsUrl).toContain("/internal/cdp/lease_sec_1");

    // 无鉴权 /internal/health 不暴露 leaseId；/internal/status 需鉴权且包含 leaseId
    const health = (await (await fetch(`${url}/internal/health`)).json()) as Record<string, unknown>;
    expect(health.status).toBe("leased");
    expect("leaseId" in health).toBe(false);

    const statusUnauth = await fetch(`${url}/internal/status`);
    expect(statusUnauth.status).toBe(401);
    const statusAuth = (await (
      await fetch(`${url}/internal/status`, { headers: authHeaders })
    ).json()) as { leaseId: string };
    expect(statusAuth.leaseId).toBe("lease_sec_1");

    // 无 Token 直连 CDP 代理被 401 拒绝
    await expect(
      new Promise<void>((resolve, reject) => {
        const ws = new WebSocket(openJson.cdpWsUrl);
        ws.once("open", () => {
          ws.close();
          resolve();
        });
        ws.once("error", reject);
      })
    ).rejects.toThrow(/401/);

    // 带 Token 但错误 leaseId 被 409 拒绝
    await expect(
      new Promise<void>((resolve, reject) => {
        const wrongUrl = openJson.cdpWsUrl.replace("lease_sec_1", "lease_other");
        const ws = new WebSocket(wrongUrl, {
          headers: { "x-browser-slot-token": "super-slot-secret" }
        });
        ws.once("open", () => {
          ws.close();
          resolve();
        });
        ws.once("error", reject);
      })
    ).rejects.toThrow(/409/);

    // 带正确 Token 与 leaseId 可通过 14320 隧道透传 CDP
    const cdpReply = await new Promise<string>((resolve, reject) => {
      const ws = new WebSocket(openJson.cdpWsUrl, {
        headers: { "x-browser-slot-token": "super-slot-secret" }
      });
      ws.once("open", () => ws.send("ping-cdp"));
      ws.once("message", (d) => {
        ws.close();
        resolve(d.toString());
      });
      ws.once("error", reject);
    });
    expect(cdpReply).toBe("cdp-echo:ping-cdp");

    // 开启接管并验证受鉴权 VNC 隧道
    const tkOpen = await fetch(`${url}/internal/takeover/open`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ leaseId: "lease_sec_1" })
    });
    expect(tkOpen.status).toBe(200);
    const tkJson = (await tkOpen.json()) as { vncWsUrl: string };
    expect(tkJson.vncWsUrl).toContain("/internal/vnc/lease_sec_1");

    const vncReply = await new Promise<string>((resolve, reject) => {
      const ws = new WebSocket(tkJson.vncWsUrl, {
        headers: { "x-browser-slot-token": "super-slot-secret" }
      });
      ws.once("open", () => ws.send("ping-vnc"));
      ws.once("message", (d) => {
        ws.close();
        resolve(d.toString());
      });
      ws.once("error", reject);
    });
    expect(vncReply).toBe("vnc-echo:ping-vnc");

    // 关闭接管后立即拒绝新 VNC 连接
    await fetch(`${url}/internal/takeover/close`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ leaseId: "lease_sec_1" })
    });
    await expect(
      new Promise<void>((resolve, reject) => {
        const ws = new WebSocket(tkJson.vncWsUrl, {
          headers: { "x-browser-slot-token": "super-slot-secret" }
        });
        ws.once("open", () => {
          ws.close();
          resolve();
        });
        ws.once("error", reject);
      })
    ).rejects.toThrow(/409/);

    // 漏传 leaseId 的控制端点必须被 400 拒绝，严禁跳过租约匹配校验（P1-10）
    for (const ep of [
      "/internal/takeover/open",
      "/internal/takeover/close",
      "/internal/session/export-state",
      "/internal/session/close"
    ]) {
      const missingRes = await fetch(`${url}${ep}`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({})
      });
      expect(missingRes.status).toBe(400);
    }

    // 监听非回环地址（0.0.0.0）但未配置 Token 时必须 fail-closed 拒绝启动（P1-10）
    const unauthNonLoopback = new BrowserSlotAgent({
      slotId: "slot-fail-closed",
      host: "0.0.0.0",
      port: 0,
      internalToken: ""
    });
    await expect(unauthNonLoopback.listen()).rejects.toThrow(/BROWSER_SLOT_INTERNAL_TOKEN/);
  });

  it("blocks internal slot ports even when loopback is allowlisted and forwards validated IP to upstream proxy (P1-6 & P1-7)", async () => {
    const seenUpstreamPaths: string[] = [];
    const fakeUpstream = http.createServer((req, res) => {
      seenUpstreamPaths.push(req.url ?? "");
      res.writeHead(200, { "Content-Type": "text/plain" });
      res.end("upstream-ok");
    });
    await new Promise<void>((r) => fakeUpstream.listen(0, "127.0.0.1", () => r()));
    cleanups.push(() => new Promise<void>((r) => fakeUpstream.close(() => r())));
    const upPort = (fakeUpstream.address() as { port: number }).port;

    const proxy = await startLocalEgressSsrfProxy({
      allowlistHosts: ["127.0.0.1", "localhost"],
      blockedLocalPorts: [9222, 14320],
      upstreamProxyUrl: `http://127.0.0.1:${upPort}`,
      dnsLookup: async () => [{ address: "93.184.216.34", family: 4 }]
    });
    cleanups.push(() => proxy.close());

    // 即使 127.0.0.1 在白名单内，也必须硬拦截 9222 / 14320 / 代理自身端口
    for (const forbiddenPort of [9222, 14320, proxy.port]) {
      const st = await new Promise<number>((resolve, reject) => {
        const req = http.request(
          {
            host: "127.0.0.1",
            port: proxy.port,
            method: "GET",
            path: `http://127.0.0.1:${forbiddenPort}/json/version`
          },
          (res) => resolve(res.statusCode ?? 0)
        );
        req.on("error", reject);
        req.end();
      });
      expect(st).toBe(403);
    }

    // 非 CONNECT 明文代理必须拦截 https: 协议降级
    const httpsPlainStatus = await new Promise<number>((resolve, reject) => {
      const req = http.request(
        {
          host: "127.0.0.1",
          port: proxy.port,
          method: "GET",
          path: "https://example.com/secret"
        },
        (res) => resolve(res.statusCode ?? 0)
      );
      req.on("error", reject);
      req.end();
    });
    expect(httpsPlainStatus).toBe(403);

    // 走 upstreamProxy 时必须用已校验的 resolved IP 替代原始域名，阻断上游二次 DNS Rebinding
    const okStatus = await new Promise<number>((resolve, reject) => {
      const req = http.request(
        {
          host: "127.0.0.1",
          port: proxy.port,
          method: "GET",
          path: "http://rebind-check.example/hello"
        },
        (res) => resolve(res.statusCode ?? 0)
      );
      req.on("error", reject);
      req.end();
    });
    expect(okStatus).toBe(200);
    expect(seenUpstreamPaths[0]).toBe("http://93.184.216.34/hello");
  });

  it("runs real Chromium over authenticated slot CDP proxy, blocks 302 SSRF via built-in egress proxy, and preserves storageState across newPage() and next lease", async () => {
    // 1. 启动本地测试站点（通过白名单仅放行 127.0.0.1 中的本测试服务 hostname，同时测试重定向到 169.254.169.254 被拦截）
    const site = http.createServer((req, res) => {
      if (req.url === "/set-login") {
        res.writeHead(200, {
          "Content-Type": "text/html; charset=utf-8",
          "Set-Cookie": "auth_sid=real_cookie_999; Path=/"
        });
        res.end(
          `<html><head><title>登录成功页</title></head><body><div id="msg">logged-in</div><script>localStorage.setItem("auth_ls","ls_token_888");</script></body></html>`
        );
        return;
      }
      if (req.url === "/check-login") {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(
          `<html><body><div id="state"></div><script>document.getElementById("state").textContent="ck="+document.cookie+"|ls="+localStorage.getItem("auth_ls");</script></body></html>`
        );
        return;
      }
      if (req.url === "/redir-ssrf") {
        res.writeHead(302, { Location: "http://169.254.169.254/latest/meta-data/" });
        res.end();
        return;
      }
      res.writeHead(200, { "Content-Type": "text/plain" });
      res.end("ok");
    });
    await new Promise<void>((r) => site.listen(0, "127.0.0.1", () => r()));
    cleanups.push(() => new Promise<void>((r) => site.close(() => r())));
    const sitePort = (site.address() as { port: number }).port;
    const siteBase = `http://127.0.0.1:${sitePort}`;

    // 先验证独立 egress proxy 能阻断私网/元数据 HTTP 请求
    const standaloneProxy = await startLocalEgressSsrfProxy();
    cleanups.push(() => standaloneProxy.close());
    const blockedStatus = await new Promise<number>((resolve, reject) => {
      const req = http.request(
        {
          host: "127.0.0.1",
          port: standaloneProxy.port,
          method: "GET",
          path: "http://169.254.169.254/latest/meta-data/"
        },
        (res) => resolve(res.statusCode ?? 0)
      );
      req.on("error", reject);
      req.end();
    });
    expect(blockedStatus).toBe(403);

    // 2. 启动真实 BrowserSlotAgent + 真实 PlaywrightBrowserSlotLauncher（动态分配 CDP 端口防并发冲突）
    const dynamicCdpPort = await getFreeTcpPort();
    const procCtrl = createFakeProcessController();
    const launcher = new PlaywrightBrowserSlotLauncher({
      headless: true,
      allowlistHosts: ["127.0.0.1"]
    });
    const agent = new BrowserSlotAgent({
      slotId: "slot-real-1",
      host: "127.0.0.1",
      port: 0,
      cdpPort: dynamicCdpPort,
      internalToken: "real-slot-token",
      advertiseHost: "127.0.0.1",
      processController: procCtrl,
      browserLauncher: launcher
    });
    const { url } = await agent.listen();
    cleanups.push(() => agent.close());

    const headers = {
      "Content-Type": "application/json",
      "x-browser-slot-token": "real-slot-token"
    };

    // 3. 租约 1：打开真实浏览器、通过鉴权 CDP 隧道访问并写入登录态、验证 302 跳转元数据被代理拦截
    const open1 = (await (
      await fetch(`${url}/internal/session/open`, {
        method: "POST",
        headers,
        body: JSON.stringify({ leaseId: "real_lease_1" })
      })
    ).json()) as { cdpWsUrl: string };

    const { chromium } = await import("playwright");
    const cdp1 = await chromium.connectOverCDP(open1.cdpWsUrl, {
      headers: { "x-browser-slot-token": "real-slot-token" }
    });
    const page1 = cdp1.contexts()[0]!.pages()[0]!;
    await page1.goto(`${siteBase}/set-login`, { waitUntil: "domcontentloaded" });
    expect(await page1.innerText("#msg")).toBe("logged-in");

    // 302 重定向到 169.254.169.254 必须被槽位内置 SSRF 代理返回 403 拦截（无空分支假通过）
    let redirError: unknown = null;
    const redirRes = await page1.goto(`${siteBase}/redir-ssrf`).catch((err) => {
      redirError = err;
      return null;
    });
    if (redirRes) {
      expect(redirRes.status()).toBe(403);
    } else {
      expect(redirError).toBeTruthy();
    }

    // 关闭租约 1 并导出登录态（不含内部哨兵 key）
    const close1 = (await (
      await fetch(`${url}/internal/session/close`, {
        method: "POST",
        headers,
        body: JSON.stringify({ leaseId: "real_lease_1" })
      })
    ).json()) as { storageState?: BrowserStorageState };
    await cdp1.close().catch(() => {});

    expect(close1.storageState).toBeTruthy();
    expect(close1.storageState!.cookies.some((c) => c.name === "auth_sid")).toBe(true);
    const originJson = JSON.stringify(close1.storageState!.origins);
    expect(originJson).toContain("auth_ls");
    expect(originJson).not.toContain("__th_ss_init__");

    // 4. 租约 2：注入导出的 storageState，验证首标签页和 newPage() 均完整复用 Cookie + localStorage（修复 P1-8）
    const open2 = (await (
      await fetch(`${url}/internal/session/open`, {
        method: "POST",
        headers,
        body: JSON.stringify({ leaseId: "real_lease_2", storageState: close1.storageState })
      })
    ).json()) as { cdpWsUrl: string };

    const cdp2 = await chromium.connectOverCDP(open2.cdpWsUrl, {
      headers: { "x-browser-slot-token": "real-slot-token" }
    });
    const ctx2 = cdp2.contexts()[0]!;
    const p0 = ctx2.pages()[0]!;
    await p0.goto(`${siteBase}/check-login`, { waitUntil: "domcontentloaded" });
    const p0State = await p0.innerText("#state");
    expect(p0State).toContain("auth_sid=real_cookie_999");
    expect(p0State).toContain("ls=ls_token_888");

    const p1 = await ctx2.newPage();
    await p1.goto(`${siteBase}/check-login`, { waitUntil: "domcontentloaded" });
    const p1State = await p1.innerText("#state");
    expect(p1State).toContain("auth_sid=real_cookie_999");
    expect(p1State).toContain("ls=ls_token_888");

    const close2 = (await (
      await fetch(`${url}/internal/session/close`, {
        method: "POST",
        headers,
        body: JSON.stringify({ leaseId: "real_lease_2" })
      })
    ).json()) as { storageState?: BrowserStorageState };
    await cdp2.close().catch(() => {});

    // 5. 租约 3：不重访该 Origin 直接关闭，验证 Playwright 原生 setStorageState 保留历史 Origin 不被抹除（P1-8）
    const open3 = (await (
      await fetch(`${url}/internal/session/open`, {
        method: "POST",
        headers,
        body: JSON.stringify({ leaseId: "real_lease_3", storageState: close2.storageState })
      })
    ).json()) as { cdpWsUrl: string };
    expect(open3.cdpWsUrl).toContain("/internal/cdp/real_lease_3");
    const close3 = (await (
      await fetch(`${url}/internal/session/close`, {
        method: "POST",
        headers,
        body: JSON.stringify({ leaseId: "real_lease_3" })
      })
    ).json()) as { storageState?: BrowserStorageState };
    expect(JSON.stringify(close3.storageState?.origins ?? [])).toContain("ls_token_888");
  }, 45_000);
});
