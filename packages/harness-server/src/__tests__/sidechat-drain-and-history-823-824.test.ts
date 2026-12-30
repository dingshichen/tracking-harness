import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { createLocalDriver } from "@tracking-harness/driver-local";
import { HarnessEngine } from "@tracking-harness/harness-core";
import { createHarnessServer } from "../server.js";
import { cleanups, registerServerCleanup } from "./helpers/harness-server-helpers.js";

registerServerCleanup();

function createSseChatResponse(content: string): Response {
  const chunks = [
    `data: ${JSON.stringify({
      id: "chatcmpl-srv-side",
      object: "chat.completion.chunk",
      choices: [{ index: 0, delta: { role: "assistant", content }, finish_reason: null }]
    })}\n\n`,
    `data: ${JSON.stringify({
      id: "chatcmpl-srv-side",
      object: "chat.completion.chunk",
      choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 }
    })}\n\n`,
    "data: [DONE]\n\n"
  ];
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(chunk));
      }
      controller.close();
    }
  });
  return new Response(stream, {
    status: 200,
    headers: { "content-type": "text/event-stream; charset=utf-8" }
  });
}

describe("HarnessServer Side Chat 平滑排空保障 (#824)", () => {
  it("唯一在途工作是 session.sideChat 时，/internal/status 报告忙碌且 /internal/drain 等待其完成", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "th-srv-sidechat-drain-"));
    cleanups.push(async () => {
      await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    });

    const upstreamControl: {
      release: (() => void) | null;
      notifyEntered: (() => void) | null;
    } = {
      release: null,
      notifyEntered: null
    };
    const upstreamEntered = new Promise<void>((resolve) => {
      upstreamControl.notifyEntered = resolve;
    });

    const fetchImpl: typeof fetch = async () => {
      upstreamControl.notifyEntered?.();
      await new Promise<void>((resolve) => {
        upstreamControl.release = resolve;
      });
      return createSseChatResponse("服务端侧边回答已送达");
    };

    const driver = createLocalDriver({
      workspaceRoot: tmpDir,
      dbPath: path.join(tmpDir, "harness.db"),
      enableBrowser: false
    });
    const engine = new HarnessEngine({
      driver,
      modelFactoryOptions: { fetchImpl }
    });
    const server = await createHarnessServer({
      driver,
      engine
    });
    cleanups.push(async () => {
      await server.close();
    });

    await server.engine.updateSettings({
      activeModelId: "prov-openai::gpt-5-mini",
      providers: [
        {
          id: "prov-openai",
          name: "Mock OpenAI",
          type: "openai",
          enabled: true,
          baseUrl: "http://127.0.0.1:19998/v1",
          apiKey: "sk-test-local"
        }
      ],
      models: [
        {
          id: "prov-openai::gpt-5-mini",
          providerId: "prov-openai",
          provider: "openai",
          model: "gpt-5-mini",
          label: "GPT-5 Mini",
          enabled: true,
          reasoningEffort: "high",
          contextWindowTokens: 128_000,
          maxOutputTokens: 4096,
          temperature: 0.2,
          fallbackModels: []
        }
      ]
    });

    const baseUrl = await server.listen(0, "127.0.0.1");
    const session = await server.engine.createSession({ title: "Drain Side Chat #824" });

    // 发起唯一在途工作：session.sideChat RPC
    const rpcPromise = fetch(`${baseUrl}/rpc`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: "side-drain-1",
        method: "session.sideChat",
        params: {
          sessionId: session.id,
          sideChatId: "side_drain_req",
          prompt: "Explain graceful drain"
        }
      })
    }).then((r) => r.json() as Promise<{ result?: { sideChatId: string; answer: string } }>);

    await upstreamEntered;

    // 1. /internal/status 必须报告 busy: true、activeRuns: 1、activeSideChats: 1
    const statusRes = await fetch(`${baseUrl}/internal/status`);
    const statusBody = (await statusRes.json()) as {
      busy: boolean;
      activeRuns: number;
      activeSideChats?: number;
      busyReasons: string[];
    };
    expect(statusBody.busy).toBe(true);
    expect(statusBody.activeRuns).toBe(1);
    expect(statusBody.activeSideChats).toBe(1);
    expect(statusBody.busyReasons).toContain("side_chat");

    // 2. 短超时试探排空（revertIfBusy: true）必须返回 drained: false
    const probeDrainRes = await fetch(`${baseUrl}/internal/drain`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ waitMs: 30, revertIfBusy: true })
    });
    const probeDrainBody = (await probeDrainRes.json()) as { drained: boolean };
    expect(probeDrainBody.drained).toBe(false);

    // 3. 启动等待排空，随后释放模拟上游：排空必须等待 Side Chat 结束后才返回 drained: true
    let released = false;
    let drainResolvedBeforeRelease = false;
    const drainPromise = fetch(`${baseUrl}/internal/drain`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ waitMs: 3000 })
    })
      .then((r) => r.json() as Promise<{ drained: boolean; status: { busy: boolean; activeRuns: number } }>)
      .then((data) => {
        if (!released) drainResolvedBeforeRelease = true;
        return data;
      });

    await new Promise((r) => setTimeout(r, 40));
    expect(drainResolvedBeforeRelease).toBe(false);
    released = true;
    upstreamControl.release?.();

    const [rpcJson, drainJson] = await Promise.all([rpcPromise, drainPromise]);
    expect(rpcJson.result?.answer).toBe("服务端侧边回答已送达");
    expect(drainJson.drained).toBe(true);
    expect(drainJson.status.busy).toBe(false);
    expect(drainJson.status.activeRuns).toBe(0);
  });
});
