import { afterEach, describe, expect, it, vi } from "vitest";
import { ControlCenterClient } from "../client/control-center-client.js";
import { HarnessRpcClient } from "../client/harness-client.js";

describe("smooth upgrade client resilience", () => {
  const originalFetch = globalThis.fetch;
  const originalWs = globalThis.WebSocket;

  afterEach(() => {
    globalThis.fetch = originalFetch;
    globalThis.WebSocket = originalWs;
    vi.restoreAllMocks();
  });

  it("keeps user logged in during 502/503 refresh failures and retries seamlessly", async () => {
    let calls = 0;
    const onSessionExpired = vi.fn();
    globalThis.fetch = vi.fn(async () => {
      calls += 1;
      if (calls <= 2) {
        return new Response("Bad Gateway", { status: 502 });
      }
      return new Response("Service Unavailable", { status: 503 });
    }) as unknown as typeof fetch;

    const client = new ControlCenterClient("http://127.0.0.1:17721");
    client.setTokens("old-access", "valid-refresh");
    client.setHooks({ onSessionExpired });

    const ok = await client.tryRefresh();
    expect(ok).toBe(false);
    // 关键断言：发版期间 502/503 绝不清空 Refresh Token、绝不踢回登录页
    expect(client.getRefreshToken()).toBe("valid-refresh");
    expect(onSessionExpired).not.toHaveBeenCalled();

    // 若明确收到 401（会话确实被吊销）才清理令牌
    globalThis.fetch = vi.fn(async () => {
      return new Response(JSON.stringify({ error: "SESSION_REVOKED" }), { status: 401 });
    }) as unknown as typeof fetch;
    const revokedOk = await client.tryRefresh();
    expect(revokedOk).toBe(false);
    expect(client.getRefreshToken()).toBeNull();
  });

  it("retries RPC call on 503 SANDBOX_DRAINING and succeeds transparently", async () => {
    let attempts = 0;
    globalThis.fetch = vi.fn(async () => {
      attempts += 1;
      if (attempts === 1) {
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            error: { code: -32053, message: "沙箱正在平滑升级", data: { code: "SANDBOX_DRAINING" } }
          }),
          { status: 503, headers: { "Content-Type": "application/json" } }
        );
      }
      return new Response(
        JSON.stringify({ jsonrpc: "2.0", id: 1, result: { runId: "run_1", accepted: true } }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }) as unknown as typeof fetch;

    const rpc = new HarnessRpcClient("http://127.0.0.1:17721");
    const result = await rpc.call("session.send", {
      sessionId: "sess_1",
      content: "继续执行",
      attachments: []
    });
    expect(attempts).toBe(2);
    expect(result).toEqual({ runId: "run_1", accepted: true });
  });

  it("reconnects WebSocket quickly on close code 1012 (Service Restart) without falling back to SSE", async () => {
    const sockets: Array<{
      url: string;
      sent: string[];
      onopen?: () => void;
      onmessage?: (ev: { data: string }) => void;
      onclose?: (ev: { code: number; reason?: string }) => void;
      send: (d: string) => void;
      close: () => void;
    }> = [];

    class FakeWebSocket {
      url: string;
      sent: string[] = [];
      onopen?: () => void;
      onmessage?: (ev: { data: string }) => void;
      onclose?: (ev: { code: number; reason?: string }) => void;
      constructor(url: string) {
        this.url = url;
        sockets.push(this);
      }
      send(data: string) {
        this.sent.push(data);
      }
      close() {}
    }

    globalThis.WebSocket = FakeWebSocket as unknown as typeof WebSocket;

    const received: number[] = [];
    const rpc = new HarnessRpcClient("http://127.0.0.1:17721");
    const unsub = rpc.subscribe("sess_1", 0, (env) => {
      received.push(env.seq);
    });

    await new Promise((r) => setTimeout(r, 20));
    expect(sockets.length).toBe(1);
    sockets[0]!.onopen?.();
    sockets[0]!.onmessage?.({
      data: JSON.stringify({
        type: "event",
        envelope: {
          seq: 5,
          sessionId: "sess_1",
          runId: "r1",
          timestamp: new Date().toISOString(),
          event: { type: "session.status", status: "running" }
        }
      })
    });
    expect(received).toEqual([5]);

    // 模拟服务端平滑重启关闭码 1012
    sockets[0]!.onclose?.({ code: 1012, reason: "Service restarting" });

    // 等待短抖动重连（300~900ms）
    await new Promise((r) => setTimeout(r, 1100));
    expect(sockets.length).toBe(2);
    sockets[1]!.onopen?.();
    expect(JSON.parse(sockets[1]!.sent[0]!)).toEqual({
      type: "subscribe",
      sessionId: "sess_1",
      afterSeq: 5
    });

    unsub();
  });

  it("enters dormant standby without reconnecting on close code 4408 and resumes seamlessly on session.send", async () => {
    const sockets: Array<{
      url: string;
      sent: string[];
      onopen?: () => void;
      onmessage?: (ev: { data: string }) => void;
      onclose?: (ev: { code: number; reason?: string }) => void;
      send: (d: string) => void;
      close: () => void;
    }> = [];

    class FakeWebSocket {
      url: string;
      sent: string[] = [];
      onopen?: () => void;
      onmessage?: (ev: { data: string }) => void;
      onclose?: (ev: { code: number; reason?: string }) => void;
      constructor(url: string) {
        this.url = url;
        sockets.push(this);
      }
      send(data: string) {
        this.sent.push(data);
      }
      close() {}
    }

    globalThis.WebSocket = FakeWebSocket as unknown as typeof WebSocket;
    globalThis.fetch = vi.fn(async () => {
      return new Response(
        JSON.stringify({ jsonrpc: "2.0", id: 1, result: { runId: "run_wake", accepted: true } }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }) as unknown as typeof fetch;

    const received: number[] = [];
    const rpc = new HarnessRpcClient("http://127.0.0.1:17721");
    const unsub = rpc.subscribe("sess_idle", 0, (env) => {
      received.push(env.seq);
    });

    await new Promise((r) => setTimeout(r, 20));
    expect(sockets.length).toBe(1);
    sockets[0]!.onopen?.();
    sockets[0]!.onmessage?.({
      data: JSON.stringify({
        type: "event",
        envelope: {
          seq: 12,
          sessionId: "sess_idle",
          runId: "r1",
          timestamp: new Date().toISOString(),
          event: { type: "session.status", status: "idle" }
        }
      })
    });
    expect(received).toEqual([12]);

    // 模拟服务端闲置自动停机发送关闭码 4408
    sockets[0]!.onclose?.({ code: 4408, reason: "Space idle stopped" });
    expect(rpc.isSubscriptionDormant()).toBe(true);

    // 超过常规 1500ms 重连周期后，绝不自动重连复活容器
    await new Promise((r) => setTimeout(r, 1700));
    expect(sockets.length).toBe(1);
    expect(rpc.isSubscriptionDormant()).toBe(true);

    // 用户回到页面发送新消息：自动唤醒并从 lastSeq=12 恢复订阅
    await rpc.call("session.send", {
      sessionId: "sess_idle",
      content: "继续对话",
      attachments: []
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(rpc.isSubscriptionDormant()).toBe(false);
    expect(sockets.length).toBe(2);
    sockets[1]!.onopen?.();
    expect(JSON.parse(sockets[1]!.sent[0]!)).toEqual({
      type: "subscribe",
      sessionId: "sess_idle",
      afterSeq: 12
    });

    unsub();
  });

  it("supports startDormant subscription without opening WS until session.send or explicit wake", async () => {
    const sockets: Array<{
      url: string;
      sent: string[];
      onopen?: () => void;
      onmessage?: (ev: { data: string }) => void;
      onclose?: (ev: { code: number; reason?: string }) => void;
      send: (d: string) => void;
      close: () => void;
    }> = [];

    class FakeWebSocket {
      url: string;
      sent: string[] = [];
      onopen?: () => void;
      onmessage?: (ev: { data: string }) => void;
      onclose?: (ev: { code: number; reason?: string }) => void;
      constructor(url: string) {
        this.url = url;
        sockets.push(this);
      }
      send(data: string) {
        this.sent.push(data);
      }
      close() {}
    }

    globalThis.WebSocket = FakeWebSocket as unknown as typeof WebSocket;
    globalThis.fetch = vi.fn(async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        id: number;
        method: string;
        params?: { wake?: boolean };
      };
      if (body.method === "session.get" && !body.params?.wake) {
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: body.id,
            result: { spaceStatus: "stopped", events: [], todos: [], diffs: [], artifacts: [] }
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      if (body.method === "workspace.tree" && !body.params?.wake) {
        return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: [] }), {
          status: 200,
          headers: { "Content-Type": "application/json" }
        });
      }
      return new Response(
        JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { runId: "run_1", accepted: true } }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }) as unknown as typeof fetch;

    const dormantChanges: boolean[] = [];
    const rpc = new HarnessRpcClient("http://127.0.0.1:17721");
    const unsub = rpc.subscribe(
      "sess_dormant_init",
      8,
      () => {},
      {
        startDormant: true,
        onDormantChange: (dormant) => dormantChanges.push(dormant)
      }
    );

    await new Promise((r) => setTimeout(r, 30));
    expect(rpc.isSubscriptionDormant()).toBe(true);
    expect(sockets.length).toBe(0);

    // 非唤醒 session.get / workspace.tree 不应恢复 WS 连接
    await rpc.call("session.get", { sessionId: "sess_dormant_init" });
    await rpc.call("workspace.tree", { sessionId: "sess_dormant_init", maxDepth: 3 });
    await new Promise((r) => setTimeout(r, 20));
    expect(rpc.isSubscriptionDormant()).toBe(true);
    expect(sockets.length).toBe(0);

    // 发送消息后立即恢复 WS 订阅并从 lastSeq=8 续传
    await rpc.call("session.send", {
      sessionId: "sess_dormant_init",
      content: "继续",
      attachments: []
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(rpc.isSubscriptionDormant()).toBe(false);
    expect(dormantChanges).toEqual([false]);
    expect(sockets.length).toBe(1);
    sockets[0]!.onopen?.();
    expect(JSON.parse(sockets[0]!.sent[0]!)).toEqual({
      type: "subscribe",
      sessionId: "sess_dormant_init",
      afterSeq: 8
    });

    unsub();
  });
});
