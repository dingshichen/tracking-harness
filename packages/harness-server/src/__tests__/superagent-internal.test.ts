import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { createLocalDriver } from "@tracking-harness/driver-local";
import { createHarnessServer } from "../index.js";
import { cleanups, registerServerCleanup } from "./helpers/harness-server-helpers.js";

registerServerCleanup();

describe("harness-server internal Super-agent worker endpoints", () => {
  it("enforces internal token and stops an active Super-agent worker via /internal/superagent/worker/stop", async () => {
    const baseDir = await fs.mkdtemp(path.join(os.tmpdir(), "th-sa-stop-srv-"));
    const wsDir = path.join(baseDir, "ws");
    const dataDir = path.join(baseDir, "data");
    await fs.mkdir(wsDir, { recursive: true });
    await fs.mkdir(dataDir, { recursive: true });

    const driver = createLocalDriver({
      workspaceRoot: wsDir,
      dbPath: path.join(dataDir, "harness.db"),
      enableBrowser: false
    });
    const internalToken = "sa-stop-internal-secret";
    const server = await createHarnessServer({
      driver,
      internalToken,
      allowLocalCustomProviders: false
    });
    const baseUrl = await server.listen(0, "127.0.0.1");
    cleanups.push(async () => {
      await server.close();
      await fs.rm(baseDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
    });

    const ctxPayload = {
      managed: true,
      allowLocalCustomProviders: false,
      llmGatewayBaseUrl: "http://127.0.0.1:17721/llm",
      llmToken: "tok",
      models: [
        {
          id: "mock::echo",
          providerId: "mock",
          providerName: "Mock",
          providerType: "mock",
          modelKey: "mock-echo-agent",
          label: "Mock Echo",
          enabled: true,
          scope: "org",
          reasoningEffort: "high",
          contextWindowTokens: 128_000,
          maxOutputTokens: 16_384,
          temperature: 0.2,
          fallbackModelIds: []
        }
      ],
      defaultModelId: "mock::echo",
      mcpCatalog: []
    };
    const ctxB64 = Buffer.from(JSON.stringify(ctxPayload), "utf8").toString("base64url");

    // 缺少 internalToken 必须拒绝
    const unauthRes = await fetch(`${baseUrl}/internal/superagent/worker/stop`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ botId: "bot_1", ticketId: "tkt_1", sessionId: "sa-worker-tkt_1" })
    });
    expect(unauthRes.status).toBe(401);

    // 启动慢速 Worker 并立刻通过 stop 终止
    const launchRes = await fetch(`${baseUrl}/internal/superagent/worker/launch`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-harness-internal-token": internalToken,
        "x-harness-runtime-context": ctxB64
      },
      body: JSON.stringify({
        botId: "bot_srv_1",
        ticketId: "tkt_srv_1",
        assignmentId: "asg_srv_1",
        sessionId: "sa-worker-tkt_srv_1",
        shortName: "srv-slow-test",
        title: "慢速测试任务",
        messageId: "msg_launch_1",
        text: JSON.stringify({
          ticket_id: "tkt_srv_1",
          title: "慢速测试任务",
          trigger: { trigger_id: "trg_1", text: "[sa-slow:1800]" }
        }),
        modelId: "mock::echo",
        callback: {
          baseUrl: "http://127.0.0.1:1",
          token: "cb_tok",
          botId: "bot_srv_1",
          botName: "运维助手",
          botInstructions: "",
          botMemory: ""
        }
      })
    });
    expect(launchRes.status).toBe(200);
    const launchBody = (await launchRes.json()) as { accepted: boolean };
    expect(launchBody.accepted).toBe(true);

    // 确认每请求隔离：全局 engine.getManagedContext() 未被污染
    expect(server.engine.getManagedContext()).toBeNull();

    const stopRes = await fetch(`${baseUrl}/internal/superagent/worker/stop`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-harness-internal-token": internalToken
      },
      body: JSON.stringify({
        botId: "bot_srv_1",
        ticketId: "tkt_srv_1",
        sessionId: "sa-worker-tkt_srv_1",
        reason: "stopped_by_test Bearer super_secret_token_999 sk-live-secret-1234567890"
      })
    });
    expect(stopRes.status).toBe(200);
    expect(((await stopRes.json()) as { stopped: boolean }).stopped).toBe(true);

    // 校验 /internal/superagent/diagnostics 必须强制 internalToken 且对轨迹脱敏
    const unauthDiagRes = await fetch(`${baseUrl}/internal/superagent/diagnostics`);
    expect(unauthDiagRes.status).toBe(401);

    const diagRes = await fetch(`${baseUrl}/internal/superagent/diagnostics?botId=bot_srv_1`, {
      headers: { "x-harness-internal-token": internalToken }
    });
    expect(diagRes.status).toBe(200);
    const diag = (await diagRes.json()) as {
      mode: string;
      workers: Array<{ botId: string; ticketId: string; shortName?: string }>;
      recentEvents: Array<{ event: string; summary: string; detail?: string }>;
    };
    expect(diag.mode).toBe("local");
    expect(diag.workers.some((w) => w.botId === "bot_srv_1" && w.ticketId === "tkt_srv_1")).toBe(true);
    expect(diag.recentEvents.some((e) => e.event === "worker.launched")).toBe(true);
    const stopEv = diag.recentEvents.find((e) => e.event === "worker.stopped");
    expect(stopEv).toBeTruthy();
    expect(stopEv!.summary).toContain("[REDACTED]");
    expect(stopEv!.summary).not.toContain("super_secret_token_999");
    expect(stopEv!.summary).not.toContain("sk-live-secret-1234567890");
  }, 20_000);
});
