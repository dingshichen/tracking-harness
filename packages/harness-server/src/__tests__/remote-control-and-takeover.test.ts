import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import WebSocket from "ws";
import { createLocalDriver } from "@tracking-harness/driver-local";
import type { HarnessEventEnvelope, IBrowserDriver, JsonRpcResponse } from "@tracking-harness/protocol";
import { createHarnessServer } from "../index.js";
import { cleanups, registerServerCleanup } from "./helpers/harness-server-helpers.js";

registerServerCleanup();

describe("harness-server remote control mutex & human takeover", () => {
  it("supports single-user exclusive remote control transfer, mid-run /ws streaming, steering, abort, and awaiting interrupt resolution", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "th-srv-remote-takeover-"));
    const driver = createLocalDriver({
      workspaceRoot: tmpDir,
      dbPath: ":memory:",
      enableBrowser: false
    });
    const server = await createHarnessServer({ driver });
    const baseUrl = await server.listen(0, "127.0.0.1");

    const wsClients: WebSocket[] = [];
    cleanups.push(async () => {
      for (const ws of wsClients) {
        try {
          ws.close();
        } catch {
          // ignore
        }
      }
      await server.close();
      await fs.rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    });

    const rpc = async (
      method: string,
      params: unknown,
      headers: Record<string, string> = {},
      id = 1
    ) => {
      const res = await fetch(`${baseUrl}/rpc`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...headers
        },
        body: JSON.stringify({ jsonrpc: "2.0", id, method, params })
      });
      return (await res.json()) as JsonRpcResponse;
    };

    const clientAHeaders = {
      "X-Harness-Client-Id": "client-a",
      "X-Harness-Device-Label": encodeURIComponent("设备 A · 工作站")
    };
    const clientBHeaders = {
      "X-Harness-Client-Id": "client-b",
      "X-Harness-Device-Label": encodeURIComponent("设备 B · Chrome")
    };

    await rpc(
      "settings.update",
      {
        providers: [{ id: "prov-mock", name: "Mock", type: "mock", enabled: true }],
        activeModelId: "prov-mock::mock-echo-agent",
        models: [
          {
            id: "prov-mock::mock-echo-agent",
            providerId: "prov-mock",
            provider: "mock",
            model: "mock-echo-agent",
            label: "Mock Agent",
            enabled: true
          }
        ]
      },
      clientAHeaders
    );

    const openAndSubscribe = async (sessionId: string, headers: Record<string, string>) => {
      const ws = new WebSocket(`${baseUrl.replace(/^http/, "ws")}/ws`, { headers });
      wsClients.push(ws);
      const events: HarnessEventEnvelope[] = [];
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("WS subscribe timeout")), 5_000);
        ws.once("open", () => {
          ws.send(JSON.stringify({ type: "subscribe", sessionId, afterSeq: 0 }));
        });
        ws.on("message", (buf) => {
          const msg = JSON.parse(buf.toString()) as {
            type?: string;
            envelope?: HarnessEventEnvelope;
          };
          if (msg.type === "subscribed") {
            clearTimeout(timer);
            resolve();
          } else if (msg.type === "event" && msg.envelope) {
            events.push(msg.envelope);
          }
        });
        ws.once("error", (err) => {
          clearTimeout(timer);
          reject(err);
        });
      });
      return { ws, events };
    };

    const waitUntil = async (cond: () => boolean | Promise<boolean>, label: string, timeoutMs = 8_000) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (await cond()) return;
        await new Promise((r) => setTimeout(r, 25));
      }
      throw new Error(`Timed out waiting for: ${label}`);
    };

    // 1. 设备 A 发起慢速工具会话 -> 设备 B 中途订阅同步 -> 设备 B 夺取控制权并注入 steer
    const sess1 = ((await rpc("session.create", { title: "Remote Steer Session" }, clientAHeaders)).result as {
      id: string;
    });
    const subA = await openAndSubscribe(sess1.id, clientAHeaders);

    const send1 = await rpc(
      "session.send",
      {
        sessionId: sess1.id,
        content: "[slow-tool:1500] 远程慢速执行验证"
      },
      clientAHeaders
    );
    expect(send1.error).toBeUndefined();

    await waitUntil(async () => {
      const listed = (await rpc("session.list", {}, clientBHeaders)).result as Array<{
        id: string;
        status: string;
        control?: { controllerClientId: string; controlEpoch: number };
      }>;
      const item = listed.find((s) => s.id === sess1.id);
      return item?.status === "running" && item.control?.controllerClientId === "client-a";
    }, "sess1 running with client-a controller");

    const subB = await openAndSubscribe(sess1.id, clientBHeaders);

    // 未接管前设备 B 无权 steer / abort
    const rejectedSteerB = await rpc(
      "session.steer",
      { sessionId: sess1.id, content: "unauthorized steer" },
      clientBHeaders
    );
    expect(rejectedSteerB.error?.message).toMatch(/由其他设备控制|接管此会话/);

    const rejectedAbortB = await rpc("session.abort", { sessionId: sess1.id }, clientBHeaders);
    expect(rejectedAbortB.error?.message).toMatch(/由其他设备控制|接管此会话/);

    // 设备 B 接管控制权
    const takeoverRes = await rpc(
      "session.takeoverControl",
      { sessionId: sess1.id, clientId: "client-b", deviceLabel: "设备 B · Chrome" },
      clientBHeaders
    );
    expect(takeoverRes.error).toBeUndefined();
    const takeoverPayload = takeoverRes.result as {
      takenOver: boolean;
      control: { controllerClientId: string; controllerDeviceLabel?: string; controlEpoch: number };
      previousController?: { controllerClientId: string } | null;
    };
    expect(takeoverPayload.takenOver).toBe(true);
    expect(takeoverPayload.control.controllerClientId).toBe("client-b");
    expect(takeoverPayload.control.controllerDeviceLabel).toBe("设备 B · Chrome");
    expect(takeoverPayload.control.controlEpoch).toBe(2);
    expect(takeoverPayload.previousController?.controllerClientId).toBe("client-a");

    // 设备 A 与 B 实时收到 control.transferred 事件
    await waitUntil(
      () =>
        subA.events.some(
          (e) =>
            e.event.type === "control.transferred" &&
            e.event.controllerClientId === "client-b" &&
            e.event.controlEpoch === 2
        ) &&
        subB.events.some(
          (e) =>
            e.event.type === "control.transferred" &&
            e.event.controllerClientId === "client-b" &&
            e.event.controlEpoch === 2
        ),
      "control.transferred broadcast to client A and B"
    );

    // 夺权后设备 A 立即失去控制权
    const rejectedSteerA = await rpc(
      "session.steer",
      { sessionId: sess1.id, content: "stale controller steer" },
      clientAHeaders
    );
    expect(rejectedSteerA.error?.message).toMatch(/由其他设备控制|接管此会话/);

    // 设备 B 成功发送实时纠偏，并在执行结束时生效
    const steerB = await rpc(
      "session.steer",
      { sessionId: sess1.id, content: "请只总结目录清单" },
      clientBHeaders
    );
    expect(steerB.error).toBeUndefined();

    await waitUntil(
      () => subB.events.some((e) => e.event.type === "session.status" && e.event.status === "idle"),
      "sess1 idle on subB"
    );
    expect(subB.events.some((e) => e.event.type === "steer.accepted")).toBe(true);
    const detail1 = (await rpc("session.get", { sessionId: sess1.id }, clientBHeaders)).result as {
      events: HarnessEventEnvelope[];
    };
    const completedMsgs1 = detail1.events
      .map((e) => e.event)
      .filter(
        (ev): ev is Extract<HarnessEventEnvelope["event"], { type: "message.completed" }> =>
          ev.type === "message.completed"
      );
    expect(completedMsgs1[completedMsgs1.length - 1]?.content).toContain("请只总结目录清单");

    // 2. 设备 B 接管运行中慢速流会话并执行中止 (abort)
    const sess2 = ((await rpc("session.create", { title: "Remote Abort Session" }, clientAHeaders)).result as {
      id: string;
    });
    const sub2B = await openAndSubscribe(sess2.id, clientBHeaders);
    await rpc(
      "session.send",
      { sessionId: sess2.id, content: "[slow:2500] 长时间流式任务等待远程中止" },
      clientAHeaders
    );
    await waitUntil(async () => {
      const listed = (await rpc("session.list", {}, clientBHeaders)).result as Array<{
        id: string;
        status: string;
      }>;
      return listed.find((s) => s.id === sess2.id)?.status === "running";
    }, "sess2 running");

    const takeover2 = await rpc(
      "session.takeoverControl",
      { sessionId: sess2.id, clientId: "client-b", deviceLabel: "设备 B · Chrome" },
      clientBHeaders
    );
    expect(takeover2.error).toBeUndefined();
    const abortB = await rpc("session.abort", { sessionId: sess2.id }, clientBHeaders);
    expect(abortB.error).toBeUndefined();
    await waitUntil(
      () => sub2B.events.some((e) => e.event.type === "session.status" && e.event.status === "paused"),
      "sess2 aborted to paused"
    );

    // 3. 设备 B 接管并恢复等待澄清 (awaiting_clarification) 的会话
    const sess3 = ((await rpc("session.create", { title: "Remote Clarify Session" }, clientAHeaders)).result as {
      id: string;
    });
    const sub3B = await openAndSubscribe(sess3.id, clientBHeaders);
    await rpc(
      "session.send",
      { sessionId: sess3.id, content: "[clarify] 需要确认输出语言" },
      clientAHeaders
    );
    await waitUntil(async () => {
      const listed = (await rpc("session.list", {}, clientBHeaders)).result as Array<{
        id: string;
        status: string;
      }>;
      return listed.find((s) => s.id === sess3.id)?.status === "awaiting_clarification";
    }, "sess3 awaiting_clarification");

    const clarifyReq = sub3B.events.find((e) => e.event.type === "clarification.requested");
    expect(clarifyReq).toBeTruthy();
    const clarifyId =
      clarifyReq && clarifyReq.event.type === "clarification.requested" ? clarifyReq.event.interruptId : "clarify-1";

    const rejectedClarifyB = await rpc(
      "session.resumeClarification",
      { sessionId: sess3.id, interruptId: clarifyId, answers: { goal: "Summary" } },
      clientBHeaders
    );
    expect(rejectedClarifyB.error?.message).toMatch(/由其他设备控制|接管此会话/);

    await rpc(
      "session.takeoverControl",
      { sessionId: sess3.id, clientId: "client-b", deviceLabel: "设备 B · Chrome" },
      clientBHeaders
    );
    const resumeClarifyB = await rpc(
      "session.resumeClarification",
      { sessionId: sess3.id, interruptId: clarifyId, answers: { goal: "Summary", output_format: "Markdown" } },
      clientBHeaders
    );
    expect(resumeClarifyB.error).toBeUndefined();
    await waitUntil(
      () => sub3B.events.some((e) => e.event.type === "session.status" && e.event.status === "idle"),
      "sess3 resumed to idle"
    );
  }, 25_000);

  it("streams incremental SSE replay with afterSeq/Last-Event-ID and enforces remote takeover mutex on awaiting_approval (#173)", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "th-srv-sse-approval-173-"));
    const driver = createLocalDriver({
      workspaceRoot: tmpDir,
      dbPath: ":memory:",
      enableBrowser: false
    });
    const server = await createHarnessServer({ driver });
    const baseUrl = await server.listen(0, "127.0.0.1");

    const wsClients: WebSocket[] = [];
    const sseAbortControllers: AbortController[] = [];
    const readerTasks: Array<Promise<void>> = [];

    cleanups.push(async () => {
      for (const ac of sseAbortControllers) {
        ac.abort();
      }
      await Promise.allSettled(readerTasks);
      for (const ws of wsClients) {
        try {
          ws.close();
        } catch {
          // ignore
        }
      }
      await server.close();
      await fs.rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    });

    const rpc = async (
      method: string,
      params: unknown,
      headers: Record<string, string> = {},
      id = 1
    ) => {
      const res = await fetch(`${baseUrl}/rpc`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...headers
        },
        body: JSON.stringify({ jsonrpc: "2.0", id, method, params })
      });
      return (await res.json()) as JsonRpcResponse;
    };

    const clientAHeaders = {
      "X-Harness-Client-Id": "client-a-sse",
      "X-Harness-Device-Label": encodeURIComponent("设备 A · 工作站")
    };
    const clientBHeaders = {
      "X-Harness-Client-Id": "client-b-sse",
      "X-Harness-Device-Label": encodeURIComponent("设备 B · 浏览器")
    };

    await rpc(
      "settings.update",
      {
        providers: [{ id: "prov-mock", name: "Mock", type: "mock", enabled: true }],
        activeModelId: "prov-mock::mock-echo-agent",
        models: [
          {
            id: "prov-mock::mock-echo-agent",
            providerId: "prov-mock",
            provider: "mock",
            model: "mock-echo-agent",
            label: "Mock Agent",
            enabled: true
          }
        ]
      },
      clientAHeaders
    );

    const openSseSubscription = async (
      sessionId: string,
      opts: { afterSeq?: number; lastEventId?: number; headers?: Record<string, string> }
    ) => {
      const ac = new AbortController();
      sseAbortControllers.push(ac);
      const events: HarnessEventEnvelope[] = [];
      const reqHeaders: Record<string, string> = {
        Accept: "text/event-stream",
        ...(opts.headers ?? {})
      };
      let url = `${baseUrl}/events/${encodeURIComponent(sessionId)}`;
      if (opts.lastEventId !== undefined) {
        reqHeaders["Last-Event-ID"] = String(opts.lastEventId);
      } else {
        url += `?afterSeq=${opts.afterSeq ?? 0}`;
      }
      const res = await fetch(url, { headers: reqHeaders, signal: ac.signal });
      expect(res.status).toBe(200);
      const reader = res.body!.getReader();
      const decoder = new TextDecoder();
      let buf = "";

      const task = (async () => {
        try {
          while (!ac.signal.aborted) {
            const { value, done } = await reader.read();
            if (done) break;
            buf += decoder.decode(value, { stream: true });
            let boundaryIdx = buf.indexOf("\n\n");
            while (boundaryIdx >= 0) {
              const rawFrame = buf.slice(0, boundaryIdx);
              buf = buf.slice(boundaryIdx + 2);
              boundaryIdx = buf.indexOf("\n\n");
              const dataLines = rawFrame
                .split(/\r?\n/)
                .filter((line) => line.startsWith("data:"))
                .map((line) => line.slice(5).trim());
              if (dataLines.length === 0) continue;
              try {
                const parsed = JSON.parse(dataLines.join("\n")) as HarnessEventEnvelope;
                if (parsed && typeof parsed.seq === "number" && parsed.event) {
                  events.push(parsed);
                }
              } catch {
                // ignore malformed frames
              }
            }
          }
        } catch {
          // abort 或连接关闭时正常结束
        } finally {
          await reader.cancel().catch(() => {});
        }
      })();
      readerTasks.push(task);

      return { events, abort: () => ac.abort() };
    };

    const openWsSubscription = async (sessionId: string, headers: Record<string, string>) => {
      const ws = new WebSocket(`${baseUrl.replace(/^http/, "ws")}/ws`, { headers });
      wsClients.push(ws);
      const events: HarnessEventEnvelope[] = [];
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("WS subscribe timeout")), 5_000);
        ws.once("open", () => {
          ws.send(JSON.stringify({ type: "subscribe", sessionId, afterSeq: 0 }));
        });
        ws.on("message", (buf) => {
          const msg = JSON.parse(buf.toString()) as {
            type?: string;
            envelope?: HarnessEventEnvelope;
          };
          if (msg.type === "subscribed") {
            clearTimeout(timer);
            resolve();
          } else if (msg.type === "event" && msg.envelope) {
            events.push(msg.envelope);
          }
        });
        ws.once("error", (err) => {
          clearTimeout(timer);
          reject(err);
        });
      });
      return { ws, events };
    };

    const waitUntil = async (cond: () => boolean | Promise<boolean>, label: string, timeoutMs = 8_000) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (await cond()) return;
        await new Promise((r) => setTimeout(r, 25));
      }
      throw new Error(`Timed out waiting for: ${label}`);
    };

    // 1. 双客户端 SSE（afterSeq 查询参数与 Last-Event-ID 请求头）增量回放与接管纠偏
    const sessSse = (await rpc("session.create", { title: "Dual SSE Follow" }, clientAHeaders)).result as {
      id: string;
    };
    const sseSubA = await openSseSubscription(sessSse.id, { afterSeq: 0, headers: clientAHeaders });

    const sendSseRes = await rpc(
      "session.send",
      { sessionId: sessSse.id, content: "[slow-tool:1500] 协议层双客户端 SSE 跟随测试" },
      clientAHeaders
    );
    expect(sendSseRes.error).toBeUndefined();

    await waitUntil(async () => {
      const listed = (await rpc("session.list", {}, clientBHeaders)).result as Array<{
        id: string;
        status: string;
        control?: { controllerClientId: string };
      }>;
      const item = listed.find((s) => s.id === sessSse.id);
      return item?.status === "running" && item.control?.controllerClientId === "client-a-sse";
    }, "sessSse running with client-a-sse");

    const initialDetailB = (await rpc("session.get", { sessionId: sessSse.id }, clientBHeaders)).result as {
      events: HarnessEventEnvelope[];
    };
    const initialLastSeq = initialDetailB.events[initialDetailB.events.length - 1]?.seq ?? 0;
    expect(initialLastSeq).toBeGreaterThan(0);

    const sseSubBQuery = await openSseSubscription(sessSse.id, {
      afterSeq: initialLastSeq,
      headers: clientBHeaders
    });
    const sseSubBLastId = await openSseSubscription(sessSse.id, {
      lastEventId: initialLastSeq,
      headers: clientBHeaders
    });

    const takeoverSse = await rpc(
      "session.takeoverControl",
      { sessionId: sessSse.id, clientId: "client-b-sse", deviceLabel: "设备 B · 浏览器" },
      clientBHeaders
    );
    expect(takeoverSse.error).toBeUndefined();

    await waitUntil(
      () =>
        sseSubA.events.some((e) => e.event.type === "control.transferred" && e.event.controllerClientId === "client-b-sse") &&
        sseSubBQuery.events.some((e) => e.event.type === "control.transferred" && e.event.controllerClientId === "client-b-sse") &&
        sseSubBLastId.events.some((e) => e.event.type === "control.transferred" && e.event.controllerClientId === "client-b-sse"),
      "all SSE streams receive control.transferred"
    );

    const steerAfterSse = await rpc(
      "session.steer",
      { sessionId: sessSse.id, content: "SSE增量跟随纠偏验证" },
      clientBHeaders
    );
    expect(steerAfterSse.error).toBeUndefined();

    await waitUntil(
      () =>
        sseSubA.events.some((e) => e.event.type === "session.status" && e.event.status === "idle") &&
        sseSubBQuery.events.some((e) => e.event.type === "session.status" && e.event.status === "idle") &&
        sseSubBLastId.events.some((e) => e.event.type === "session.status" && e.event.status === "idle"),
      "all SSE streams reach idle"
    );

    for (const stream of [sseSubBQuery.events, sseSubBLastId.events]) {
      expect(stream.every((e) => e.seq > initialLastSeq)).toBe(true);
      expect(stream.some((e) => e.event.type === "steer.accepted")).toBe(true);
      const completed = stream.find((e) => e.event.type === "message.completed");
      expect(completed?.event.type === "message.completed" && completed.event.content).toContain(
        "SSE增量跟随纠偏验证"
      );
    }

    sseSubA.abort();
    sseSubBQuery.abort();
    sseSubBLastId.abort();

    // 2. 双客户端 awaiting_approval 接管互斥与审批恢复
    const sessApproval = (
      await rpc(
        "session.create",
        { title: "Remote Approval Session", permissionMode: "manual" },
        clientAHeaders
      )
    ).result as { id: string };
    const wsA = await openWsSubscription(sessApproval.id, clientAHeaders);

    const sendApprovalRes = await rpc(
      "session.send",
      {
        sessionId: sessApproval.id,
        content: "[write:/server-remote-approval-173.md] 协议层审批接管门禁"
      },
      clientAHeaders
    );
    expect(sendApprovalRes.error).toBeUndefined();

    await waitUntil(async () => {
      const listed = (await rpc("session.list", {}, clientBHeaders)).result as Array<{
        id: string;
        status: string;
      }>;
      return listed.find((s) => s.id === sessApproval.id)?.status === "awaiting_approval";
    }, "sessApproval awaiting_approval");

    const wsB = await openWsSubscription(sessApproval.id, clientBHeaders);
    const approvalReqEv = wsB.events.find((e) => e.event.type === "approval.requested");
    expect(approvalReqEv).toBeTruthy();
    const interruptId =
      approvalReqEv?.event.type === "approval.requested" ? approvalReqEv.event.interruptId : "";
    expect(interruptId).toBeTruthy();

    // 接管前设备 B 尝试批准必须被拒绝
    const rejectedApprovalB = await rpc(
      "session.resumeApproval",
      { sessionId: sessApproval.id, interruptId, decision: "approve" },
      clientBHeaders
    );
    expect(rejectedApprovalB.error?.message).toMatch(/由其他设备控制|接管此会话/);

    // 设备 B 接管控制权 -> 双端收到 control.transferred -> 设备 A 失去审批权限
    const takeoverApprovalRes = await rpc(
      "session.takeoverControl",
      { sessionId: sessApproval.id, clientId: "client-b-sse", deviceLabel: "设备 B · 浏览器" },
      clientBHeaders
    );
    expect(takeoverApprovalRes.error).toBeUndefined();
    const takeoverApprovalResult = takeoverApprovalRes.result as {
      takenOver: boolean;
      control: { controllerClientId: string; controlEpoch: number };
    };
    expect(takeoverApprovalResult.takenOver).toBe(true);
    expect(takeoverApprovalResult.control.controllerClientId).toBe("client-b-sse");
    expect(takeoverApprovalResult.control.controlEpoch).toBe(2);

    await waitUntil(
      () =>
        wsA.events.some(
          (e) =>
            e.event.type === "control.transferred" &&
            e.event.controllerClientId === "client-b-sse" &&
            e.event.controlEpoch === 2
        ) &&
        wsB.events.some(
          (e) =>
            e.event.type === "control.transferred" &&
            e.event.controllerClientId === "client-b-sse" &&
            e.event.controlEpoch === 2
        ),
      "approval control.transferred delivered to both clients"
    );

    const staleApprovalA = await rpc(
      "session.resumeApproval",
      { sessionId: sessApproval.id, interruptId, decision: "approve" },
      clientAHeaders
    );
    expect(staleApprovalA.error?.message).toMatch(/由其他设备控制|接管此会话/);

    // 设备 B 批准执行 -> 双端同步恢复至 idle 并实际写入文件
    const approveB = await rpc(
      "session.resumeApproval",
      { sessionId: sessApproval.id, interruptId, decision: "approve" },
      clientBHeaders
    );
    expect(approveB.error).toBeUndefined();

    await waitUntil(
      () =>
        wsA.events.some((e) => e.event.type === "session.status" && e.event.status === "idle") &&
        wsB.events.some((e) => e.event.type === "session.status" && e.event.status === "idle"),
      "approval session idle on both clients"
    );

    const writtenContent = await driver.fs.read("/server-remote-approval-173.md");
    expect(writtenContent).toContain("协议层审批接管门禁");
  }, 25_000);

  it("broadcasts takeover.resolved across dual WS/SSE clients on resumed and aborted while keeping awaiting_takeover on client disconnect (#174)", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "th-srv-takeover-sync-174-"));
    const baseDriver = createLocalDriver({
      workspaceRoot: tmpDir,
      dbPath: ":memory:",
      enableBrowser: false,
      hostLabel: "Cloud Sandbox (174)",
      environmentMode: "sandbox",
      sandboxId: "sbx-174"
    });
    const guiBrowser: IBrowserDriver = {
      isGuiCapable: true,
      getVncEndpoint: () => "ws://127.0.0.1:6080/websockify",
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
    const server = await createHarnessServer({ driver });
    const baseUrl = await server.listen(0, "127.0.0.1");

    const wsClients: WebSocket[] = [];
    const sseControllers: AbortController[] = [];
    const sseTasks: Array<Promise<void>> = [];

    cleanups.push(async () => {
      for (const ac of sseControllers) {
        ac.abort();
      }
      await Promise.allSettled(sseTasks);
      for (const ws of wsClients) {
        try {
          ws.close();
        } catch {
          // ignore
        }
      }
      await server.close();
      await fs.rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    });

    const rpc = async (
      method: string,
      params: unknown,
      headers: Record<string, string> = {},
      id = 1
    ) => {
      const res = await fetch(`${baseUrl}/rpc`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...headers },
        body: JSON.stringify({ jsonrpc: "2.0", id, method, params })
      });
      return (await res.json()) as JsonRpcResponse;
    };

    const clientAHeaders = {
      "X-Harness-Client-Id": "srv-174-a",
      "X-Harness-Device-Label": encodeURIComponent("设备 A")
    };
    const clientBHeaders = {
      "X-Harness-Client-Id": "srv-174-b",
      "X-Harness-Device-Label": encodeURIComponent("设备 B")
    };

    await rpc(
      "settings.update",
      {
        providers: [{ id: "prov-mock-174", name: "Mock 174", type: "mock", enabled: true }],
        activeModelId: "prov-mock-174::mock-echo-agent",
        models: [
          {
            id: "prov-mock-174::mock-echo-agent",
            providerId: "prov-mock-174",
            provider: "mock",
            model: "mock-echo-agent",
            label: "Mock 174 Agent",
            enabled: true
          }
        ]
      },
      clientAHeaders
    );

    const openWsSub = async (sessionId: string, headers: Record<string, string>) => {
      const ws = new WebSocket(`${baseUrl.replace(/^http/, "ws")}/ws`, { headers });
      wsClients.push(ws);
      const events: HarnessEventEnvelope[] = [];
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("WS subscribe timeout")), 5_000);
        ws.once("open", () => {
          ws.send(JSON.stringify({ type: "subscribe", sessionId, afterSeq: 0 }));
        });
        ws.on("message", (buf) => {
          const msg = JSON.parse(buf.toString()) as {
            type?: string;
            envelope?: HarnessEventEnvelope;
          };
          if (msg.type === "subscribed") {
            clearTimeout(timer);
            resolve();
          } else if (msg.type === "event" && msg.envelope) {
            events.push(msg.envelope);
          }
        });
        ws.once("error", (err) => {
          clearTimeout(timer);
          reject(err);
        });
      });
      return { ws, events };
    };

    const openSseSub = async (sessionId: string, afterSeq: number, headers: Record<string, string>) => {
      const ac = new AbortController();
      sseControllers.push(ac);
      const res = await fetch(`${baseUrl}/events/${encodeURIComponent(sessionId)}?afterSeq=${afterSeq}`, {
        headers,
        signal: ac.signal
      });
      expect(res.status).toBe(200);
      const events: HarnessEventEnvelope[] = [];
      const reader = res.body!.getReader();
      const task = (async () => {
        const decoder = new TextDecoder();
        let buf = "";
        try {
          while (!ac.signal.aborted) {
            const { value, done } = await reader.read();
            if (done) break;
            buf += decoder.decode(value, { stream: true });
            let boundaryIdx = buf.indexOf("\n\n");
            while (boundaryIdx >= 0) {
              const rawFrame = buf.slice(0, boundaryIdx);
              buf = buf.slice(boundaryIdx + 2);
              boundaryIdx = buf.indexOf("\n\n");
              const dataLines = rawFrame
                .split(/\r?\n/)
                .filter((line) => line.startsWith("data:"))
                .map((line) => line.slice(5).trim());
              if (dataLines.length === 0) continue;
              try {
                const parsed = JSON.parse(dataLines.join("\n")) as HarnessEventEnvelope;
                if (parsed && typeof parsed.seq === "number" && parsed.event) {
                  events.push(parsed);
                }
              } catch {
                // ignore malformed frames
              }
            }
          }
        } catch {
          // abort normal close
        } finally {
          await reader.cancel().catch(() => {});
        }
      })();
      sseTasks.push(task);
      return { events, abort: () => ac.abort() };
    };

    const waitUntil = async (cond: () => boolean | Promise<boolean>, label: string, timeoutMs = 8_000) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (await cond()) return;
        await new Promise((r) => setTimeout(r, 25));
      }
      throw new Error(`Timed out waiting for: ${label}`);
    };

    const sess = (await rpc("session.create", { title: "Takeover Sync 174" }, clientAHeaders)).result as {
      id: string;
    };
    const wsA = await openWsSub(sess.id, clientAHeaders);
    const sseA = await openSseSub(sess.id, 0, clientAHeaders);

    await rpc(
      "session.send",
      { sessionId: sess.id, content: "[takeover] 服务端双端同步门禁" },
      clientAHeaders
    );

    await waitUntil(
      () =>
        wsA.events.some((e) => e.event.type === "takeover.requested") &&
        sseA.events.some((e) => e.event.type === "takeover.requested"),
      "client A WS and SSE receive takeover.requested"
    );

    // Client B 建立 WS + SSE 后直接断开连接（模拟关面板/退视窗/刷新），不得结束 awaiting_takeover
    const wsB1 = await openWsSub(sess.id, clientBHeaders);
    const sseB1 = await openSseSub(sess.id, 0, clientBHeaders);
    await waitUntil(
      () =>
        wsB1.events.some((e) => e.event.type === "takeover.requested") &&
        sseB1.events.some((e) => e.event.type === "takeover.requested"),
      "client B receives initial takeover.requested"
    );
    const req1 = wsB1.events.find((e) => e.event.type === "takeover.requested");
    const interrupt1Id = req1?.event.type === "takeover.requested" ? req1.event.interruptId : "";
    expect(interrupt1Id).toBeTruthy();

    wsB1.ws.close();
    sseB1.abort();
    await new Promise((r) => setTimeout(r, 250));

    const detailAfterDisconnect = (
      await rpc("session.get", { sessionId: sess.id }, clientAHeaders)
    ).result as { session: { status: string } };
    expect(detailAfterDisconnect.session.status).toBe("awaiting_takeover");
    expect(wsA.events.some((e) => e.event.type === "takeover.resolved")).toBe(false);
    expect(sseA.events.some((e) => e.event.type === "takeover.resolved")).toBe(false);

    // Client B 重连并点击「我已完成，交还 Agent」（resumed）
    const wsB2 = await openWsSub(sess.id, clientBHeaders);
    const resume1 = await rpc(
      "session.resumeTakeover",
      { sessionId: sess.id, interruptId: interrupt1Id, resolution: "resumed" },
      clientBHeaders
    );
    expect(resume1.error).toBeUndefined();

    await waitUntil(
      () =>
        wsA.events.some(
          (e) =>
            e.event.type === "takeover.resolved" &&
            e.event.interruptId === interrupt1Id &&
            e.event.resolution === "resumed"
        ) &&
        sseA.events.some(
          (e) =>
            e.event.type === "takeover.resolved" &&
            e.event.interruptId === interrupt1Id &&
            e.event.resolution === "resumed"
        ) &&
        wsA.events.some((e) => e.event.type === "session.status" && e.event.status === "idle") &&
        sseA.events.some((e) => e.event.type === "session.status" && e.event.status === "idle"),
      "client A WS and SSE receive takeover.resolved(resumed) -> idle"
    );

    for (const stream of [wsA.events, sseA.events]) {
      const resolved = stream.find(
        (e) => e.event.type === "takeover.resolved" && e.event.interruptId === interrupt1Id
      )!;
      const runningAfter = stream.find(
        (e) => e.seq > resolved.seq && e.event.type === "session.status" && e.event.status === "running"
      );
      const idleAfter = stream.find(
        (e) => e.seq > resolved.seq && e.event.type === "session.status" && e.event.status === "idle"
      );
      expect(runningAfter).toBeDefined();
      expect(idleAfter).toBeDefined();
      expect(runningAfter!.seq).toBeLessThan(idleAfter!.seq);
      expect(
        stream.some(
          (e) =>
            e.event.type === "control.transferred" &&
            e.event.controllerClientId === "srv-174-b"
        )
      ).toBe(true);
    }

    // 第二轮：触发登录接管 -> Client B 提交 aborted -> 双端 WS + SSE 同步收到 takeover.resolved(aborted) -> running -> idle
    const turn2StartSeq = Math.max(...wsA.events.map((e) => e.seq));
    await rpc(
      "session.send",
      { sessionId: sess.id, content: "[takeover:login] 服务端登录接管取消同步" },
      clientAHeaders
    );
    await waitUntil(
      () => wsB2.events.some((e) => e.seq > turn2StartSeq && e.event.type === "takeover.requested"),
      "client B receives second takeover.requested"
    );
    const req2 = wsB2.events.find(
      (e) => e.seq > turn2StartSeq && e.event.type === "takeover.requested"
    );
    const interrupt2Id = req2?.event.type === "takeover.requested" ? req2.event.interruptId : "";
    expect(interrupt2Id).toBeTruthy();

    const abort2 = await rpc(
      "session.resumeTakeover",
      { sessionId: sess.id, interruptId: interrupt2Id, resolution: "aborted" },
      clientBHeaders
    );
    expect(abort2.error).toBeUndefined();

    await waitUntil(
      () =>
        wsA.events.some(
          (e) =>
            e.event.type === "takeover.resolved" &&
            e.event.interruptId === interrupt2Id &&
            e.event.resolution === "aborted"
        ) &&
        sseA.events.some(
          (e) =>
            e.event.type === "takeover.resolved" &&
            e.event.interruptId === interrupt2Id &&
            e.event.resolution === "aborted"
        ) &&
        wsA.events.some(
          (e) => e.seq > (req2?.seq ?? 0) && e.event.type === "session.status" && e.event.status === "idle"
        ) &&
        sseA.events.some(
          (e) => e.seq > (req2?.seq ?? 0) && e.event.type === "session.status" && e.event.status === "idle"
        ),
      "client A WS and SSE receive takeover.resolved(aborted) -> idle"
    );

    const abortedToolEv = wsA.events.find(
      (e) =>
        e.seq > (req2?.seq ?? 0) &&
        e.event.type === "tool.completed" &&
        e.event.toolName === "browser_request_takeover"
    );
    expect(
      abortedToolEv?.event.type === "tool.completed" ? abortedToolEv.event.result : ""
    ).toContain("takeover_aborted");
  }, 25_000);

  it("rejects remote takeover, steer, and abort via RPC when defaultAllowRemoteControl is disabled (#210)", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "th-srv-remote-denied-210-"));
    const driver = createLocalDriver({
      workspaceRoot: tmpDir,
      dbPath: ":memory:",
      enableBrowser: false
    });
    const server = await createHarnessServer({ driver });
    const baseUrl = await server.listen(0, "127.0.0.1");

    cleanups.push(async () => {
      await server.close();
      await fs.rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    });

    const rpc = async (
      method: string,
      params: unknown,
      headers: Record<string, string> = {},
      id = 1
    ) => {
      const res = await fetch(`${baseUrl}/rpc`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...headers },
        body: JSON.stringify({ jsonrpc: "2.0", id, method, params })
      });
      return (await res.json()) as JsonRpcResponse;
    };

    const clientAHeaders = {
      "X-Harness-Client-Id": "client-a-210",
      "X-Harness-Device-Label": encodeURIComponent("设备 A · 工作站")
    };
    const clientBHeaders = {
      "X-Harness-Client-Id": "client-b-210",
      "X-Harness-Device-Label": encodeURIComponent("设备 B · Chrome")
    };

    const settingsUpdate = await rpc(
      "settings.update",
      {
        providers: [{ id: "prov-mock", name: "Mock", type: "mock", enabled: true }],
        activeModelId: "prov-mock::mock-echo-agent",
        models: [
          {
            id: "prov-mock::mock-echo-agent",
            providerId: "prov-mock",
            provider: "mock",
            model: "mock-echo-agent",
            label: "Mock Agent",
            enabled: true
          }
        ],
        worktreePreferences: { defaultAllowRemoteControl: false }
      },
      clientAHeaders
    );
    expect(settingsUpdate.error).toBeUndefined();

    const created = await rpc("session.create", { title: "Denied Remote RPC 210" }, clientAHeaders);
    const sessionId = (created.result as { id: string }).id;

    const sent = await rpc(
      "session.send",
      { sessionId, content: "[slow-tool:1500] 服务端关闭远程接管验证" },
      clientAHeaders
    );
    expect(sent.error).toBeUndefined();

    const waitUntil = async (cond: () => boolean | Promise<boolean>, label: string, timeoutMs = 8_000) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (await cond()) return;
        await new Promise((r) => setTimeout(r, 25));
      }
      throw new Error(`Timed out waiting for: ${label}`);
    };

    await waitUntil(async () => {
      const listRes = await rpc("session.list", {}, clientBHeaders);
      const list = listRes.result as Array<{
        id: string;
        status: string;
        control?: { controllerClientId: string; controlEpoch: number; allowRemoteControl: boolean };
      }>;
      const item = list.find((s) => s.id === sessionId);
      return (
        item?.status === "running" &&
        item.control?.controllerClientId === "client-a-210" &&
        item.control.controlEpoch === 1 &&
        item.control.allowRemoteControl === false
      );
    }, "running session with allowRemoteControl=false");

    const deniedMsg = "该会话未开启远程接管，无法从其他窗口接手。";

    const takeoverDenied = await rpc(
      "session.takeoverControl",
      { sessionId, clientId: "client-b-210", deviceLabel: "设备 B · Chrome" },
      clientBHeaders,
      2
    );
    expect(takeoverDenied.error?.message).toContain(deniedMsg);

    const steerDenied = await rpc(
      "session.steer",
      { sessionId, content: "非法服务端跨端纠偏" },
      clientBHeaders,
      3
    );
    expect(steerDenied.error?.message).toContain(deniedMsg);

    const abortDenied = await rpc("session.abort", { sessionId }, clientBHeaders, 4);
    expect(abortDenied.error?.message).toContain(deniedMsg);

    const detailAfterDeny = (await rpc("session.get", { sessionId }, clientAHeaders, 5)).result as {
      session: {
        status: string;
        control?: { controllerClientId: string; controlEpoch: number; allowRemoteControl: boolean };
      };
    };
    expect(detailAfterDeny.session.status).toBe("running");
    expect(detailAfterDeny.session.control?.controllerClientId).toBe("client-a-210");
    expect(detailAfterDeny.session.control?.controlEpoch).toBe(1);
    expect(detailAfterDeny.session.control?.allowRemoteControl).toBe(false);

    const steerA = await rpc(
      "session.steer",
      { sessionId, content: "原设备服务端合法纠偏" },
      clientAHeaders,
      6
    );
    expect(steerA.error).toBeUndefined();

    let finalEvents: HarnessEventEnvelope[] = [];
    await waitUntil(async () => {
      const det = (await rpc("session.get", { sessionId }, clientAHeaders, 7)).result as {
        session: { status: string };
        events: HarnessEventEnvelope[];
      };
      if (det.session.status === "idle") {
        finalEvents = det.events;
        return true;
      }
      return false;
    }, "session idle after original controller steer");

    const completed = finalEvents
      .map((e) => e.event)
      .filter(
        (ev): ev is Extract<HarnessEventEnvelope["event"], { type: "message.completed" }> =>
          ev.type === "message.completed"
      );
    expect(completed[completed.length - 1]?.content).toContain("原设备服务端合法纠偏");
    expect(completed[completed.length - 1]?.content).not.toContain("非法服务端跨端纠偏");
  }, 25_000);

  it("allows second client to resume or abort awaiting_takeover via RPC and broadcasts takeover.resolved when allowRemoteControl is disabled (#211)", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "th-srv-takeover-211-"));
    const baseDriver = createLocalDriver({
      workspaceRoot: tmpDir,
      dbPath: ":memory:",
      enableBrowser: false
    });
    const guiBrowser: IBrowserDriver = {
      isGuiCapable: true,
      getVncEndpoint: () => "ws://127.0.0.1:6080/websockify",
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
    const server = await createHarnessServer({ driver });
    const baseUrl = await server.listen(0, "127.0.0.1");

    const wsClients: WebSocket[] = [];
    const sseControllers: AbortController[] = [];
    const sseTasks: Array<Promise<void>> = [];

    cleanups.push(async () => {
      for (const ac of sseControllers) {
        ac.abort();
      }
      await Promise.allSettled(sseTasks);
      for (const ws of wsClients) {
        try {
          ws.close();
        } catch {
          // ignore
        }
      }
      await server.close();
      await fs.rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    });

    const rpc = async (
      method: string,
      params: unknown,
      headers: Record<string, string> = {},
      id = 1
    ) => {
      const res = await fetch(`${baseUrl}/rpc`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...headers },
        body: JSON.stringify({ jsonrpc: "2.0", id, method, params })
      });
      return (await res.json()) as JsonRpcResponse;
    };

    const clientAHeaders = {
      "X-Harness-Client-Id": "client-a-211",
      "X-Harness-Device-Label": encodeURIComponent("设备 A · 工作站")
    };
    const clientBHeaders = {
      "X-Harness-Client-Id": "client-b-211",
      "X-Harness-Device-Label": encodeURIComponent("设备 B · Chrome")
    };

    const settingsUpdate = await rpc(
      "settings.update",
      {
        providers: [{ id: "prov-mock", name: "Mock", type: "mock", enabled: true }],
        activeModelId: "prov-mock::mock-echo-agent",
        models: [
          {
            id: "prov-mock::mock-echo-agent",
            providerId: "prov-mock",
            provider: "mock",
            model: "mock-echo-agent",
            label: "Mock Agent",
            enabled: true
          }
        ],
        worktreePreferences: { defaultAllowRemoteControl: false }
      },
      clientAHeaders
    );
    expect(settingsUpdate.error).toBeUndefined();

    const created = await rpc("session.create", { title: "Remote Closed Takeover 211" }, clientAHeaders);
    const sessionId = (created.result as { id: string }).id;

    const openWsSub = async (headers: Record<string, string>) => {
      const ws = new WebSocket(`${baseUrl.replace(/^http/, "ws")}/ws`, { headers });
      wsClients.push(ws);
      const events: HarnessEventEnvelope[] = [];
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("WS subscribe timeout")), 5_000);
        ws.once("open", () => {
          ws.send(JSON.stringify({ type: "subscribe", sessionId, afterSeq: 0 }));
        });
        ws.on("message", (buf) => {
          const msg = JSON.parse(buf.toString()) as {
            type?: string;
            envelope?: HarnessEventEnvelope;
          };
          if (msg.type === "subscribed") {
            clearTimeout(timer);
            resolve();
          } else if (msg.type === "event" && msg.envelope) {
            events.push(msg.envelope);
          }
        });
        ws.once("error", (err) => {
          clearTimeout(timer);
          reject(err);
        });
      });
      return { ws, events };
    };

    const openSseSub = async (headers: Record<string, string>) => {
      const ac = new AbortController();
      sseControllers.push(ac);
      const res = await fetch(`${baseUrl}/events/${encodeURIComponent(sessionId)}?afterSeq=0`, {
        headers,
        signal: ac.signal
      });
      expect(res.status).toBe(200);
      const events: HarnessEventEnvelope[] = [];
      const reader = res.body!.getReader();
      const task = (async () => {
        const decoder = new TextDecoder();
        let buf = "";
        try {
          while (!ac.signal.aborted) {
            const { value, done } = await reader.read();
            if (done) break;
            buf += decoder.decode(value, { stream: true });
            let boundaryIdx = buf.indexOf("\n\n");
            while (boundaryIdx >= 0) {
              const rawFrame = buf.slice(0, boundaryIdx);
              buf = buf.slice(boundaryIdx + 2);
              boundaryIdx = buf.indexOf("\n\n");
              const dataLines = rawFrame
                .split(/\r?\n/)
                .filter((line) => line.startsWith("data:"))
                .map((line) => line.slice(5).trim());
              if (dataLines.length === 0) continue;
              try {
                const parsed = JSON.parse(dataLines.join("\n")) as HarnessEventEnvelope;
                if (parsed && typeof parsed.seq === "number" && parsed.event) {
                  events.push(parsed);
                }
              } catch {
                // ignore malformed frames
              }
            }
          }
        } catch {
          // abort normal close
        } finally {
          await reader.cancel().catch(() => {});
        }
      })();
      sseTasks.push(task);
      return { events, abort: () => ac.abort() };
    };

    const wsA = await openWsSub(clientAHeaders);
    const sseA = await openSseSub(clientAHeaders);
    const wsB = await openWsSub(clientBHeaders);

    const waitUntil = async (cond: () => boolean | Promise<boolean>, label: string, timeoutMs = 8_000) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (await cond()) return;
        await new Promise((r) => setTimeout(r, 25));
      }
      throw new Error(`Timed out waiting for: ${label}`);
    };

    const sent1 = await rpc(
      "session.send",
      { sessionId, content: "[takeover] 服务端关闭远程接管下的人工接管交还" },
      clientAHeaders,
      2
    );
    expect(sent1.error).toBeUndefined();

    await waitUntil(
      () =>
        wsA.events.some((e) => e.event.type === "takeover.requested") &&
        sseA.events.some((e) => e.event.type === "takeover.requested") &&
        wsB.events.some((e) => e.event.type === "takeover.requested"),
      "all streams receive first takeover.requested"
    );

    const req1 = wsB.events.find((e) => e.event.type === "takeover.requested");
    const interrupt1Id = req1?.event.type === "takeover.requested" ? req1.event.interruptId : "";
    expect(interrupt1Id).toBeTruthy();

    // 设备 B 在 awaiting_takeover 下调用 session.takeoverControl 仍必须被拒绝
    const takeoverDenied = await rpc(
      "session.takeoverControl",
      { sessionId, clientId: "client-b-211", deviceLabel: "设备 B · Chrome" },
      clientBHeaders,
      3
    );
    expect(takeoverDenied.error?.message).toContain("该会话未开启远程接管，无法从其他窗口接手。");

    // 设备 B 直接交还（resumed）必须成功并向设备 A 广播 takeover.resolved
    const resumeOk = await rpc(
      "session.resumeTakeover",
      { sessionId, interruptId: interrupt1Id, resolution: "resumed", note: "设备 B 已解决" },
      clientBHeaders,
      4
    );
    expect(resumeOk.error).toBeUndefined();
    expect((resumeOk.result as { resumed: boolean }).resumed).toBe(true);

    await waitUntil(
      () =>
        wsA.events.some(
          (e) =>
            e.event.type === "takeover.resolved" &&
            e.event.interruptId === interrupt1Id &&
            e.event.resolution === "resumed"
        ) &&
        sseA.events.some(
          (e) =>
            e.event.type === "takeover.resolved" &&
            e.event.interruptId === interrupt1Id &&
            e.event.resolution === "resumed"
        ),
      "client A WS and SSE receive takeover.resolved(resumed)"
    );

    await waitUntil(async () => {
      const det = (await rpc("session.get", { sessionId }, clientAHeaders, 5)).result as {
        session: {
          status: string;
          control?: { controllerClientId: string; controlEpoch: number; allowRemoteControl: boolean };
        };
      };
      return (
        det.session.status === "idle" &&
        det.session.control?.controllerClientId === "client-a-211" &&
        det.session.control?.controlEpoch === 1 &&
        det.session.control?.allowRemoteControl === false
      );
    }, "session idle after resumed with control preserved");

    // 第二回合：设备 A 再次触发登录接管，设备 B 取消接管（aborted）
    const turn2MinSeq = Math.max(0, ...wsA.events.map((e) => e.seq));
    const sent2 = await rpc(
      "session.send",
      { sessionId, content: "[takeover:login] 服务端关闭远程接管下的人工接管取消" },
      clientAHeaders,
      6
    );
    expect(sent2.error).toBeUndefined();

    await waitUntil(
      () =>
        wsA.events.some((e) => e.seq > turn2MinSeq && e.event.type === "takeover.requested") &&
        wsB.events.some((e) => e.seq > turn2MinSeq && e.event.type === "takeover.requested"),
      "second takeover.requested received"
    );
    const req2 = wsB.events.find((e) => e.seq > turn2MinSeq && e.event.type === "takeover.requested");
    const interrupt2Id = req2?.event.type === "takeover.requested" ? req2.event.interruptId : "";
    expect(interrupt2Id).toBeTruthy();

    const abortOk = await rpc(
      "session.resumeTakeover",
      { sessionId, interruptId: interrupt2Id, resolution: "aborted" },
      clientBHeaders,
      7
    );
    expect(abortOk.error).toBeUndefined();
    expect((abortOk.result as { resumed: boolean }).resumed).toBe(true);

    await waitUntil(
      () =>
        wsA.events.some(
          (e) =>
            e.event.type === "takeover.resolved" &&
            e.event.interruptId === interrupt2Id &&
            e.event.resolution === "aborted"
        ) &&
        sseA.events.some(
          (e) =>
            e.event.type === "takeover.resolved" &&
            e.event.interruptId === interrupt2Id &&
            e.event.resolution === "aborted"
        ),
      "client A WS and SSE receive takeover.resolved(aborted)"
    );

    await waitUntil(async () => {
      const det = (await rpc("session.get", { sessionId }, clientAHeaders, 8)).result as {
        session: { status: string };
      };
      return det.session.status === "idle";
    }, "session idle after aborted takeover");
  }, 25_000);

  it("broadcasts control.transferred on original device reclaim and rejects displaced client over WS/SSE (#212)", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "th-srv-reclaim-212-"));
    const driver = createLocalDriver({
      workspaceRoot: tmpDir,
      dbPath: ":memory:",
      enableBrowser: false
    });
    const server = await createHarnessServer({ driver });
    const baseUrl = await server.listen(0, "127.0.0.1");

    const wsClients: WebSocket[] = [];
    const sseControllers: AbortController[] = [];
    const sseTasks: Array<Promise<void>> = [];

    cleanups.push(async () => {
      for (const ac of sseControllers) {
        ac.abort();
      }
      await Promise.allSettled(sseTasks);
      for (const ws of wsClients) {
        try {
          ws.close();
        } catch {
          // ignore
        }
      }
      await server.close();
      await fs.rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    });

    const rpc = async (
      method: string,
      params: unknown,
      headers: Record<string, string> = {},
      id = 1
    ) => {
      const res = await fetch(`${baseUrl}/rpc`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...headers },
        body: JSON.stringify({ jsonrpc: "2.0", id, method, params })
      });
      return (await res.json()) as JsonRpcResponse;
    };

    const clientAHeaders = {
      "X-Harness-Client-Id": "client-a-212",
      "X-Harness-Device-Label": encodeURIComponent("设备 A · 工作站")
    };
    const clientBHeaders = {
      "X-Harness-Client-Id": "client-b-212",
      "X-Harness-Device-Label": encodeURIComponent("设备 B · Chrome")
    };

    const settingsUpdate = await rpc(
      "settings.update",
      {
        providers: [{ id: "prov-mock", name: "Mock", type: "mock", enabled: true }],
        activeModelId: "prov-mock::mock-echo-agent",
        models: [
          {
            id: "prov-mock::mock-echo-agent",
            providerId: "prov-mock",
            provider: "mock",
            model: "mock-echo-agent",
            label: "Mock Agent",
            enabled: true
          }
        ],
        worktreePreferences: { defaultAllowRemoteControl: true }
      },
      clientAHeaders
    );
    expect(settingsUpdate.error).toBeUndefined();

    const created = await rpc("session.create", { title: "Reclaim Mutex RPC 212" }, clientAHeaders);
    const sessionId = (created.result as { id: string }).id;

    const openWsSub = async (headers: Record<string, string>) => {
      const ws = new WebSocket(`${baseUrl.replace(/^http/, "ws")}/ws`, { headers });
      wsClients.push(ws);
      const events: HarnessEventEnvelope[] = [];
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("WS subscribe timeout")), 5_000);
        ws.once("open", () => {
          ws.send(JSON.stringify({ type: "subscribe", sessionId, afterSeq: 0 }));
        });
        ws.on("message", (buf) => {
          const msg = JSON.parse(buf.toString()) as {
            type?: string;
            envelope?: HarnessEventEnvelope;
          };
          if (msg.type === "subscribed") {
            clearTimeout(timer);
            resolve();
          } else if (msg.type === "event" && msg.envelope) {
            events.push(msg.envelope);
          }
        });
        ws.once("error", (err) => {
          clearTimeout(timer);
          reject(err);
        });
      });
      return { ws, events };
    };

    const openSseSub = async (headers: Record<string, string>) => {
      const ac = new AbortController();
      sseControllers.push(ac);
      const res = await fetch(`${baseUrl}/events/${encodeURIComponent(sessionId)}?afterSeq=0`, {
        headers,
        signal: ac.signal
      });
      expect(res.status).toBe(200);
      const events: HarnessEventEnvelope[] = [];
      const reader = res.body!.getReader();
      const task = (async () => {
        const decoder = new TextDecoder();
        let buf = "";
        try {
          while (!ac.signal.aborted) {
            const { value, done } = await reader.read();
            if (done) break;
            buf += decoder.decode(value, { stream: true });
            let boundaryIdx = buf.indexOf("\n\n");
            while (boundaryIdx >= 0) {
              const rawFrame = buf.slice(0, boundaryIdx);
              buf = buf.slice(boundaryIdx + 2);
              boundaryIdx = buf.indexOf("\n\n");
              const dataLines = rawFrame
                .split(/\r?\n/)
                .filter((line) => line.startsWith("data:"))
                .map((line) => line.slice(5).trim());
              if (dataLines.length === 0) continue;
              try {
                const parsed = JSON.parse(dataLines.join("\n")) as HarnessEventEnvelope;
                if (parsed && typeof parsed.seq === "number" && parsed.event) {
                  events.push(parsed);
                }
              } catch {
                // ignore malformed frames
              }
            }
          }
        } catch {
          // abort normal close
        } finally {
          await reader.cancel().catch(() => {});
        }
      })();
      sseTasks.push(task);
      return { events, abort: () => ac.abort() };
    };

    const waitUntil = async (cond: () => boolean | Promise<boolean>, label: string, timeoutMs = 8_000) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (await cond()) return;
        await new Promise((r) => setTimeout(r, 25));
      }
      throw new Error(`Timed out waiting for: ${label}`);
    };

    const wsA = await openWsSub(clientAHeaders);
    const wsB = await openWsSub(clientBHeaders);
    const sseB = await openSseSub(clientBHeaders);

    // 1. 设备 A 发起运行中任务（epoch 1）
    const sent = await rpc(
      "session.send",
      { sessionId, content: "[slow-tool:2500] 服务端收回控制权互斥验证" },
      clientAHeaders,
      2
    );
    expect(sent.error).toBeUndefined();

    await waitUntil(
      () =>
        wsA.events.some(
          (e) =>
            e.event.type === "control.transferred" &&
            e.event.controllerClientId === "client-a-212" &&
            e.event.controlEpoch === 1
        ),
      "initial control.transferred(epoch=1)"
    );

    // 2. 设备 B 接管控制权（epoch 2）
    const takeB = await rpc(
      "session.takeoverControl",
      { sessionId, clientId: "client-b-212", deviceLabel: "设备 B · Chrome" },
      clientBHeaders,
      3
    );
    expect(takeB.error).toBeUndefined();
    expect((takeB.result as { control: { controlEpoch: number } }).control.controlEpoch).toBe(2);

    await waitUntil(
      () =>
        wsA.events.some(
          (e) =>
            e.event.type === "control.transferred" &&
            e.event.controllerClientId === "client-b-212" &&
            e.event.controlEpoch === 2
        ),
      "client A observes control.transferred(epoch=2)"
    );

    // 3. 设备 A 收回控制权（epoch 3），A/B WS 与 B SSE 均实时收到转移广播
    const reclaimA = await rpc(
      "session.takeoverControl",
      { sessionId, clientId: "client-a-212", deviceLabel: "设备 A · 工作站" },
      clientAHeaders,
      4
    );
    expect(reclaimA.error).toBeUndefined();
    expect(
      (reclaimA.result as { takenOver: boolean; control: { controllerClientId: string; controlEpoch: number } })
    ).toMatchObject({
      takenOver: true,
      control: { controllerClientId: "client-a-212", controlEpoch: 3 }
    });

    const matchReclaimEvent = (e: HarnessEventEnvelope) =>
      e.event.type === "control.transferred" &&
      e.event.controllerClientId === "client-a-212" &&
      e.event.previousControllerClientId === "client-b-212" &&
      e.event.controlEpoch === 3;

    await waitUntil(
      () => wsA.events.some(matchReclaimEvent) && wsB.events.some(matchReclaimEvent) && sseB.events.some(matchReclaimEvent),
      "both WS and SSE receive reclaim control.transferred(epoch=3)"
    );

    // 4. 失权设备 B 尝试 steer / abort / send 均被拒绝且 epoch 维持 3
    const mutexMsg = "当前会话正由其他设备控制，请先接管此会话后再操作。";
    const steerB = await rpc("session.steer", { sessionId, content: "非法收回后纠偏212" }, clientBHeaders, 5);
    expect(steerB.error?.message).toContain(mutexMsg);

    const abortB = await rpc("session.abort", { sessionId }, clientBHeaders, 6);
    expect(abortB.error?.message).toContain(mutexMsg);

    const sendB = await rpc("session.send", { sessionId, content: "非法收回后发送212" }, clientBHeaders, 7);
    expect(sendB.error?.message).toContain("当前回合仍在运行");

    // 5. 设备 A 发送纠偏并完成回合，双方均收到一致最终内容
    const steerA = await rpc("session.steer", { sessionId, content: "原设备收回后服务端合法纠偏212" }, clientAHeaders, 8);
    expect(steerA.error).toBeUndefined();

    await waitUntil(async () => {
      const det = (await rpc("session.get", { sessionId }, clientAHeaders, 9)).result as {
        session: { status: string; control?: { controllerClientId: string; controlEpoch: number } };
      };
      return (
        det.session.status === "idle" &&
        det.session.control?.controllerClientId === "client-a-212" &&
        det.session.control?.controlEpoch === 3
      );
    }, "session idle at epoch 3 under client-a-212");

    const isCompletedWithReclaimSteer = (e: HarnessEventEnvelope) =>
      e.event.type === "message.completed" && e.event.content.includes("原设备收回后服务端合法纠偏212");
    await waitUntil(
      () => wsA.events.some(isCompletedWithReclaimSteer) && wsB.events.some(isCompletedWithReclaimSteer),
      "both WS clients receive final message.completed"
    );
    expect(wsB.events.some((e) => e.event.type === "message.completed" && e.event.content.includes("非法收回后纠偏212"))).toBe(
      false
    );
  }, 25_000);
});
