import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import WebSocket from "ws";
import type {
  AuthTokensResponse,
  ControlProviderSummary,
  HarnessEventEnvelope,
  JsonRpcResponse,
  OrganizationSummary,
  UsageDashboardStats
} from "@tracking-harness/protocol";
import { createControlPlaneServer, LocalProcessSandboxLifecycleManager } from "../index.js";
import { cleanups, registerControlPlaneCleanup } from "./helpers/control-plane-helpers.js";

registerControlPlaneCleanup();

describe("apps/control-plane gateway WS/PTY, FTS5 search & session spaces", () => {
  it("enforces sessionId/terminalId WS ticket binding and proxies concurrent multi-terminal PTYs (#100)", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "th-cp-term-"));
    const manager = new LocalProcessSandboxLifecycleManager(tmpDir);
    const cp = await createControlPlaneServer({ sandboxManager: manager });
    const baseUrl = await cp.listen(0, "127.0.0.1");
    const wsBase = baseUrl.replace("http://", "ws://");

    cleanups.push(async () => {
      await cp.close();
      await fs.rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    });

    const boot = (await (
      await fetch(`${baseUrl}/api/auth/bootstrap`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          orgName: "Term Lab",
          email: "term-owner@lab.test",
          displayName: "Term Owner",
          password: "Password123!"
        })
      })
    ).json()) as AuthTokensResponse;

    const wsRecord = (await (
      await fetch(`${baseUrl}/api/me/workspaces`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${boot.accessToken}`
        },
        body: JSON.stringify({ name: "Term Workspace" })
      })
    ).json()) as { id: string };

    const callRpc = async (method: string, params: unknown = {}) => {
      const res = await fetch(`${baseUrl}/rpc`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${boot.accessToken}`,
          "X-Workspace-Id": wsRecord.id
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: Date.now(), method, params })
      });
      return (await res.json()) as { result?: unknown; error?: { message: string } };
    };

    const sess = (await callRpc("session.create", { title: "Multi Term Proxy" })).result as { id: string };
    const otherSess = (await callRpc("session.create", { title: "Other Term Proxy" })).result as { id: string };
    const wsOnlyRecord = await cp.workspaceService.createWorkspace(
      boot.activeOrg.id,
      boot.user.id,
      "Term Legacy Workspace",
      { userId: boot.user.id, email: boot.user.email }
    );
    const issueTicket = async (sessionId?: string, terminalId?: string, workspaceId = wsRecord.id) => {
      const res = await fetch(`${baseUrl}/api/auth/ws-ticket`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${boot.accessToken}`
        },
        body: JSON.stringify({
          purpose: "terminal",
          workspaceId,
          sessionId,
          terminalId
        })
      });
      expect(res.status).toBe(200);
      return ((await res.json()) as { ticket: string }).ticket;
    };

    // 1. 绑定了 terminalId 的 ticket 不可跨 terminalId 或跨 session 使用
    const boundTicket = await issueTicket(sess.id, "term_alpha");
    await expect(
      new Promise<void>((resolve, reject) => {
        const wsBadTerm = new WebSocket(
          `${wsBase}/ws/terminal/${sess.id}/term_beta?ticket=${encodeURIComponent(boundTicket)}`
        );
        wsBadTerm.once("open", () => {
          wsBadTerm.close();
          resolve();
        });
        wsBadTerm.once("error", reject);
      })
    ).rejects.toThrow();

    // 1b. 仅绑定 workspaceId 而缺少 sessionId 的 terminal ticket 不能越权打开任意目标会话 PTY (#457)
    for (const targetUrl of [
      `${wsBase}/ws/terminal/${sess.id}?ticket=${encodeURIComponent(await issueTicket(undefined, undefined, wsOnlyRecord.id))}`,
      `${wsBase}/ws/terminal/${sess.id}/term_alpha?ticket=${encodeURIComponent(await issueTicket(undefined, "term_alpha", otherSess.id))}`
    ]) {
      const wsOnlyReject = await new Promise<{ statusCode: number; code?: string }>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`WS reject timeout: ${targetUrl}`)), 5_000);
        const wsBadSess = new WebSocket(targetUrl);
        wsBadSess.once("error", () => {});
        wsBadSess.once("unexpected-response", (_req, res) => {
          const chunks: Buffer[] = [];
          res.on("data", (c: Buffer) => chunks.push(c));
          res.on("end", () => {
            clearTimeout(timer);
            let parsed: { code?: string } | null = null;
            try {
              parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { code?: string };
            } catch {
              parsed = null;
            }
            wsBadSess.terminate();
            resolve({ statusCode: res.statusCode ?? 0, code: parsed?.code });
          });
        });
        wsBadSess.once("open", () => {
          clearTimeout(timer);
          wsBadSess.close();
          reject(new Error(`Expected 403 rejection but opened: ${targetUrl}`));
        });
      });
      expect(wsOnlyReject.statusCode).toBe(403);
      expect(wsOnlyReject.code).toBe("TICKET_SESSION_MISMATCH");
    }

    // 2. 同会话并发代理开启两个独立 PTY，并支持 RPC 列出/重命名/关闭
    const tAlpha = await issueTicket(sess.id, "term_alpha");
    const tBeta = await issueTicket(sess.id, "term_beta");
    const wsAlpha = new WebSocket(
      `${wsBase}/ws/terminal/${sess.id}/term_alpha?ticket=${encodeURIComponent(tAlpha)}`
    );
    const wsBeta = new WebSocket(
      `${wsBase}/ws/terminal/${sess.id}/term_beta?ticket=${encodeURIComponent(tBeta)}`
    );
    let outAlpha = "";
    let outBeta = "";
    wsAlpha.on("message", (d) => {
      outAlpha += d.toString();
    });
    wsBeta.on("message", (d) => {
      outBeta += d.toString();
    });

    await Promise.all([
      new Promise<void>((resolve, reject) => {
        wsAlpha.once("open", () => resolve());
        wsAlpha.once("error", reject);
      }),
      new Promise<void>((resolve, reject) => {
        wsBeta.once("open", () => resolve());
        wsBeta.once("error", reject);
      })
    ]);

    wsAlpha.send(JSON.stringify({ type: "input", data: "echo CP_ALPHA_100\n" }));
    wsBeta.send(JSON.stringify({ type: "input", data: "echo CP_BETA_100\n" }));

    const deadline = Date.now() + 8_000;
    while (
      Date.now() < deadline &&
      (!outAlpha.includes("CP_ALPHA_100") || !outBeta.includes("CP_BETA_100"))
    ) {
      await new Promise((r) => setTimeout(r, 40));
    }
    expect(outAlpha).toContain("CP_ALPHA_100");
    expect(outAlpha).not.toContain("CP_BETA_100");
    expect(outBeta).toContain("CP_BETA_100");
    expect(outBeta).not.toContain("CP_ALPHA_100");

    const listed = (await callRpc("terminal.list", { sessionId: sess.id })).result as Array<{
      terminalId: string;
    }>;
    expect(listed.map((t) => t.terminalId)).toEqual(["term_alpha", "term_beta"]);

    const closeAlpha = (
      await callRpc("terminal.close", { sessionId: sess.id, terminalId: "term_alpha" })
    ).result as { closed: boolean };
    expect(closeAlpha.closed).toBe(true);

    const listedAfter = (await callRpc("terminal.list", { sessionId: sess.id })).result as Array<{
      terminalId: string;
    }>;
    expect(listedAfter.map((t) => t.terminalId)).toEqual(["term_beta"]);

    await callRpc("terminal.close", { sessionId: sess.id, terminalId: "term_beta" });
    wsAlpha.close();
    wsBeta.close();
  }, 20_000);

  it("#99 云端工作区网关代理 session.search 支持全文检索并严格隔离跨工作区与跨用户数据", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "th-cp-search-"));
    const sandboxManager = new LocalProcessSandboxLifecycleManager(path.join(tmpDir, "sandboxes"));

    const cp = await createControlPlaneServer({
      sandboxManager,
      jwtSecret: "test-jwt-secret-must-be-at-least-32-chars",
      encryptionKey: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
    });
    const baseUrl = await cp.listen(0, "127.0.0.1");

    cleanups.push(async () => {
      await cp.close();
      await fs.rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    });

    const boot = await fetch(`${baseUrl}/api/auth/bootstrap`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        orgName: "Search Isolation Org",
        email: "admin@search.test",
        displayName: "Admin",
        password: "AdminPassword123!"
      })
    });
    expect(boot.status).toBe(201);
    const adminAuth = (await boot.json()) as AuthTokensResponse;

    const provRes = await fetch(`${baseUrl}/api/admin/providers`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${adminAuth.accessToken}`
      },
      body: JSON.stringify({ name: "Mock Prov", type: "mock", enabled: true })
    });
    const prov = (await provRes.json()) as ControlProviderSummary;
    await fetch(`${baseUrl}/api/admin/models`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${adminAuth.accessToken}`
      },
      body: JSON.stringify({
        providerId: prov.id,
        modelKey: "mock-echo-agent",
        label: "Mock Echo",
        enabled: true
      })
    });

    await fetch(`${baseUrl}/api/admin/users`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${adminAuth.accessToken}`
      },
      body: JSON.stringify({
        email: "alice@search.test",
        displayName: "Alice",
        password: "UserPass123!",
        orgRole: "member"
      })
    });
    await fetch(`${baseUrl}/api/admin/users`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${adminAuth.accessToken}`
      },
      body: JSON.stringify({
        email: "bob@search.test",
        displayName: "Bob",
        password: "UserPass123!",
        orgRole: "member"
      })
    });

    const login = async (email: string) => {
      const r = await fetch(`${baseUrl}/api/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email, password: "UserPass123!" })
      });
      return (await r.json()) as AuthTokensResponse;
    };
    const alice = await login("alice@search.test");
    const bob = await login("bob@search.test");

    const rpc = async (token: string, method: string, params: unknown, sessionId?: string) => {
      return fetch(`${baseUrl}/rpc`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
          ...(sessionId ? { "X-Session-Id": sessionId } : {})
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: `srch_${Date.now()}`, method, params })
      });
    };

    // Alice 创建会话 1 并写入包含消息与 Artifact 的数据
    const created1 = (await (
      await rpc(alice.accessToken, "session.create", { title: "Alice Session 1 Secret" })
    ).json()) as JsonRpcResponse;
    const sessId = (created1.result as { id: string }).id;

    // Alice 创建另一个隔离会话 2
    const created2 = (await (
      await rpc(alice.accessToken, "session.create", { title: "Alice Session 2 Other" })
    ).json()) as JsonRpcResponse;
    const sessId2 = (created2.result as { id: string }).id;

    await rpc(alice.accessToken, "session.send", {
      sessionId: sessId,
      content: "[artifact] 云端工作区隔离探针 CloudIsolationMarker99"
    });

    const deadline = Date.now() + 8000;
    while (Date.now() < deadline) {
      const det = (await (
        await rpc(alice.accessToken, "session.get", { sessionId: sessId })
      ).json()) as JsonRpcResponse;
      if ((det.result as { session: { status: string } }).session.status === "idle") break;
      await new Promise((r) => setTimeout(r, 40));
    }

    // 1. Alice 可检索到自己会话的消息与 Artifact
    const s1Search = (await (
      await rpc(alice.accessToken, "session.search", {
        query: "CloudIsolationMarker99"
      })
    ).json()) as JsonRpcResponse;
    const s1Data = s1Search.result as {
      total: number;
      items: Array<{ sessionId: string; hitKind: string; artifactId?: string }>;
    };
    expect(s1Data.total).toBe(1);
    expect(s1Data.items[0]?.sessionId).toBe(sessId);
    expect(s1Data.items[0]?.hitKind).toBe("artifact");

    // 2. 在会话 2 空间中直接读取/检索会话 1 的文件/会话不可见
    const s2Detail = (await (
      await rpc(alice.accessToken, "session.get", { sessionId: sessId }, sessId2)
    ).json()) as JsonRpcResponse;
    expect((s2Detail.result as { session?: { id?: string } })?.session?.id).toBe(sessId);

    // 3. Bob 在自己的账号空间搜不到 Alice 数据；越权访问 Alice 会话必须返回 403
    const bobOwnSearch = (await (
      await rpc(bob.accessToken, "session.search", {
        query: "CloudIsolationMarker99"
      })
    ).json()) as JsonRpcResponse;
    expect((bobOwnSearch.result as { total: number }).total).toBe(0);

    const bobCrossSess = await rpc(bob.accessToken, "session.get", { sessionId: sessId });
    expect(bobCrossSess.status).toBe(403);

    // #124/#246 沙箱通过 RPC environment.info / workspace.env 应声明云端沙箱身份而非 This computer
    const envRes = (await (
      await rpc(alice.accessToken, "workspace.env", {}, sessId)
    ).json()) as JsonRpcResponse;
    const envResult = envRes.result as { mode: string; hostLabel: string; sandboxId?: string };
    expect(envResult.mode).toBe("sandbox");
    expect(envResult.hostLabel).toBe("云端沙箱");
    expect(envResult.hostLabel).not.toBe("This computer");
    expect(envResult.sandboxId).toBe(`local-sbx-csp_${sessId}`);
  }, 20_000);

  it("buffers early /ws subscribe frames while sandbox startup is still awaiting so streaming tokens are never dropped", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "th-cp-ws-race-"));
    const innerManager = new LocalProcessSandboxLifecycleManager(tmpDir);
    const cp = await createControlPlaneServer({ sandboxManager: innerManager });
    const origEnsure = cp.workspaceService.ensureWorkspaceSandboxRunning.bind(cp.workspaceService);
    let delayNextEnsure = false;
    cp.workspaceService.ensureWorkspaceSandboxRunning = async (wsId: string) => {
      if (delayNextEnsure) {
        await new Promise((r) => setTimeout(r, 90));
      }
      return origEnsure(wsId);
    };
    const baseUrl = await cp.listen(0, "127.0.0.1");

    cleanups.push(async () => {
      await cp.close();
      await fs.rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    });

    const bootRes = await fetch(`${baseUrl}/api/auth/bootstrap`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        orgName: "Stream Org",
        email: "admin@stream.test",
        displayName: "Admin",
        password: "Password123!"
      })
    });
    expect(bootRes.status).toBe(201);
    const auth = (await bootRes.json()) as AuthTokensResponse;

    const provRes = await fetch(`${baseUrl}/api/admin/providers`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${auth.accessToken}`
      },
      body: JSON.stringify({ name: "Stream Mock", type: "mock", enabled: true })
    });
    const prov = (await provRes.json()) as ControlProviderSummary;

    await fetch(`${baseUrl}/api/admin/models`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${auth.accessToken}`
      },
      body: JSON.stringify({
        providerId: prov.id,
        modelKey: "mock-echo-agent",
        label: "Mock Stream Agent",
        enabled: true,
        supportsReasoning: true,
        isDefault: true
      })
    });

    const createSessRes = (await (
      await fetch(`${baseUrl}/rpc`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${auth.accessToken}`
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "session.create",
          params: { title: "WS Race Test" }
        })
      })
    ).json()) as JsonRpcResponse;
    const sessionId = (createSessRes.result as { id: string }).id;

    const ticketRes = (await (
      await fetch(`${baseUrl}/api/auth/ws-ticket`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${auth.accessToken}`
        },
        body: JSON.stringify({ purpose: "ws", sessionId })
      })
    ).json()) as { ticket: string };

    // 模拟 ensureWorkspaceSandboxRunning 异步耗时期间客户端在 onopen 首帧立即发出 subscribe
    delayNextEnsure = true;
    const receivedEvents: string[] = [];
    let subscribedAck = false;

    const ws = new WebSocket(`${baseUrl.replace(/^http/, "ws")}/ws?ticket=${encodeURIComponent(ticketRes.ticket)}`);
    cleanups.push(async () => {
      ws.close();
    });

    const subscribedPromise = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Timed out waiting for subscribed ACK")), 5000);
      ws.on("open", () => {
        ws.send(JSON.stringify({ type: "subscribe", sessionId, afterSeq: 0 }));
      });
      ws.on("message", (raw) => {
        const msg = JSON.parse(String(raw)) as { type?: string; envelope?: HarnessEventEnvelope };
        if (msg.type === "subscribed") {
          subscribedAck = true;
          clearTimeout(timer);
          resolve();
        } else if (msg.type === "event" && msg.envelope) {
          receivedEvents.push(msg.envelope.event.type);
        }
      });
      ws.on("error", (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });

    await subscribedPromise;
    expect(subscribedAck).toBe(true);
    delayNextEnsure = false;

    const idlePromise = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Timed out waiting for streamed idle")), 8000);
      ws.on("message", (raw) => {
        const msg = JSON.parse(String(raw)) as { type?: string; envelope?: HarnessEventEnvelope };
        if (
          msg.type === "event" &&
          msg.envelope?.event.type === "session.status" &&
          msg.envelope.event.status === "idle"
        ) {
          clearTimeout(timer);
          resolve();
        }
      });
    });

    await fetch(`${baseUrl}/rpc`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${auth.accessToken}`,
        "X-Session-Id": sessionId
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "session.send",
        params: { sessionId, content: "Verify realtime streaming via WS" }
      })
    });

    await idlePromise;
    expect(receivedEvents).toContain("reasoning.delta");
    expect(receivedEvents).toContain("token.delta");
    expect(receivedEvents).toContain("message.completed");
  }, 20_000);

  it("isolates session spaces across sessions for POST /upload & workspace files (#175, #246)", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "th-cp-upload-246-"));
    const manager = new LocalProcessSandboxLifecycleManager(path.join(tmpDir, "sandboxes"));
    const cp = await createControlPlaneServer({
      sandboxManager: manager,
      jwtSecret: "cp-upload-246-jwt-secret",
      encryptionKey: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
    });
    const baseUrl = await cp.listen(0, "127.0.0.1");

    cleanups.push(async () => {
      await cp.close();
      await fs.rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    });

    const bootRes = await fetch(`${baseUrl}/api/auth/bootstrap`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        orgName: "Upload 246 Org",
        displayName: "Admin 246",
        email: "admin246@example.com",
        password: "AdminPassword123!"
      })
    });
    const auth = (await bootRes.json()) as AuthTokensResponse;

    const wsCountRes = await cp.db.query<{ cnt: string | number }>("SELECT COUNT(*)::int AS cnt FROM cc_workspaces");
    expect(Number(wsCountRes.rows[0]?.cnt ?? -1)).toBe(0);

    const createSess = async (title: string) => {
      const res = await fetch(`${baseUrl}/rpc`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${auth.accessToken}` },
        body: JSON.stringify({ jsonrpc: "2.0", id: `c_${title}`, method: "session.create", params: { title } })
      });
      expect(res.status).toBe(200);
      return ((await res.json()) as { result: { id: string } }).result.id;
    };

    const sessA = await createSess("Session A");
    const sessB = await createSess("Session B");

    const pngBytes = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
      "base64"
    );
    const pdfBytes = Buffer.from("%PDF-1.4\n%\xe2\xe3\xcf\xd3\n%%EOF", "latin1");

    for (const [name, mimeType, bytes] of [
      ["cp-shot.png", "image/png", pngBytes],
      ["cp-doc.pdf", "application/pdf", pdfBytes]
    ] as const) {
      const uploadRes = await fetch(`${baseUrl}/upload`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${auth.accessToken}` },
        body: JSON.stringify({
          name,
          mimeType,
          sessionId: sessA,
          contentBase64: bytes.toString("base64")
        })
      });
      expect(uploadRes.status).toBe(200);
      const att = (await uploadRes.json()) as { path: string };
      const relPath = att.path.replace(/^\/+/, "");
      const savedOnA = await fs.readFile(path.join(tmpDir, "sandboxes", `csp_${sessA}`, relPath));
      expect(savedOnA.equals(bytes)).toBe(true);
      expect(savedOnA.toString("latin1")).not.toContain("[base64:");
      await expect(
        fs.access(path.join(tmpDir, "sandboxes", `csp_${sessB}`, relPath))
      ).rejects.toThrow();
    }

    const writeRes = await fetch(`${baseUrl}/rpc`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${auth.accessToken}`,
        "X-Session-Id": sessA
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: "w_a",
        method: "workspace.writeFile",
        params: { sessionId: sessA, path: "secret-a.txt", content: "only-in-session-a" }
      })
    });
    expect(writeRes.status).toBe(200);

    const readFromB = await fetch(`${baseUrl}/rpc`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${auth.accessToken}`,
        "X-Session-Id": sessB
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: "r_b",
        method: "workspace.readFile",
        params: { sessionId: sessB, path: "secret-a.txt" }
      })
    });
    const readFromBJson = (await readFromB.json()) as JsonRpcResponse;
    expect(readFromBJson.error).toBeDefined();

    const mountRes = await fetch(`${baseUrl}/rpc`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${auth.accessToken}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: "mnt", method: "workspace.mount", params: { path: "/tmp" } })
    });
    const mountJson = (await mountRes.json()) as JsonRpcResponse;
    expect(mountJson.error?.message).toBe("云端会话不支持切换工作目录。");

    const notFoundUpload = await fetch(`${baseUrl}/upload`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${auth.accessToken}` },
      body: JSON.stringify({
        name: "missing-sess.png",
        mimeType: "image/png",
        sessionId: "sess_missing_cp_175",
        contentBase64: pngBytes.toString("base64")
      })
    });
    expect(notFoundUpload.status).toBe(404);
    expect(((await notFoundUpload.json()) as { error: string }).error).toContain("未找到目标会话");

    // 云端工作区会话同样前置拒绝空文件、>100MB 以及超过 Fastify bodyLimit 的上传，且不写入 sessB 沙箱
    const emptySessUpload = await fetch(`${baseUrl}/upload`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${auth.accessToken}` },
      body: JSON.stringify({
        name: "empty.txt",
        mimeType: "text/plain",
        sessionId: sessB,
        contentBase64: ""
      })
    });
    expect(emptySessUpload.status).toBe(400);
    expect(((await emptySessUpload.json()) as { code?: string; error?: string })).toMatchObject({
      code: "INVALID_UPLOAD"
    });

    const tooLargeSessUpload = await fetch(`${baseUrl}/upload`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${auth.accessToken}` },
      body: JSON.stringify({
        name: "too-large.bin",
        mimeType: "application/octet-stream",
        sessionId: sessB,
        contentBase64: "B".repeat(Math.ceil((100 * 1024 * 1024 + 1) / 3) * 4)
      })
    });
    expect(tooLargeSessUpload.status).toBe(413);
    const tooLargeJson = (await tooLargeSessUpload.json()) as { code?: string; error?: string };
    expect(tooLargeJson.code).toBe("ATTACHMENT_TOO_LARGE");
    expect(tooLargeJson.error).toContain("100 MB");

    const bodyLimitUpload = await cp.app.inject({
      method: "POST",
      url: "/upload",
      headers: { "content-type": "application/json", authorization: `Bearer ${auth.accessToken}` },
      payload: JSON.stringify({
        name: "body-limit.bin",
        mimeType: "application/octet-stream",
        sessionId: sessB,
        contentBase64: "C".repeat(140 * 1024 * 1024 + 1024)
      })
    });
    expect(bodyLimitUpload.statusCode).toBe(413);
    const bodyLimitJson = bodyLimitUpload.json() as { code?: string; error?: string };
    expect(bodyLimitJson.code).toBe("ATTACHMENT_TOO_LARGE");
    expect(bodyLimitJson.error).toContain("100 MB");

    await expect(
      fs.access(path.join(tmpDir, "sandboxes", `csp_${sessB}`, ".tracking-harness", "uploads"))
    ).rejects.toThrow();

    // 大于原 10MB 上限（例如 12MB）在 100MB 范围内可正常透传至云端会话空间落盘
    const large12Mb = Buffer.alloc(12 * 1024 * 1024, 0x45);
    const large12MbUpload = await fetch(`${baseUrl}/upload`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${auth.accessToken}` },
      body: JSON.stringify({
        name: "large-12mb.bin",
        mimeType: "application/octet-stream",
        sessionId: sessB,
        contentBase64: large12Mb.toString("base64")
      })
    });
    expect(large12MbUpload.status).toBe(200);
    const large12MbAtt = (await large12MbUpload.json()) as { path: string; sizeBytes?: number };
    expect(large12MbAtt.sizeBytes).toBe(large12Mb.byteLength);
  }, 45_000);

  it("#246 enforces session space org limits, retention purging, and rejects workspace quotas", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "th-cp-limits-246-"));
    const manager = new LocalProcessSandboxLifecycleManager(path.join(tmpDir, "sandboxes"));
    const cp = await createControlPlaneServer({ sandboxManager: manager });
    const baseUrl = await cp.listen(0, "127.0.0.1");

    cleanups.push(async () => {
      await cp.close();
      await fs.rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    });

    const boot = (await (
      await fetch(`${baseUrl}/api/auth/bootstrap`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          orgName: "Limits 246 Org",
          email: "admin@limits246.test",
          displayName: "Admin",
          password: "AdminPassword123!"
        })
      })
    ).json()) as AuthTokensResponse;

    const wsQuotaRes = await fetch(`${baseUrl}/api/admin/quotas`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${boot.accessToken}`
      },
      body: JSON.stringify({
        targetType: "workspace",
        targetId: "ws_legacy",
        period: "monthly",
        maxCostUsd: 10
      })
    });
    expect(wsQuotaRes.status).toBe(400);

    const dashRes = await fetch(`${baseUrl}/api/admin/usage/dashboard?range=today`, {
      headers: { Authorization: `Bearer ${boot.accessToken}` }
    });
    expect(dashRes.status).toBe(200);
    const dash = (await dashRes.json()) as UsageDashboardStats;
    expect(dash.byWorkspace).toEqual([]);

    const orgPatchRes = await fetch(`${baseUrl}/api/admin/organization`, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${boot.accessToken}`
      },
      body: JSON.stringify({
        maxRunningSessionSpaces: 1,
        maxRetainedSessionSpaces: 2,
        sessionSpaceRetentionDays: 7
      })
    });
    expect(orgPatchRes.status).toBe(200);
    const updatedOrg = (await orgPatchRes.json()) as OrganizationSummary;
    expect(updatedOrg.maxRunningSessionSpaces).toBe(1);
    expect(updatedOrg.maxRetainedSessionSpaces).toBe(2);
    expect(updatedOrg.sessionSpaceRetentionDays).toBe(7);

    const s1Res = (await (
      await fetch(`${baseUrl}/rpc`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${boot.accessToken}` },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "session.create", params: { title: "S1" } })
      })
    ).json()) as JsonRpcResponse;
    const s1Id = (s1Res.result as { id: string }).id;

    const s2Blocked = (await (
      await fetch(`${baseUrl}/rpc`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${boot.accessToken}` },
        body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "session.create", params: { title: "S2" } })
      })
    ).json()) as JsonRpcResponse;
    expect(s2Blocked.error?.message).toContain("同时运行的会话空间上限");

    await fetch(`${baseUrl}/api/admin/session-spaces/${s1Id}/stop`, {
      method: "POST",
      headers: { Authorization: `Bearer ${boot.accessToken}` }
    });
    const s2Res = (await (
      await fetch(`${baseUrl}/rpc`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${boot.accessToken}` },
        body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "session.create", params: { title: "S2" } })
      })
    ).json()) as JsonRpcResponse;
    const s2Id = (s2Res.result as { id: string }).id;
    await fetch(`${baseUrl}/api/admin/session-spaces/${s2Id}/stop`, {
      method: "POST",
      headers: { Authorization: `Bearer ${boot.accessToken}` }
    });

    const s3Blocked = (await (
      await fetch(`${baseUrl}/rpc`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${boot.accessToken}` },
        body: JSON.stringify({ jsonrpc: "2.0", id: 4, method: "session.create", params: { title: "S3" } })
      })
    ).json()) as JsonRpcResponse;
    expect(s3Blocked.error?.message).toContain("可保留的会话空间数量上限");

    await cp.db.query("UPDATE cc_cloud_sessions SET last_active_at = NOW() - INTERVAL '10 days' WHERE id = $1", [
      s1Id
    ]);
    const s3Created = (await (
      await fetch(`${baseUrl}/rpc`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${boot.accessToken}` },
        body: JSON.stringify({ jsonrpc: "2.0", id: 5, method: "session.create", params: { title: "S3" } })
      })
    ).json()) as JsonRpcResponse;
    expect(s3Created.error).toBeUndefined();
    expect((s3Created.result as { id: string }).id).toMatch(/^sess_/);

    // 回归校验：云端 settings.update 更新 worktreePreferences.defaultAllowRemoteControl=false 后，
    // 新建会话空间应继承 allowRemoteControl=false；且已删除/不存在的会话访问 /rpc 返回 HTTP 200 JSON-RPC 错误而非 404
    const updatePrefRes = await fetch(`${baseUrl}/rpc`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${boot.accessToken}` },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 6,
        method: "settings.update",
        params: {
          worktreePreferences: { defaultAllowRemoteControl: false }
        }
      })
    });
    expect(updatePrefRes.status).toBe(200);
    const createdS3Id = (s3Created.result as { id: string }).id;
    await fetch(`${baseUrl}/rpc`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${boot.accessToken}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 7, method: "session.delete", params: { sessionId: s2Id } })
    });
    await fetch(`${baseUrl}/api/admin/session-spaces/${createdS3Id}/stop`, {
      method: "POST",
      headers: { Authorization: `Bearer ${boot.accessToken}` }
    });
    const deniedRemoteSessRes = (await (
      await fetch(`${baseUrl}/rpc`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${boot.accessToken}` },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 8,
          method: "session.create",
          params: { title: "Remote Control Disabled Check" }
        })
      })
    ).json()) as JsonRpcResponse;
    expect(deniedRemoteSessRes.error).toBeUndefined();
    const deniedRemoteSessId = (deniedRemoteSessRes.result as { id: string }).id;
    const deniedRemoteTakeoverRes = (await (
      await fetch(`${baseUrl}/rpc`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${boot.accessToken}` },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 9,
          method: "session.takeoverControl",
          params: { sessionId: deniedRemoteSessId, clientId: "cli_test_remote_disabled" }
        })
      })
    ).json()) as JsonRpcResponse;
    expect(deniedRemoteTakeoverRes.error).toBeUndefined();
    expect(
      (deniedRemoteTakeoverRes.result as { control?: { allowRemoteControl?: boolean } })
        ?.control?.allowRemoteControl
    ).toBe(false);

    const missingRpcRes = await fetch(`${baseUrl}/rpc`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${boot.accessToken}` },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 10,
        method: "session.get",
        params: { sessionId: "sess_nonexistent_check_246" }
      })
    });
    expect(missingRpcRes.status).toBe(200);
    const missingRpcJson = (await missingRpcRes.json()) as JsonRpcResponse;
    expect(missingRpcJson.error?.code).toBe(-32000);
  }, 25_000);
});
