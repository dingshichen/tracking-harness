import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import WebSocket, { WebSocketServer } from "ws";
import type {
  AuthTokensResponse,
  ControlProviderSummary,
  HarnessEventEnvelope,
  IBrowserDriver
} from "@tracking-harness/protocol";
import { createLocalDriver } from "@tracking-harness/driver-local";
import { createHarnessServer } from "@tracking-harness/harness-server";
import {
  createControlPlaneServer,
  type ISandboxLifecycleManager,
  type SandboxEndpointInfo
} from "../index.js";
import { rewriteVncUrls } from "../routes/gateway-proxy-routes.js";
import { cleanups, registerControlPlaneCleanup } from "./helpers/control-plane-helpers.js";

registerControlPlaneCleanup();

describe("apps/control-plane one-time VNC tickets & human takeover", () => {
  it("enforces one-time VNC tickets, rewrites internal VNC endpoints across RPC/WS/SSE, and supports cross-device Human Takeover resolve (#171)", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "th-cp-vnc-takeover-"));

    // 1. 启动模拟沙箱 x11vnc/websockify WebSocket 服务端，验证首帧缓冲、双向透传与票据隔离
    const mockVncConnections: number[] = [];
    const mockVncWss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
    await new Promise<void>((resolve) => mockVncWss.once("listening", () => resolve()));
    const vncAddr = mockVncWss.address();
    const mockVncPort = typeof vncAddr === "object" && vncAddr ? vncAddr.port : 0;
    const internalVncWsUrl = `ws://127.0.0.1:${mockVncPort}/websockify`;

    mockVncWss.on("connection", (sock) => {
      mockVncConnections.push(mockVncConnections.length + 1);
      sock.send(Buffer.from("RFB 003.008\n"));
      sock.on("error", () => {});
      sock.on("message", (data, isBinary) => {
        sock.send(Buffer.concat([Buffer.from("ECHO:"), Buffer.isBuffer(data) ? data : Buffer.from(String(data))]), {
          binary: isBinary
        });
      });
    });

    // 2. 自定义沙箱管理器：为沙箱注入 isGuiCapable=true 且内网 VNC 端点为带 /websockify 的地址
    const sandboxServers = new Map<
      string,
      { info: SandboxEndpointInfo; server: Awaited<ReturnType<typeof createHarnessServer>> }
    >();
    const customManager: ISandboxLifecycleManager = {
      async ensureSandbox(userId, workspaceId) {
        const existing = sandboxServers.get(workspaceId);
        if (existing) {
          existing.info.status = "running";
          return existing.info;
        }
        const wsDir = path.join(tmpDir, workspaceId);
        await fs.mkdir(wsDir, { recursive: true });
        const baseDriver = createLocalDriver({
          workspaceRoot: wsDir,
          dbPath: path.join(wsDir, "harness.db"),
          homeDir: wsDir,
          enableBrowser: false,
          hostLabel: `Cloud Sandbox (${workspaceId})`,
          environmentMode: "sandbox",
          sandboxId: `gui-sbx-${workspaceId}`
        });
        const guiBrowser: IBrowserDriver = {
          isGuiCapable: true,
          getVncEndpoint: () => internalVncWsUrl,
          navigate: async (url) => ({ url, title: "Mock", textSummary: "Mock" }),
          click: async (selector) => ({ url: "about:blank", textSummary: selector }),
          type: async (selector) => ({ url: "about:blank", textSummary: selector }),
          screenshot: async () => ({ base64: "", url: "about:blank" }),
          snapshot: async () => ({ url: "about:blank", title: "Mock", content: "", blocker: { blocked: false, url: "about:blank" } }),
          detectBlocker: async () => ({ blocked: false, url: "about:blank" }),
          close: async () => {}
        };
        const driver = { ...baseDriver, browser: guiBrowser };
        const internalToken = crypto.randomBytes(16).toString("hex");
        const srv = await createHarnessServer({
          driver,
          internalToken,
          allowLocalCustomProviders: false
        });
        const srvUrl = await srv.listen(0, "127.0.0.1");
        const info: SandboxEndpointInfo = {
          sandboxId: `gui-sbx-${workspaceId}`,
          workspaceId,
          userId,
          status: "running",
          serverUrl: srvUrl,
          vncWsUrl: internalVncWsUrl,
          internalToken,
          createdAt: new Date().toISOString()
        };
        sandboxServers.set(workspaceId, { info, server: srv });
        return info;
      },
      async stopSandbox(workspaceId) {
        const item = sandboxServers.get(workspaceId);
        if (!item) return false;
        await item.server.close();
        sandboxServers.delete(workspaceId);
        return true;
      },
      async listSandboxes() {
        return Array.from(sandboxServers.values()).map((x) => x.info);
      },
      async getSandbox(workspaceId) {
        return sandboxServers.get(workspaceId)?.info ?? null;
      },
      async close() {
        for (const item of sandboxServers.values()) {
          await item.server.close();
        }
        sandboxServers.clear();
      }
    };

    const cp = await createControlPlaneServer({
      sandboxManager: customManager,
      wsTicketTtlSec: 1
    });
    const baseUrl = await cp.listen(0, "127.0.0.1");
    cleanups.push(async () => {
      await cp.close();
      for (const client of mockVncWss.clients) {
        client.terminate();
      }
      await new Promise<void>((resolve) => mockVncWss.close(() => resolve()));
      await fs.rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    });

    // 先验证 rewriteVncUrls 单元测试级重写覆盖（含容器域名、/websockify、旧 ticket、https -> wss）
    const rewrittenSample = rewriteVncUrls(
      JSON.stringify({
        vncUrl: "ws://th-sandbox-ws_1:6080/websockify?ticket=stale_secret",
        vncEndpoint: "ws://127.0.0.1:6080/websockify"
      }),
      { headers: { host: "portal.example.com", "x-forwarded-proto": "https, http" } },
      "ws-rewrite-1",
      "ws://th-sandbox-ws_1:6080/websockify"
    );
    expect(rewrittenSample).toBe(
      JSON.stringify({
        vncUrl: "wss://portal.example.com/vnc/ws-rewrite-1",
        vncEndpoint: "wss://portal.example.com/vnc/ws-rewrite-1"
      })
    );

    const bootRes = await fetch(`${baseUrl}/api/auth/bootstrap`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        orgName: "VNC Takeover Org",
        email: "admin@vnc.test",
        displayName: "Admin",
        password: "Password123!"
      })
    });
    expect(bootRes.status).toBe(201);
    const adminAuth = (await bootRes.json()) as AuthTokensResponse;

    await fetch(`${baseUrl}/api/admin/providers`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${adminAuth.accessToken}`
      },
      body: JSON.stringify({ name: "Takeover Mock", type: "mock", enabled: true })
    });
    const listProv = (await (
      await fetch(`${baseUrl}/api/admin/providers`, {
        headers: { Authorization: `Bearer ${adminAuth.accessToken}` }
      })
    ).json()) as ControlProviderSummary[];
    const provId = listProv[0]!.id;

    const modelRes = await fetch(`${baseUrl}/api/admin/models`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${adminAuth.accessToken}`
      },
      body: JSON.stringify({
        providerId: provId,
        modelKey: "mock-echo-agent",
        label: "Mock Takeover Agent",
        enabled: true,
        supportsReasoning: true,
        isDefault: true
      })
    });
    expect(modelRes.status).toBe(200);

    for (const [email, displayName] of [
      ["alice@vnc.test", "Alice"],
      ["bob@vnc.test", "Bob"]
    ]) {
      await fetch(`${baseUrl}/api/admin/users`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${adminAuth.accessToken}`
        },
        body: JSON.stringify({
          email,
          displayName,
          password: "Password123!",
          orgRole: "member"
        })
      });
    }

    const loginAs = async (email: string) => {
      const r = await fetch(`${baseUrl}/api/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email, password: "Password123!" })
      });
      return (await r.json()) as AuthTokensResponse;
    };

    const aliceDevA = await loginAs("alice@vnc.test");
    const aliceDevB = await loginAs("alice@vnc.test");
    const bobAuth = await loginAs("bob@vnc.test");

    const callRpc = async (
      token: string,
      method: string,
      params: Record<string, unknown>,
      headers: Record<string, string> = {},
      id = 1
    ) => {
      const res = await fetch(`${baseUrl}/rpc`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
          ...headers
        },
        body: JSON.stringify({ jsonrpc: "2.0", id, method, params })
      });
      return {
        status: res.status,
        text: await res.text()
      };
    };

    const devAHeaders = {
      "X-Harness-Client-Id": "alice-vnc-a",
      "X-Harness-Device-Label": encodeURIComponent("设备 A")
    };
    const devBHeaders = {
      "X-Harness-Client-Id": "alice-vnc-b",
      "X-Harness-Device-Label": encodeURIComponent("设备 B")
    };

    const sessCreated = await callRpc(
      aliceDevA.accessToken,
      "session.create",
      { title: "Cross-Device Takeover Session" },
      devAHeaders,
      1
    );
    const sessionId = (JSON.parse(sessCreated.text) as { result: { id: string } }).result.id;

    const issueTicket = async (
      token: string,
      purpose: "ws" | "sse" | "vnc",
      targetSessionId = sessionId
    ) => {
      const res = await fetch(`${baseUrl}/api/auth/ws-ticket`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`
        },
        body: JSON.stringify({ purpose, sessionId: targetSessionId })
      });
      return {
        status: res.status,
        body: (await res.json()) as { ticket?: string; error?: string }
      };
    };

    const openWsSub = async (token: string, targetSessionId: string, headers: Record<string, string>) => {
      const t = await issueTicket(token, "ws", targetSessionId);
      expect(t.status).toBe(200);
      const ws = new WebSocket(`${baseUrl.replace("http://", "ws://")}/ws?ticket=${t.body.ticket}`, {
        headers
      });
      const events: HarnessEventEnvelope[] = [];
      await new Promise<void>((resolve, reject) => {
        ws.once("open", () => {
          ws.send(JSON.stringify({ type: "subscribe", sessionId: targetSessionId, afterSeq: 0 }));
        });
        ws.on("message", (buf) => {
          const msg = JSON.parse(buf.toString()) as { type?: string; envelope?: HarnessEventEnvelope };
          if (msg.type === "subscribed") resolve();
          if (msg.type === "event" && msg.envelope) events.push(msg.envelope);
        });
        ws.once("error", reject);
      });
      return { ws, events };
    };

    const waitUntil = async (cond: () => boolean | Promise<boolean>, label: string, timeoutMs = 10_000) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (await cond()) return;
        await new Promise((r) => setTimeout(r, 30));
      }
      throw new Error(`Timed out waiting for: ${label}`);
    };

    // 3. 验证 VNC WebSocket 代理票据闭环：缺票 401、错 purpose 403、跨用户 403、一次性消费不可复用、过期 401、重签成功
    const noTicketVncRes = await new Promise<{ statusCode: number }>((resolve) => {
      const ws = new WebSocket(`${baseUrl.replace("http://", "ws://")}/vnc/${sessionId}`);
      ws.once("error", () => {});
      ws.once("unexpected-response", (_req, res) => {
        res.resume();
        resolve({ statusCode: res.statusCode ?? 0 });
        ws.terminate();
      });
      ws.once("open", () => {
        resolve({ statusCode: 101 });
        ws.close();
      });
    });
    expect(noTicketVncRes.statusCode).toBe(401);

    const bobVncTicket = await issueTicket(bobAuth.accessToken, "vnc", sessionId);
    expect(bobVncTicket.status).toBe(403);

    const wsPurposeTicket = await issueTicket(aliceDevB.accessToken, "ws");
    expect(wsPurposeTicket.status).toBe(200);
    const wrongPurposeRes = await new Promise<{ statusCode: number }>((resolve) => {
      const ws = new WebSocket(
        `${baseUrl.replace("http://", "ws://")}/vnc/${sessionId}?ticket=${wsPurposeTicket.body.ticket}`
      );
      ws.once("error", () => {});
      ws.once("unexpected-response", (_req, res) => {
        res.resume();
        resolve({ statusCode: res.statusCode ?? 0 });
        ws.terminate();
      });
    });
    expect(wrongPurposeRes.statusCode).toBe(403);

    const validTicket1 = await issueTicket(aliceDevB.accessToken, "vnc");
    expect(validTicket1.status).toBe(200);
    const vncFrames: string[] = [];
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error(`VNC validTicket1 timeout, frames=${JSON.stringify(vncFrames)}`)),
        5_000
      );
      const ws = new WebSocket(
        `${baseUrl.replace("http://", "ws://")}/vnc/${sessionId}?ticket=${validTicket1.body.ticket}`
      );
      ws.once("open", () => {
        ws.send(Buffer.from("HELLO-VNC"));
      });
      ws.on("message", (data) => {
        vncFrames.push(Buffer.isBuffer(data) ? data.toString("utf8") : String(data));
        if (vncFrames.some((f) => f.includes("ECHO:HELLO-VNC"))) {
          clearTimeout(timer);
          ws.close();
          resolve();
        }
      });
      ws.once("error", (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });
    expect(vncFrames.some((f) => f.includes("RFB 003.008"))).toBe(true);

    // 同一一次性票据再次连接必须拒绝
    const replayTicketRes = await new Promise<{ statusCode: number }>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("replayTicket timeout")), 5_000);
      const ws = new WebSocket(
        `${baseUrl.replace("http://", "ws://")}/vnc/${sessionId}?ticket=${validTicket1.body.ticket}`
      );
      ws.once("error", () => {});
      ws.once("unexpected-response", (_req, res) => {
        clearTimeout(timer);
        res.resume();
        resolve({ statusCode: res.statusCode ?? 0 });
        ws.terminate();
      });
    });
    expect(replayTicketRes.statusCode).toBe(401);

    // 过期票据（wsTicketTtlSec=1）拒绝
    const expiringTicket = await issueTicket(aliceDevB.accessToken, "vnc");
    await new Promise((r) => setTimeout(r, 1250));
    const expiredRes = await new Promise<{ statusCode: number }>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("expiredTicket timeout")), 5_000);
      const ws = new WebSocket(
        `${baseUrl.replace("http://", "ws://")}/vnc/${sessionId}?ticket=${expiringTicket.body.ticket}`
      );
      ws.once("error", () => {});
      ws.once("unexpected-response", (_req, res) => {
        clearTimeout(timer);
        res.resume();
        resolve({ statusCode: res.statusCode ?? 0 });
        ws.terminate();
      });
    });
    expect(expiredRes.statusCode).toBe(401);

    // 失效后重新申请新票据可以再次连接
    const validTicket2 = await issueTicket(aliceDevB.accessToken, "vnc");
    expect(validTicket2.status).toBe(200);
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("validTicket2 timeout")), 5_000);
      const ws = new WebSocket(
        `${baseUrl.replace("http://", "ws://")}/vnc/${sessionId}?ticket=${validTicket2.body.ticket}`
      );
      ws.on("message", (data) => {
        if (data.toString().includes("RFB 003.008")) {
          clearTimeout(timer);
          ws.close();
          resolve();
        }
      });
      ws.once("error", (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });

    // 4. 设备 A 触发 Human Takeover，校验 RPC / WS / SSE 均把内网 VNC 地址改写为无票据中控路径，且设备 B 可直接交还并同步至设备 A
    const subA = await openWsSub(aliceDevA.accessToken, sessionId, devAHeaders);
    const subB = await openWsSub(aliceDevB.accessToken, sessionId, devBHeaders);

    await callRpc(
      aliceDevA.accessToken,
      "session.send",
      { sessionId, content: "[takeover] 触发人机验证码接管" },
      devAHeaders,
      2
    );

    await waitUntil(
      () =>
        subA.events.some((e) => e.event.type === "takeover.requested") &&
        subB.events.some((e) => e.event.type === "takeover.requested"),
      "takeover.requested delivered to both devices"
    );

    const wsTakeoverEv = subB.events.find((e) => e.event.type === "takeover.requested");
    expect(wsTakeoverEv?.event.type).toBe("takeover.requested");
    const expectedProxiedVnc = `ws://${new URL(baseUrl).host}/vnc/${sessionId}`;
    if (wsTakeoverEv?.event.type === "takeover.requested") {
      expect(wsTakeoverEv.event.vncUrl).toBe(expectedProxiedVnc);
      expect(wsTakeoverEv.event.vncUrl).not.toContain(String(mockVncPort));
      expect(wsTakeoverEv.event.vncUrl).not.toContain("websockify");
    }

    // RPC session.get 与 SSE 回放均不得泄露内网 VNC 地址
    const detailRpc = await callRpc(
      aliceDevB.accessToken,
      "session.get",
      { sessionId },
      devBHeaders,
      3
    );
    expect(detailRpc.text).not.toContain(`127.0.0.1:${mockVncPort}`);
    expect(detailRpc.text).not.toContain("websockify");
    expect(detailRpc.text).toContain(`/vnc/${sessionId}`);

    const sseTicket = await issueTicket(aliceDevB.accessToken, "sse");
    const sseAbort = new AbortController();
    const sseRes = await fetch(
      `${baseUrl}/events/${encodeURIComponent(sessionId)}?ticket=${sseTicket.body.ticket}&afterSeq=0`,
      { signal: sseAbort.signal }
    );
    const sseReader = sseRes.body!.getReader();
    let sseDump = "";
    const sseDecoder = new TextDecoder();
    while (!sseDump.includes("takeover.requested")) {
      const { value, done } = await sseReader.read();
      if (done) break;
      sseDump += sseDecoder.decode(value, { stream: true });
    }
    sseAbort.abort();
    await sseReader.cancel().catch(() => {});
    expect(sseDump).toContain(expectedProxiedVnc);
    expect(sseDump).not.toContain(`127.0.0.1:${mockVncPort}`);
    expect(sseDump).not.toContain("websockify");

    // 5. 设备 B 直接提交 session.resumeTakeover (resumed) -> 设备 A 实时收到 takeover.resolved 与 control.transferred -> 会话恢复并结束
    const interruptId =
      wsTakeoverEv?.event.type === "takeover.requested" ? wsTakeoverEv.event.interruptId : "";
    const resumeRes = await callRpc(
      aliceDevB.accessToken,
      "session.resumeTakeover",
      { sessionId, interruptId, resolution: "resumed", note: "Solved on device B" },
      devBHeaders,
      4
    );
    expect(resumeRes.status).toBe(200);
    expect(JSON.parse(resumeRes.text).error).toBeUndefined();

    await waitUntil(
      () =>
        subA.events.some(
          (e) =>
            e.event.type === "takeover.resolved" &&
            e.event.interruptId === interruptId &&
            e.event.resolution === "resumed"
        ) &&
        subA.events.some(
          (e) =>
            e.event.type === "control.transferred" &&
            e.event.controllerClientId === "alice-vnc-b"
        ) &&
        subA.events.some((e) => e.event.type === "session.status" && e.event.status === "idle"),
      "device A receives takeover.resolved, control.transferred and idle"
    );

    // Bob 跨用户调用 session.resumeTakeover 必须被 403 拦截
    const bobResumeRes = await callRpc(
      bobAuth.accessToken,
      "session.resumeTakeover",
      { sessionId, interruptId, resolution: "resumed" },
      { "X-Harness-Client-Id": "bob-dev" },
      5
    );
    expect(bobResumeRes.status).toBe(403);

    // 审计日志需记录 vnc.takeover.connect 与 session.takeover.resolve
    const auditVncRes = await fetch(
      `${baseUrl}/api/admin/audit-logs?action=vnc.takeover.connect&limit=20`,
      { headers: { Authorization: `Bearer ${adminAuth.accessToken}` } }
    );
    const auditVncJson = (await auditVncRes.json()) as { items: Array<{ action: string; targetId: string }> };
    expect(auditVncJson.items.some((i) => i.action === "vnc.takeover.connect" && i.targetId === sessionId)).toBe(true);

    const auditResolveRes = await fetch(
      `${baseUrl}/api/admin/audit-logs?action=session.takeover.resolve&limit=20`,
      { headers: { Authorization: `Bearer ${adminAuth.accessToken}` } }
    );
    const auditResolveJson = (await auditResolveRes.json()) as {
      items: Array<{ action: string; targetId: string }>;
    };
    expect(
      auditResolveJson.items.some(
        (i) => i.action === "session.takeover.resolve" && i.targetId === sessionId
      )
    ).toBe(true);

    subA.ws.close();
    subB.ws.close();
  }, 35_000);

  it("verifies VNC one-time ticket lifecycle (MISSING_WS_TICKET, replay/expiry/workspace-mismatch rejection, reissue), rewriteVncUrls, VNC disconnect non-resolution, and dual-client takeover.resolved resumed/aborted sync (#174)", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "th-cp-vnc-174-"));

    const mockVncConnections: number[] = [];
    const mockVncWss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
    await new Promise<void>((resolve) => mockVncWss.once("listening", () => resolve()));
    const vncAddr = mockVncWss.address();
    const mockVncPort = typeof vncAddr === "object" && vncAddr ? vncAddr.port : 0;
    const internalVncWsUrl = `ws://127.0.0.1:${mockVncPort}/websockify`;

    mockVncWss.on("connection", (sock) => {
      mockVncConnections.push(mockVncConnections.length + 1);
      sock.send(Buffer.from("RFB 003.008\n"));
      sock.on("error", () => {});
      sock.on("message", (data, isBinary) => {
        sock.send(
          Buffer.concat([
            Buffer.from("ECHO:"),
            Buffer.isBuffer(data) ? data : Buffer.from(String(data))
          ]),
          { binary: isBinary }
        );
      });
    });

    const sandboxServers = new Map<
      string,
      { info: SandboxEndpointInfo; server: Awaited<ReturnType<typeof createHarnessServer>> }
    >();
    const customManager: ISandboxLifecycleManager = {
      async ensureSandbox(userId, workspaceId) {
        const existing = sandboxServers.get(workspaceId);
        if (existing) {
          existing.info.status = "running";
          return existing.info;
        }
        const wsDir = path.join(tmpDir, workspaceId);
        await fs.mkdir(wsDir, { recursive: true });
        const baseDriver = createLocalDriver({
          workspaceRoot: wsDir,
          dbPath: path.join(wsDir, "harness.db"),
          homeDir: wsDir,
          enableBrowser: false,
          hostLabel: `Cloud Sandbox (${workspaceId})`,
          environmentMode: "sandbox",
          sandboxId: `gui-sbx-174-${workspaceId}`
        });
        const guiBrowser: IBrowserDriver = {
          isGuiCapable: true,
          getVncEndpoint: () => internalVncWsUrl,
          navigate: async (url) => ({ url, title: "Mock", textSummary: "Mock" }),
          click: async (selector) => ({ url: "about:blank", textSummary: selector }),
          type: async (selector) => ({ url: "about:blank", textSummary: selector }),
          screenshot: async () => ({ base64: "", url: "about:blank" }),
          snapshot: async () => ({
            url: "about:blank",
            title: "Mock",
            content: "",
            blocker: { blocked: false, url: "about:blank" }
          }),
          detectBlocker: async () => ({ blocked: false, url: "about:blank" }),
          close: async () => {}
        };
        const driver = { ...baseDriver, browser: guiBrowser };
        const internalToken = crypto.randomBytes(16).toString("hex");
        const srv = await createHarnessServer({
          driver,
          internalToken,
          allowLocalCustomProviders: false
        });
        const srvUrl = await srv.listen(0, "127.0.0.1");
        const info: SandboxEndpointInfo = {
          sandboxId: `gui-sbx-174-${workspaceId}`,
          workspaceId,
          userId,
          status: "running",
          serverUrl: srvUrl,
          vncWsUrl: internalVncWsUrl,
          internalToken,
          createdAt: new Date().toISOString()
        };
        sandboxServers.set(workspaceId, { info, server: srv });
        return info;
      },
      async stopSandbox(workspaceId) {
        const item = sandboxServers.get(workspaceId);
        if (!item) return false;
        await item.server.close();
        sandboxServers.delete(workspaceId);
        return true;
      },
      async listSandboxes() {
        return Array.from(sandboxServers.values()).map((x) => x.info);
      },
      async getSandbox(workspaceId) {
        return sandboxServers.get(workspaceId)?.info ?? null;
      },
      async close() {
        for (const item of sandboxServers.values()) {
          await item.server.close();
        }
        sandboxServers.clear();
      }
    };

    const cp = await createControlPlaneServer({
      sandboxManager: customManager,
      wsTicketTtlSec: 1
    });
    const baseUrl = await cp.listen(0, "127.0.0.1");
    const openSockets: WebSocket[] = [];
    cleanups.push(async () => {
      for (const ws of openSockets) {
        try {
          ws.close();
        } catch {
          // ignore
        }
      }
      await cp.close();
      for (const client of mockVncWss.clients) {
        client.terminate();
      }
      await new Promise<void>((resolve) => mockVncWss.close(() => resolve()));
      await fs.rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    });

    // 1. rewriteVncUrls：全量内网端点（127.0.0.1/localhost/0.0.0.0/[::1]/容器 IP）与 JSON/SSE 帧均不得泄漏裸地址或旧票据
    const rawPayloads = [
      JSON.stringify({
        vncUrl: "ws://127.0.0.1:6080",
        vncEndpoint: "ws://localhost:6080/websockify?ticket=leaked"
      }),
      `data: ${JSON.stringify({
        type: "event",
        envelope: {
          event: {
            type: "takeover.requested",
            vncUrl: "ws://0.0.0.0:6080/websockify"
          }
        }
      })}\n\n`,
      JSON.stringify({
        vncUrl: "ws://[::1]:6080/websockify",
        vncEndpoint: "ws://172.18.0.9:6080/websockify?ticket=old_tok"
      })
    ];
    for (const raw of rawPayloads) {
      const rewrittenHttp = rewriteVncUrls(
        raw,
        { headers: { host: "127.0.0.1:17721" } },
        "ws-174",
        "ws://172.18.0.9:6080/websockify"
      );
      expect(rewrittenHttp).toContain("ws://127.0.0.1:17721/vnc/ws-174");
      expect(rewrittenHttp).not.toContain(":6080");
      expect(rewrittenHttp).not.toContain("websockify");
      expect(rewrittenHttp).not.toContain("ticket=");

      const rewrittenHttps = rewriteVncUrls(
        raw,
        { headers: { host: "portal.example.com", "x-forwarded-proto": "https" } },
        "ws-174",
        "ws://172.18.0.9:6080/websockify"
      );
      expect(rewrittenHttps).toContain("wss://portal.example.com/vnc/ws-174");
      expect(rewrittenHttps).not.toContain(":6080");
      expect(rewrittenHttps).not.toContain("ticket=");
    }

    // 初始化组织、Mock 模型、Alice & Bob 账号及 Alice 第二个工作区
    const bootRes = await fetch(`${baseUrl}/api/auth/bootstrap`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        orgName: "VNC Gate 174 Org",
        email: "admin174@vnc.test",
        displayName: "Admin 174",
        password: "Password123!"
      })
    });
    expect(bootRes.status).toBe(201);
    const adminAuth = (await bootRes.json()) as AuthTokensResponse;

    await fetch(`${baseUrl}/api/admin/providers`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${adminAuth.accessToken}`
      },
      body: JSON.stringify({ name: "Mock 174", type: "mock", enabled: true })
    });
    const provList = (await (
      await fetch(`${baseUrl}/api/admin/providers`, {
        headers: { Authorization: `Bearer ${adminAuth.accessToken}` }
      })
    ).json()) as ControlProviderSummary[];
    await fetch(`${baseUrl}/api/admin/models`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${adminAuth.accessToken}`
      },
      body: JSON.stringify({
        providerId: provList[0]!.id,
        modelKey: "mock-echo-agent",
        label: "Mock 174 Agent",
        enabled: true,
        supportsReasoning: true,
        isDefault: true
      })
    });

    for (const [email, displayName] of [
      ["alice174@vnc.test", "Alice 174"],
      ["bob174@vnc.test", "Bob 174"]
    ]) {
      await fetch(`${baseUrl}/api/admin/users`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${adminAuth.accessToken}`
        },
        body: JSON.stringify({
          email,
          displayName,
          password: "Password123!",
          orgRole: "member"
        })
      });
    }

    const loginAs = async (email: string) => {
      const r = await fetch(`${baseUrl}/api/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email, password: "Password123!" })
      });
      return (await r.json()) as AuthTokensResponse;
    };
    const aliceDevA = await loginAs("alice174@vnc.test");
    const aliceDevB = await loginAs("alice174@vnc.test");
    const bobAuth = await loginAs("bob174@vnc.test");

    const callRpc = async (
      token: string,
      method: string,
      params: Record<string, unknown>,
      headers: Record<string, string> = {},
      id = 1
    ) => {
      const res = await fetch(`${baseUrl}/rpc`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
          ...headers
        },
        body: JSON.stringify({ jsonrpc: "2.0", id, method, params })
      });
      return { status: res.status, text: await res.text() };
    };

    const devAHeaders = {
      "X-Harness-Client-Id": "alice-174-a",
      "X-Harness-Device-Label": encodeURIComponent("设备 A")
    };
    const devBHeaders = {
      "X-Harness-Client-Id": "alice-174-b",
      "X-Harness-Device-Label": encodeURIComponent("设备 B")
    };

    const s1Created = await callRpc(
      aliceDevA.accessToken,
      "session.create",
      { title: "Takeover Gate 174" },
      devAHeaders,
      1
    );
    expect(s1Created.status).toBe(200);
    const sessionId = (JSON.parse(s1Created.text) as { result: { id: string } }).result.id;

    const s2Created = await callRpc(
      aliceDevA.accessToken,
      "session.create",
      { title: "Takeover Gate 174 Secondary" },
      devAHeaders,
      2
    );
    expect(s2Created.status).toBe(200);
    const session2Id = (JSON.parse(s2Created.text) as { result: { id: string } }).result.id;

    const issueTicket = async (
      token: string,
      purpose: "ws" | "sse" | "vnc",
      targetSessionId = sessionId
    ) => {
      const res = await fetch(`${baseUrl}/api/auth/ws-ticket`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`
        },
        body: JSON.stringify({ purpose, sessionId: targetSessionId })
      });
      return {
        status: res.status,
        body: (await res.json()) as { ticket?: string; code?: string; error?: string }
      };
    };

    const expectVncReject = (url: string) =>
      new Promise<{
        statusCode: number;
        bodyText: string;
        json: { code?: string; error?: string } | null;
      }>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`VNC reject timeout: ${url}`)), 5_000);
        const ws = new WebSocket(url);
        ws.once("error", () => {});
        ws.once("unexpected-response", (_req, res) => {
          const chunks: Buffer[] = [];
          res.on("data", (chunk: Buffer) => chunks.push(chunk));
          res.on("end", () => {
            clearTimeout(timer);
            const bodyText = Buffer.concat(chunks).toString("utf8");
            let json: { code?: string; error?: string } | null = null;
            try {
              json = JSON.parse(bodyText) as { code?: string; error?: string };
            } catch {
              json = null;
            }
            ws.terminate();
            resolve({ statusCode: res.statusCode ?? 0, bodyText, json });
          });
        });
        ws.once("open", () => {
          clearTimeout(timer);
          ws.close();
          reject(new Error(`Expected VNC rejection but opened: ${url}`));
        });
      });

    const connectVncAndClose = (url: string, probePayload?: string) =>
      new Promise<string[]>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`VNC connect timeout: ${url}`)), 5_000);
        const frames: string[] = [];
        const ws = new WebSocket(url);
        openSockets.push(ws);
        ws.once("open", () => {
          if (probePayload) {
            ws.send(Buffer.from(probePayload));
          }
        });
        ws.on("message", (data) => {
          frames.push(Buffer.isBuffer(data) ? data.toString("utf8") : String(data));
          const gotRfb = frames.some((f) => f.includes("RFB 003.008"));
          const gotEcho = !probePayload || frames.some((f) => f.includes(`ECHO:${probePayload}`));
          if (gotRfb && gotEcho) {
            clearTimeout(timer);
            ws.once("close", () => resolve(frames));
            ws.close();
          }
        });
        ws.once("error", (err) => {
          clearTimeout(timer);
          reject(err);
        });
      });

    const baseWsUrl = baseUrl.replace("http://", "ws://");

    // 2. 票据安全门禁：缺票据 MISSING_WS_TICKET、错 purpose、跨会话、跨用户、已消费重放、过期、重签重连
    const missingTicketRes = await expectVncReject(`${baseWsUrl}/vnc/${sessionId}`);
    expect(missingTicketRes.statusCode).toBe(401);
    expect(missingTicketRes.json?.code).toBe("MISSING_WS_TICKET");
    expect(mockVncConnections.length).toBe(0);

    const sseTicketWrong = await issueTicket(aliceDevB.accessToken, "sse", sessionId);
    expect(sseTicketWrong.status).toBe(200);
    const wrongPurposeRes = await expectVncReject(
      `${baseWsUrl}/vnc/${sessionId}?ticket=${sseTicketWrong.body.ticket}`
    );
    expect(wrongPurposeRes.statusCode).toBe(403);
    expect(wrongPurposeRes.json?.code).toBe("TICKET_PURPOSE_MISMATCH");
    expect(mockVncConnections.length).toBe(0);

    const s1TicketForWrongSession = await issueTicket(aliceDevB.accessToken, "vnc", sessionId);
    expect(s1TicketForWrongSession.status).toBe(200);
    const wrongSessionRes = await expectVncReject(
      `${baseWsUrl}/vnc/${session2Id}?ticket=${s1TicketForWrongSession.body.ticket}`
    );
    expect(wrongSessionRes.statusCode).toBe(403);
    expect(wrongSessionRes.json?.code).toBe("TICKET_SESSION_MISMATCH");
    expect(mockVncConnections.length).toBe(0);

    const bobCrossUserTicket = await issueTicket(bobAuth.accessToken, "vnc", sessionId);
    expect(bobCrossUserTicket.status).toBe(403);

    const validTicket1 = await issueTicket(aliceDevB.accessToken, "vnc", sessionId);
    expect(validTicket1.status).toBe(200);
    const firstFrames = await connectVncAndClose(
      `${baseWsUrl}/vnc/${sessionId}?ticket=${validTicket1.body.ticket}`,
      "HELLO-VNC-174"
    );
    expect(firstFrames.some((f) => f.includes("RFB 003.008"))).toBe(true);
    expect(mockVncConnections.length).toBe(1);

    // 复用已消费票据必须被拒绝且不触达上游 VNC
    const replayRes = await expectVncReject(
      `${baseWsUrl}/vnc/${sessionId}?ticket=${validTicket1.body.ticket}`
    );
    expect(replayRes.statusCode).toBe(401);
    expect(replayRes.json?.code).toBe("INVALID_WS_TICKET");
    expect(mockVncConnections.length).toBe(1);

    // 过期票据拒绝且不触达上游 VNC
    const expiringTicket = await issueTicket(aliceDevB.accessToken, "vnc", sessionId);
    expect(expiringTicket.status).toBe(200);
    await new Promise((r) => setTimeout(r, 1250));
    const expiredRes = await expectVncReject(
      `${baseWsUrl}/vnc/${sessionId}?ticket=${expiringTicket.body.ticket}`
    );
    expect(expiredRes.statusCode).toBe(401);
    expect(["INVALID_WS_TICKET", "EXPIRED_WS_TICKET"]).toContain(expiredRes.json?.code);
    expect(mockVncConnections.length).toBe(1);

    // 失效后重新签发可建连
    const validTicket2 = await issueTicket(aliceDevB.accessToken, "vnc", sessionId);
    expect(validTicket2.status).toBe(200);
    await connectVncAndClose(`${baseWsUrl}/vnc/${sessionId}?ticket=${validTicket2.body.ticket}`);
    expect(mockVncConnections.length).toBe(2);

    // 3. 双设备订阅 + 仅断开 VNC 连接不得结束 awaiting_takeover + resumed / aborted 同步至设备 A
    const openWsSub = async (token: string, targetSessionId: string, headers: Record<string, string>) => {
      const t = await issueTicket(token, "ws", targetSessionId);
      expect(t.status).toBe(200);
      const ws = new WebSocket(`${baseWsUrl}/ws?ticket=${t.body.ticket}`, { headers });
      openSockets.push(ws);
      const events: HarnessEventEnvelope[] = [];
      await new Promise<void>((resolve, reject) => {
        ws.once("open", () => {
          ws.send(JSON.stringify({ type: "subscribe", sessionId: targetSessionId, afterSeq: 0 }));
        });
        ws.on("message", (buf) => {
          const msg = JSON.parse(buf.toString()) as { type?: string; envelope?: HarnessEventEnvelope };
          if (msg.type === "subscribed") resolve();
          if (msg.type === "event" && msg.envelope) events.push(msg.envelope);
        });
        ws.once("error", reject);
      });
      return { ws, events };
    };

    const waitUntil = async (cond: () => boolean | Promise<boolean>, label: string, timeoutMs = 10_000) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (await cond()) return;
        await new Promise((r) => setTimeout(r, 30));
      }
      throw new Error(`Timed out waiting for: ${label}`);
    };

    const subA = await openWsSub(aliceDevA.accessToken, sessionId, devAHeaders);
    const subB = await openWsSub(aliceDevB.accessToken, sessionId, devBHeaders);

    await callRpc(
      aliceDevA.accessToken,
      "session.send",
      { sessionId, content: "[takeover] 触发验证码接管 #174" },
      devAHeaders,
      2
    );

    await waitUntil(
      () =>
        subA.events.some((e) => e.event.type === "takeover.requested") &&
        subB.events.some((e) => e.event.type === "takeover.requested"),
      "takeover.requested delivered to A and B"
    );

    const req1 = subB.events.find((e) => e.event.type === "takeover.requested");
    const interrupt1Id = req1?.event.type === "takeover.requested" ? req1.event.interruptId : "";
    expect(interrupt1Id).toBeTruthy();

    // 断开 VNC 连接（模拟只关闭接管面板或刷新页面）不得结束 awaiting_takeover，也不得发出 takeover.resolved
    const vncTicket3 = await issueTicket(aliceDevB.accessToken, "vnc", sessionId);
    expect(vncTicket3.status).toBe(200);
    await connectVncAndClose(`${baseWsUrl}/vnc/${sessionId}?ticket=${vncTicket3.body.ticket}`);
    expect(mockVncConnections.length).toBe(3);

    await new Promise((r) => setTimeout(r, 250));
    const detailAfterVncClose = await callRpc(
      aliceDevA.accessToken,
      "session.get",
      { sessionId },
      devAHeaders,
      3
    );
    const parsedAfterVncClose = JSON.parse(detailAfterVncClose.text) as {
      result: { session: { status: string } };
    };
    expect(parsedAfterVncClose.result.session.status).toBe("awaiting_takeover");
    expect(subA.events.some((e) => e.event.type === "takeover.resolved")).toBe(false);
    expect(subB.events.some((e) => e.event.type === "takeover.resolved")).toBe(false);

    // 重新申请票据仍可再次连上 VNC
    const vncTicket4 = await issueTicket(aliceDevB.accessToken, "vnc", sessionId);
    expect(vncTicket4.status).toBe(200);
    await connectVncAndClose(`${baseWsUrl}/vnc/${sessionId}?ticket=${vncTicket4.body.ticket}`);
    expect(mockVncConnections.length).toBe(4);

    // 设备 B 点击「我已完成，交还 Agent」-> resolution: "resumed"，设备 A 依次收到 takeover.resolved -> running -> idle
    const resumeOk = await callRpc(
      aliceDevB.accessToken,
      "session.resumeTakeover",
      { sessionId, interruptId: interrupt1Id, resolution: "resumed" },
      devBHeaders,
      4
    );
    expect(resumeOk.status).toBe(200);
    expect(JSON.parse(resumeOk.text).error).toBeUndefined();

    await waitUntil(
      () =>
        subA.events.some(
          (e) =>
            e.event.type === "takeover.resolved" &&
            e.event.interruptId === interrupt1Id &&
            e.event.resolution === "resumed"
        ) &&
        subA.events.some(
          (e) => e.seq > (req1?.seq ?? 0) && e.event.type === "session.status" && e.event.status === "idle"
        ),
      "device A receives takeover.resolved(resumed) and idle"
    );

    const resolved1Ev = subA.events.find(
      (e) => e.event.type === "takeover.resolved" && e.event.interruptId === interrupt1Id
    )!;
    const running1Ev = subA.events.find(
      (e) =>
        e.seq > resolved1Ev.seq && e.event.type === "session.status" && e.event.status === "running"
    );
    const idle1Ev = subA.events.find(
      (e) =>
        e.seq > resolved1Ev.seq && e.event.type === "session.status" && e.event.status === "idle"
    );
    expect(running1Ev).toBeDefined();
    expect(idle1Ev).toBeDefined();
    expect(running1Ev!.seq).toBeLessThan(idle1Ev!.seq);

    // 第二回合：触发登录墙 -> 设备 B 点击「取消接管」-> resolution: "aborted"，设备 A 同步收到 takeover.resolved(aborted) -> running -> idle
    const turn2StartSeq = idle1Ev!.seq;
    await callRpc(
      aliceDevA.accessToken,
      "session.send",
      { sessionId, content: "[takeover:login] 触发登录墙 #174" },
      devAHeaders,
      5
    );
    await waitUntil(
      () =>
        subA.events.some((e) => e.seq > turn2StartSeq && e.event.type === "takeover.requested") &&
        subB.events.some((e) => e.seq > turn2StartSeq && e.event.type === "takeover.requested"),
      "second takeover.requested delivered to A and B"
    );

    const req2 = subB.events.find(
      (e) => e.seq > turn2StartSeq && e.event.type === "takeover.requested"
    );
    const interrupt2Id = req2?.event.type === "takeover.requested" ? req2.event.interruptId : "";
    expect(interrupt2Id).toBeTruthy();

    const abortOk = await callRpc(
      aliceDevB.accessToken,
      "session.resumeTakeover",
      { sessionId, interruptId: interrupt2Id, resolution: "aborted" },
      devBHeaders,
      6
    );
    expect(abortOk.status).toBe(200);
    expect(JSON.parse(abortOk.text).error).toBeUndefined();

    await waitUntil(
      () =>
        subA.events.some(
          (e) =>
            e.event.type === "takeover.resolved" &&
            e.event.interruptId === interrupt2Id &&
            e.event.resolution === "aborted"
        ) &&
        subA.events.some(
          (e) => e.seq > (req2?.seq ?? 0) && e.event.type === "session.status" && e.event.status === "idle"
        ),
      "device A receives takeover.resolved(aborted) and idle"
    );

    const resolved2Ev = subA.events.find(
      (e) => e.event.type === "takeover.resolved" && e.event.interruptId === interrupt2Id
    )!;
    const running2Ev = subA.events.find(
      (e) =>
        e.seq > resolved2Ev.seq && e.event.type === "session.status" && e.event.status === "running"
    );
    const idle2Ev = subA.events.find(
      (e) =>
        e.seq > resolved2Ev.seq && e.event.type === "session.status" && e.event.status === "idle"
    );
    expect(running2Ev).toBeDefined();
    expect(idle2Ev).toBeDefined();
    expect(running2Ev!.seq).toBeLessThan(idle2Ev!.seq);

    const abortedToolEv = subA.events.find(
      (e) =>
        e.seq > resolved2Ev.seq &&
        e.event.type === "tool.completed" &&
        e.event.toolName === "browser_request_takeover"
    );
    expect(
      abortedToolEv?.event.type === "tool.completed" ? abortedToolEv.event.result : ""
    ).toContain("takeover_aborted");

    // 审计日志同时记录了 resumed 与 aborted 两次 session.takeover.resolve
    const auditResolveRes = await fetch(
      `${baseUrl}/api/admin/audit-logs?action=session.takeover.resolve&limit=20`,
      { headers: { Authorization: `Bearer ${adminAuth.accessToken}` } }
    );
    const auditResolveJson = (await auditResolveRes.json()) as {
      items: Array<{ action: string; targetId: string; detailJson?: { resolution?: string } }>;
    };
    const sessionResolves = auditResolveJson.items.filter(
      (i) => i.action === "session.takeover.resolve" && i.targetId === sessionId
    );
    expect(sessionResolves.some((i) => i.detailJson?.resolution === "resumed")).toBe(true);
    expect(sessionResolves.some((i) => i.detailJson?.resolution === "aborted")).toBe(true);
  }, 35_000);
});
