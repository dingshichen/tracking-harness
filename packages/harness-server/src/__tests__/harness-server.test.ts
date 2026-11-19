import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { createLocalDriver } from "@tracking-harness/driver-local";
import type { HarnessEventEnvelope, JsonRpcResponse } from "@tracking-harness/protocol";
import { createHarnessServer } from "../index.js";

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

describe("harness-server (HTTP RPC + WS + SSE offline replay)", () => {
  it("handles JSON-RPC session lifecycle, WS streaming, and SSE cursor replay", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "th-srv-"));
    const driver = createLocalDriver({
      workspaceRoot: tmpDir,
      dbPath: ":memory:",
      enableBrowser: false
    });
    const server = await createHarnessServer({ driver });
    const baseUrl = await server.listen(0, "127.0.0.1");

    cleanups.push(async () => {
      await server.close();
      await fs.rm(tmpDir, { recursive: true, force: true });
    });

    // 1. Health check
    const health = (await (await fetch(`${baseUrl}/health`)).json()) as {
      ok: boolean;
      mode: string;
    };
    expect(health.ok).toBe(true);
    expect(health.mode).toBe("local");

    // 1b. Verify settings start empty, fetch models via RPC, and enable a model
    const initialSettingsRpc = (await (
      await fetch(`${baseUrl}/rpc`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 10,
          method: "settings.get",
          params: {}
        })
      })
    ).json()) as JsonRpcResponse;
    expect((initialSettingsRpc.result as { models: unknown[]; providers: unknown[] }).providers).toEqual([]);
    expect((initialSettingsRpc.result as { models: unknown[]; providers: unknown[] }).models).toEqual([]);

    const fetchModelsRpc = (await (
      await fetch(`${baseUrl}/rpc`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 11,
          method: "provider.fetchModels",
          params: { type: "mock" }
        })
      })
    ).json()) as JsonRpcResponse;
    const fetchedModels = (fetchModelsRpc.result as { models: Array<{ model: string; label: string }> }).models;
    expect(fetchedModels[0]?.model).toBe("mock-echo-agent");

    const providerSavedRpc = (await (
      await fetch(`${baseUrl}/rpc`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 12,
          method: "settings.update",
          params: {
            providers: [{ id: "prov-mock", name: "Mock", type: "mock", enabled: true }]
          }
        })
      })
    ).json()) as JsonRpcResponse;
    expect(
      (providerSavedRpc.result as { providers: unknown[]; gateways: unknown[] }).providers
    ).toHaveLength(1);
    const preservedGatewayCount = (
      providerSavedRpc.result as { gateways: unknown[] }
    ).gateways.length;
    expect(preservedGatewayCount).toBeGreaterThan(0);

    // Partial update of models & activeModelId must preserve existing providers and gateways
    const modelsSavedRpc = (await (
      await fetch(`${baseUrl}/rpc`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 13,
          method: "settings.update",
          params: {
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
          }
        })
      })
    ).json()) as JsonRpcResponse;
    const mergedSettings = modelsSavedRpc.result as {
      providers: Array<{ id: string }>;
      models: Array<{ id: string }>;
      gateways: unknown[];
    };
    expect(mergedSettings.providers.map((p) => p.id)).toEqual(["prov-mock"]);
    expect(mergedSettings.models.map((m) => m.id)).toEqual(["prov-mock::mock-echo-agent"]);
    expect(mergedSettings.gateways).toHaveLength(preservedGatewayCount);

    // 2. Create session via JSON-RPC POST /rpc
    const createRpc = (await (
      await fetch(`${baseUrl}/rpc`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "session.create",
          params: { title: "Server Test" }
        })
      })
    ).json()) as JsonRpcResponse;
    const session = createRpc.result as { id: string };
    expect(session.id).toMatch(/^sess_/);

    // 3. Connect WS and subscribe before sending message
    const wsUrl = baseUrl.replace("http://", "ws://") + "/ws";
    const ws = new WebSocket(wsUrl);
    const wsEvents: HarnessEventEnvelope[] = [];

    await new Promise<void>((resolve, reject) => {
      ws.once("open", () => {
        ws.send(JSON.stringify({ type: "subscribe", sessionId: session.id, afterSeq: 0 }));
      });
      ws.on("message", (buf) => {
        const msg = JSON.parse(buf.toString()) as { type?: string; envelope?: HarnessEventEnvelope };
        if (msg.type === "subscribed") resolve();
        if (msg.type === "event" && msg.envelope) {
          wsEvents.push(msg.envelope);
        }
      });
      ws.once("error", reject);
    });

    // 4. Send message via JSON-RPC
    await fetch(`${baseUrl}/rpc`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "session.send",
        params: { sessionId: session.id, content: "Echo from server test" }
      })
    });

    // Wait until message.completed arrives over WS
    const deadline = Date.now() + 5000;
    while (
      Date.now() < deadline &&
      !wsEvents.some((e) => e.event.type === "message.completed")
    ) {
      await new Promise((r) => setTimeout(r, 25));
    }
    ws.close();
    expect(wsEvents.some((e) => e.event.type === "message.completed")).toBe(true);

    // 5. Verify SSE offline replay with ?afterSeq=1
    const sseController = new AbortController();
    const sseRes = await fetch(`${baseUrl}/events/${session.id}?afterSeq=1`, {
      signal: sseController.signal
    });
    const reader = sseRes.body!.getReader();
    const decoder = new TextDecoder();
    let sseChunk = "";
    const sseDeadline = Date.now() + 2000;
    while (Date.now() < sseDeadline && !sseChunk.includes("message.completed")) {
      const { value, done } = await reader.read();
      if (done) break;
      sseChunk += decoder.decode(value, { stream: true });
    }
    sseController.abort();

    expect(sseChunk).toContain('"replay":true');
    expect(sseChunk).toContain("message.completed");
  });
});
