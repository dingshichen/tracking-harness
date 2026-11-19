import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import type { HarnessEventEnvelope, JsonRpcResponse } from "@tracking-harness/protocol";
import {
  createControlPlaneServer,
  LocalProcessSandboxLifecycleManager
} from "../index.js";

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

describe("apps/control-plane", () => {
  it("routes sessions to persistent sandbox, triggers Webhook Routine, and replays offline events", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "th-cp-"));
    const manager = new LocalProcessSandboxLifecycleManager(tmpDir);
    const cp = await createControlPlaneServer({ sandboxManager: manager });
    const baseUrl = await cp.listen(0, "127.0.0.1");

    cleanups.push(async () => {
      await cp.close();
      await fs.rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    });

    // 1. Register a Routine and configure an enabled provider/model via gateway RPC
    const settingsRes = (await (
      await fetch(`${baseUrl}/rpc?workspaceId=bot-ws`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 0,
          method: "settings.update",
          params: {
            activeModelId: "prov-mock::mock-echo-agent",
            providers: [{ id: "prov-mock", name: "Mock", type: "mock", enabled: true }],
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
    expect(settingsRes.error).toBeUndefined();

    const routineRes = (await (
      await fetch(`${baseUrl}/rpc?workspaceId=bot-ws`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "routine.upsert",
          params: {
            id: "rtn-webhook-1",
            name: "Nightly Market Scan",
            prompt: "Summarize daily logs",
            webhookEnabled: true,
            enabled: true,
            workspaceId: "bot-ws",
            lastStatus: "idle"
          }
        })
      })
    ).json()) as JsonRpcResponse;
    expect(routineRes.error).toBeUndefined();

    // 2. Trigger Routine via Webhook while user is offline!
    const hookRes = (await (
      await fetch(`${baseUrl}/webhooks/rtn-webhook-1?workspaceId=bot-ws`, {
        method: "POST"
      })
    ).json()) as { ok: boolean; sessionId: string; runId: string };
    expect(hookRes.ok).toBe(true);
    expect(hookRes.sessionId).toMatch(/^sess_/);

    // Give background routine turn a moment to complete while offline
    await new Promise((r) => setTimeout(r, 350));

    // 3. Reconnect client via WS gateway and replay offline events from seq 0
    const ws = new WebSocket(`${baseUrl.replace("http://", "ws://")}/ws?workspaceId=bot-ws`);
    const replayed: HarnessEventEnvelope[] = [];
    await new Promise<void>((resolve, reject) => {
      ws.once("open", () => {
        ws.send(JSON.stringify({ type: "subscribe", sessionId: hookRes.sessionId, afterSeq: 0 }));
      });
      ws.on("message", (buf) => {
        const msg = JSON.parse(buf.toString()) as { type?: string; envelope?: HarnessEventEnvelope };
        if (msg.type === "event" && msg.envelope) {
          replayed.push(msg.envelope);
          if (msg.envelope.event.type === "message.completed") {
            resolve();
          }
        }
      });
      ws.once("error", reject);
    });
    ws.close();

    expect(replayed.some((e) => e.event.type === "routine.triggered")).toBe(true);
    expect(replayed.some((e) => e.event.type === "message.completed" && e.replay === true)).toBe(true);
  });
});
