import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import WebSocket from "ws";
import { createLocalDriver } from "@tracking-harness/driver-local";
import { HarnessEngine } from "@tracking-harness/harness-core";
import type { HarnessEventEnvelope, JsonRpcResponse } from "@tracking-harness/protocol";
import { createHarnessServer } from "../index.js";
import { cleanups, registerServerCleanup } from "./helpers/harness-server-helpers.js";

registerServerCleanup();

describe("harness-server session RPC, WS/SSE streaming & persistence", () => {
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

    // 1. 健康检查
    const health = (await (await fetch(`${baseUrl}/health`)).json()) as {
      ok: boolean;
      mode: string;
    };
    expect(health.ok).toBe(true);
    expect(health.mode).toBe("local");

    // 1b. 验证设置初始为空，通过 RPC 获取模型并启用模型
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

    // 部分更新 models 和 activeModelId 时必须保留现有 providers 和 gateways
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

    // 2. 通过 JSON-RPC POST /rpc 创建会话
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

    // 3. 连接 WS，并在发送消息前订阅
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

    // 4. 通过 JSON-RPC 发送消息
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

    // 等待通过 WS 收到 message.completed
    const deadline = Date.now() + 5000;
    while (
      Date.now() < deadline &&
      !wsEvents.some((e) => e.event.type === "message.completed")
    ) {
      await new Promise((r) => setTimeout(r, 25));
    }
    ws.close();
    expect(wsEvents.some((e) => e.event.type === "message.completed")).toBe(true);

    // 5. 验证 SSE 使用 ?afterSeq=1 回放离线事件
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

    // 6. 验证 session.update / session.delete / sessionGroup.* RPC
    const rpcCall = async (id: number, method: string, params: unknown) => {
      const res = await fetch(`${baseUrl}/rpc`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id, method, params })
      });
      return (await res.json()) as JsonRpcResponse;
    };

    const createdGroup = await rpcCall(20, "sessionGroup.create", { name: "产品需求" });
    const groupObj = createdGroup.result as { id: string; name: string };
    expect(groupObj.name).toBe("产品需求");

    const updatedSess = await rpcCall(21, "session.update", {
      sessionId: session.id,
      title: "新对话标题",
      isUnread: true,
      isPinned: true,
      groupId: groupObj.id
    });
    expect((updatedSess.result as { title: string; isPinned: boolean }).title).toBe("新对话标题");
    expect((updatedSess.result as { isPinned: boolean }).isPinned).toBe(true);

    const archivedSess = await rpcCall(22, "session.update", {
      sessionId: session.id,
      isArchived: true
    });
    expect((archivedSess.result as { isArchived: boolean }).isArchived).toBe(true);

    const deletedSess = await rpcCall(23, "session.delete", { sessionId: session.id });
    expect((deletedSess.result as { deleted: boolean }).deleted).toBe(true);

    const listAfter = await rpcCall(24, "session.list", {});
    expect((listAfter.result as unknown[]).length).toBe(0);

    // 7. 验证 routine.upsert 对非法 Cron 返回 -32602 且不入库
    const invalidRoutine = await rpcCall(25, "routine.upsert", {
      id: "rtn-invalid-1",
      name: "Invalid Cron Probe",
      prompt: "Should not persist",
      scheduleCron: "not a cron at all",
      webhookEnabled: true,
      enabled: true,
      workspaceId: "default",
      lastStatus: "idle"
    });
    expect(invalidRoutine.error?.code).toBe(-32602);
    expect(invalidRoutine.error?.message).toContain("Invalid params for routine.upsert");

    const validRoutine = await rpcCall(26, "routine.upsert", {
      id: "rtn-valid-1",
      name: "Valid Cron Probe",
      prompt: "Check workspace",
      scheduleCron: "*/5 * * * *",
      webhookEnabled: true,
      enabled: true,
      workspaceId: "default",
      lastStatus: "idle"
    });
    expect(validRoutine.error).toBeUndefined();

    const routineList = await rpcCall(27, "routine.list", {});
    const savedRoutines = routineList.result as Array<{ id: string }>;
    expect(savedRoutines.map((r) => r.id)).toEqual(["rtn-valid-1"]);

    // 8. 验证 preset.save / preset.list / preset.delete RPC 闭环
    const savedPreset = await rpcCall(28, "preset.save", {
      id: "preset-rpc-1",
      name: "RPC Review Preset",
      workspaceRoots: [tmpDir],
      connectorIds: ["ctx7"],
      permissionMode: "plan",
      createdAt: new Date().toISOString()
    });
    expect(savedPreset.error).toBeUndefined();
    const presetListBefore = await rpcCall(29, "preset.list", {});
    expect((presetListBefore.result as Array<{ id: string }>).map((p) => p.id)).toContain(
      "preset-rpc-1"
    );
    const deletedPreset = await rpcCall(30, "preset.delete", { id: "preset-rpc-1" });
    expect((deletedPreset.result as { deleted: boolean }).deleted).toBe(true);
    const presetListAfter = await rpcCall(31, "preset.list", {});
    expect((presetListAfter.result as Array<{ id: string }>).map((p) => p.id)).not.toContain(
      "preset-rpc-1"
    );
  });

  it("enforces X-Harness-Internal-Token on RPC, SSE, and WS when internalToken is configured", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "th-srv-auth-"));
    const driver = createLocalDriver({
      workspaceRoot: tmpDir,
      dbPath: ":memory:",
      enableBrowser: false
    });
    const server = await createHarnessServer({
      driver,
      internalToken: "secret-internal-token-123"
    });
    const baseUrl = await server.listen(0, "127.0.0.1");

    cleanups.push(async () => {
      await server.close();
      await fs.rm(tmpDir, { recursive: true, force: true });
    });

    // /health 放行
    const healthRes = await fetch(`${baseUrl}/health`);
    expect(healthRes.status).toBe(200);

    // 无 token 或错误 token 被 401 拒绝
    const unauthRpc = await fetch(`${baseUrl}/rpc`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "session.list", params: {} })
    });
    expect(unauthRpc.status).toBe(401);

    const wrongTokenRpc = await fetch(`${baseUrl}/rpc`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-harness-internal-token": "wrong"
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "session.list", params: {} })
    });
    expect(wrongTokenRpc.status).toBe(401);

    // 无 token 的 WS 连接被拒绝
    await expect(
      new Promise<void>((resolve, reject) => {
        const ws = new WebSocket(`${baseUrl.replace("http://", "ws://")}/ws`);
        ws.once("open", () => {
          ws.close();
          resolve();
        });
        ws.once("error", reject);
      })
    ).rejects.toThrow();

    // 正确 token 放行 RPC 与 WS
    const authRpc = (await (
      await fetch(`${baseUrl}/rpc`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-harness-internal-token": "secret-internal-token-123"
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "workspace.storageStats", params: {} })
      })
    ).json()) as JsonRpcResponse;
    expect(authRpc.error).toBeUndefined();
    expect((authRpc.result as { collectedAt: string }).collectedAt).toBeTruthy();

    await expect(
      new Promise<void>((resolve, reject) => {
        const ws = new WebSocket(`${baseUrl.replace("http://", "ws://")}/ws`, {
          headers: { "x-harness-internal-token": "secret-internal-token-123" }
        });
        ws.once("open", () => {
          ws.close();
          resolve();
        });
        ws.once("error", reject);
      })
    ).resolves.toBeUndefined();
  });

  it("handles modelCatalog.list, modelCatalog.sync and modelCatalog.match JSON-RPC methods", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "th-srv-cat-"));
    const driver = createLocalDriver({
      workspaceRoot: tmpDir,
      dbPath: ":memory:",
      enableBrowser: false
    });
    const fakeFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes("models.dev")) {
        return new Response(
          JSON.stringify({
            openai: {
              id: "openai",
              name: "OpenAI",
              models: {
                "gpt-5-pro": {
                  id: "gpt-5-pro",
                  name: "GPT-5 Pro",
                  reasoning: true,
                  modalities: { input: ["text", "image"], output: ["text"] },
                  limit: { context: 400_000, output: 128_000 }
                }
              }
            }
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      return new Response(JSON.stringify({ data: [] }), {
        status: 200,
        headers: { "Content-Type": "application/json" }
      });
    };
    const engine = new HarnessEngine({
      driver,
      modelFactoryOptions: { fetchImpl: fakeFetch }
    });
    const server = await createHarnessServer({ driver, engine });
    const baseUrl = await server.listen(0, "127.0.0.1");

    cleanups.push(async () => {
      await server.close();
      await fs.rm(tmpDir, { recursive: true, force: true });
    });

    const rpc = async (method: string, params?: unknown) => {
      const res = (await (
        await fetch(`${baseUrl}/rpc`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: Date.now(), method, params })
        })
      ).json()) as JsonRpcResponse;
      expect(res.error).toBeUndefined();
      return res.result;
    };

    const initialList = (await rpc("modelCatalog.list", { query: "claude" })) as {
      items: Array<{ id: string }>;
      syncStatus: { status: string };
    };
    expect(initialList.items.some((i) => i.id === "anthropic/claude-sonnet-4-5")).toBe(true);
    expect(initialList.syncStatus.status).toBe("idle");

    const synced = (await rpc("modelCatalog.sync", { force: true })) as {
      syncStatus: { status: string };
      total: number;
    };
    expect(synced.syncStatus.status).toBe("ok");
    expect(synced.total).toBeGreaterThan(45);

    const matched = (await rpc("modelCatalog.match", {
      modelKey: "proxy/gpt-5-pro",
      providerType: "openai"
    })) as { matches: Array<{ entry: { id: string; supportsVision: boolean } }> };
    expect(matched.matches[0]?.entry.id).toBe("openai/gpt-5-pro");
    expect(matched.matches[0]?.entry.supportsVision).toBe(true);
  });

  it("handles session.compact JSON-RPC, WS context.compacted events, and settings threshold updates", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "th-srv-compact-"));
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

    const rpc = async (method: string, params?: unknown) => {
      const res = (await (
        await fetch(`${baseUrl}/rpc`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: Date.now(), method, params })
        })
      ).json()) as JsonRpcResponse;
      expect(res.error).toBeUndefined();
      return res.result;
    };

    await rpc("settings.update", {
      activeModelId: "prov-mock::mock-echo-agent",
      providers: [{ id: "prov-mock", name: "Mock", type: "mock", enabled: true }],
      models: [
        {
          id: "prov-mock::mock-echo-agent",
          providerId: "prov-mock",
          provider: "mock",
          model: "mock-echo-agent",
          label: "Mock Echo",
          enabled: true,
          contextWindowTokens: 100_000,
          maxOutputTokens: 8_192,
          temperature: 0.2,
          fallbackModels: []
        }
      ],
      autocompactThresholdRatio: 0.72,
      autocompactBufferRatio: 0.2
    });

    const session = (await rpc("session.create", { title: "Compact RPC E2E" })) as { id: string };
    const ws = new WebSocket(`${baseUrl.replace("http://", "ws://")}/ws`);
    const receivedEvents: HarnessEventEnvelope[] = [];
    await new Promise<void>((resolve, reject) => {
      ws.once("open", () => {
        ws.send(JSON.stringify({ type: "subscribe", sessionId: session.id, afterSeq: 0 }));
      });
      ws.on("message", (buf) => {
        const msg = JSON.parse(buf.toString()) as {
          type?: string;
          envelope?: HarnessEventEnvelope;
        };
        if (msg.type === "subscribed") resolve();
        if (msg.type === "event" && msg.envelope) {
          receivedEvents.push(msg.envelope);
        }
      });
      ws.once("error", reject);
    });

    await rpc("session.send", {
      sessionId: session.id,
      content: "请分析当前仓库架构设计并保留关键路径说明：packages/harness-core/src/engine/harness-engine.ts 与 packages/ui/src/store/useHarnessStore.ts。"
    });

    const deadline = Date.now() + 8000;
    while (
      Date.now() < deadline &&
      !receivedEvents.some((e) => e.event.type === "message.completed")
    ) {
      await new Promise((r) => setTimeout(r, 40));
    }
    expect(receivedEvents.some((e) => e.event.type === "message.completed")).toBe(true);

    const compactResult = (await rpc("session.compact", {
      sessionId: session.id,
      focus: "保留架构约定"
    })) as {
      compacted: boolean;
      beforeTokens: number;
      afterTokens: number;
      summarizedMessages: number;
      preservedMessages: number;
      snapshot: { autocompactThresholdRatio?: number; thresholdTokens?: number };
    };
    expect(compactResult.compacted).toBe(true);
    expect(compactResult.summarizedMessages).toBeGreaterThanOrEqual(2);
    expect(compactResult.preservedMessages).toBe(0);
    expect(compactResult.afterTokens).toBeLessThanOrEqual(compactResult.beforeTokens);
    expect(compactResult.snapshot.autocompactThresholdRatio).toBe(0.72);
    expect(compactResult.snapshot.thresholdTokens).toBe(72_000);

    await new Promise((r) => setTimeout(r, 80));
    const compactedWs = receivedEvents.find((e) => e.event.type === "context.compacted");
    expect(compactedWs).toBeDefined();
    if (compactedWs?.event.type === "context.compacted") {
      expect(compactedWs.event.trigger).toBe("manual");
      expect(compactedWs.event.focus).toBe("保留架构约定");
    }

    // 修改压缩阈值后，实时同步给活跃会话并推送新的 context.snapshot
    await rpc("settings.update", {
      autocompactThresholdRatio: 0.65,
      autocompactBufferRatio: 0.1
    });
    await new Promise((r) => setTimeout(r, 80));
    const latestSnapshot = [...receivedEvents]
      .reverse()
      .find((e) => e.event.type === "context.snapshot");
    expect(latestSnapshot).toBeDefined();
    if (latestSnapshot?.event.type === "context.snapshot") {
      expect(latestSnapshot.event.snapshot.autocompactThresholdRatio).toBe(0.65);
      expect(latestSnapshot.event.snapshot.thresholdTokens).toBe(65_000);
    }

    ws.close();
  });

  it("#99 提供 session.search JSON-RPC 全文检索消息正文与 Artifact 并支持分页和校验", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "th-srv-search-"));
    const driver = createLocalDriver({
      workspaceRoot: tmpDir,
      dbPath: path.join(tmpDir, ".tracking-harness", "harness.db"),
      enableBrowser: false
    });
    const server = await createHarnessServer({ driver });
    const baseUrl = await server.listen(0, "127.0.0.1");

    cleanups.push(async () => {
      await server.close();
      await fs.rm(tmpDir, { recursive: true, force: true });
    });

    let rpcSeq = 1;
    const rpc = async (method: string, params: unknown) => {
      const res = await fetch(`${baseUrl}/rpc`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: rpcSeq++, method, params })
      });
      return (await res.json()) as JsonRpcResponse;
    };

    // 空关键词必须被 Zod 校验拦截并返回 -32602
    const invalidRes = await rpc("session.search", { query: "   " });
    expect(invalidRes.error?.code).toBe(-32602);

    await rpc("settings.update", {
      providers: [{ id: "prov-m", name: "Mock", type: "mock", enabled: true }],
      models: [
        {
          id: "prov-m::mock-echo-agent",
          providerId: "prov-m",
          provider: "mock",
          model: "mock-echo-agent",
          label: "Mock",
          enabled: true
        }
      ],
      activeModelId: "prov-m::mock-echo-agent"
    });

    const s1 = (await rpc("session.create", { title: "Server Search Session A" })).result as {
      id: string;
    };
    const s2 = (await rpc("session.create", { title: "Server Search Session B" })).result as {
      id: string;
    };

    await rpc("session.send", {
      sessionId: s1.id,
      content: "[artifact] 验证服务端全文搜索 RpcArtifactMarker99"
    });
    await rpc("session.send", {
      sessionId: s2.id,
      content: "普通会话同时提及 RpcArtifactMarker99"
    });

    const waitIdle = async (sessionId: string) => {
      const deadline = Date.now() + 6000;
      while (Date.now() < deadline) {
        const detail = (await rpc("session.get", { sessionId })).result as {
          session: { status: string };
        };
        if (detail.session.status === "idle") return;
        await new Promise((r) => setTimeout(r, 30));
      }
      throw new Error(`Timed out waiting for ${sessionId}`);
    };
    await Promise.all([waitIdle(s1.id), waitIdle(s2.id)]);

    const allRes = (await rpc("session.search", {
      query: "RpcArtifactMarker99",
      limit: 1,
      offset: 0
    })).result as {
      total: number;
      hasMore: boolean;
      items: Array<{ sessionId: string; hitKind: string; snippet: string; matchRanges: number[][] }>;
    };
    expect(allRes.total).toBe(2);
    expect(allRes.hasMore).toBe(true);
    expect(allRes.items[0]?.sessionId).toBe(s1.id);
    expect(allRes.items[0]?.hitKind).toBe("artifact");
    expect(allRes.items[0]?.matchRanges.length).toBeGreaterThan(0);

    const artOnly = (await rpc("session.search", {
      query: "RpcArtifactMarker99",
      scope: "artifacts"
    })).result as { total: number; items: Array<{ sessionId: string; artifactId?: string }> };
    expect(artOnly.total).toBe(1);
    expect(artOnly.items[0]?.sessionId).toBe(s1.id);
    expect(artOnly.items[0]?.artifactId).toBeTruthy();

    const zhSearch = (await rpc("session.search", { query: "服务端全文" })).result as {
      total: number;
      items: Array<{ sessionId: string }>;
    };
    expect(zhSearch.total).toBe(1);
    expect(zhSearch.items[0]?.sessionId).toBe(s1.id);
  }, 15_000);

  it("#101 通过 JSON-RPC、WebSocket 与 SQLite Checkpointer 完成编辑重发、重新生成、分叉与检查点回退及重启持久一致性", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "th-srv-rewind-"));
    const dbPath = path.join(tmpDir, ".tracking-harness", "harness.db");
    let driver = createLocalDriver({
      workspaceRoot: tmpDir,
      dbPath,
      enableBrowser: false
    });
    let server = await createHarnessServer({ driver });
    let baseUrl = await server.listen(0, "127.0.0.1");

    const cleanupsLocal: Array<() => Promise<void>> = [
      async () => {
        await server.close();
      }
    ];
    cleanups.push(async () => {
      for (const fn of cleanupsLocal.reverse()) {
        await fn().catch(() => {});
      }
      await fs.rm(tmpDir, { recursive: true, force: true });
    });

    let rpcSeq = 1;
    const rpcOn = async (targetUrl: string, method: string, params: unknown) => {
      const res = await fetch(`${targetUrl}/rpc`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: rpcSeq++, method, params })
      });
      return (await res.json()) as JsonRpcResponse;
    };

    await rpcOn(baseUrl, "settings.update", {
      providers: [{ id: "prov-m", name: "Mock", type: "mock", enabled: true }],
      models: [
        {
          id: "prov-m::mock-echo-agent",
          providerId: "prov-m",
          provider: "mock",
          model: "mock-echo-agent",
          label: "Mock",
          enabled: true
        }
      ],
      activeModelId: "prov-m::mock-echo-agent"
    });

    const created = (await rpcOn(baseUrl, "session.create", {
      title: "Server Rewind SQLite Session"
    })).result as { id: string };

    const ws = new WebSocket(`${baseUrl.replace("http://", "ws://")}/ws`);
    const wsEvents: HarnessEventEnvelope[] = [];
    await new Promise<void>((resolve, reject) => {
      ws.once("open", () => {
        ws.send(JSON.stringify({ type: "subscribe", sessionId: created.id, afterSeq: 0 }));
      });
      ws.on("message", (buf) => {
        const msg = JSON.parse(buf.toString()) as {
          type?: string;
          envelope?: HarnessEventEnvelope;
        };
        if (msg.type === "subscribed") resolve();
        if (msg.type === "event" && msg.envelope) {
          wsEvents.push(msg.envelope);
        }
      });
      ws.once("error", reject);
    });
    cleanupsLocal.push(async () => {
      ws.close();
    });

    const waitIdleOn = async (targetUrl: string, sessionId: string) => {
      const deadline = Date.now() + 8000;
      while (Date.now() < deadline) {
        const det = (await rpcOn(targetUrl, "session.get", { sessionId })).result as {
          session: { status: string };
          checkpoints?: Array<{ checkpointId: string; userMessageId?: string; assistantMessageId?: string }>;
          events: HarnessEventEnvelope[];
        };
        if (det.session.status === "idle") return det;
        await new Promise((r) => setTimeout(r, 30));
      }
      throw new Error(`Timed out waiting for ${sessionId}`);
    };

    // 第 1 回合与第 2 回合（第 2 回合在工作区新建 /srv-rewind-file.txt）
    await rpcOn(baseUrl, "session.send", {
      sessionId: created.id,
      content: "Server turn one anchor"
    });
    const det1 = await waitIdleOn(baseUrl, created.id);
    expect(det1.checkpoints).toHaveLength(1);
    const cp1 = det1.checkpoints![0]!;

    await rpcOn(baseUrl, "session.send", {
      sessionId: created.id,
      content: "[write:/srv-rewind-file.txt] Server turn two file write"
    });
    const det2 = await waitIdleOn(baseUrl, created.id);
    expect(det2.checkpoints).toHaveLength(2);
    expect(await driver.fs.exists("/srv-rewind-file.txt")).toBe(true);
    expect(wsEvents.filter((e) => e.event.type === "checkpoint.recorded").length).toBeGreaterThanOrEqual(2);

    // 1. session.fork 分叉第 1 回合检查点
    const forkRes = (await rpcOn(baseUrl, "session.fork", {
      sessionId: created.id,
      checkpointId: cp1.checkpointId,
      title: "Server Forked Child"
    })).result as { session: { id: string }; detail: { checkpoints?: unknown[] } };
    expect(forkRes.session.id).toBeTruthy();
    expect(forkRes.detail.checkpoints).toHaveLength(1);

    // 2. session.rewind 回退到 cp1 并还原工作区文件
    const rewindRes = (await rpcOn(baseUrl, "session.rewind", {
      sessionId: created.id,
      checkpointId: cp1.checkpointId,
      restoreFiles: true
    })).result as { rewound: boolean; restoredFiles: string[]; detail: { checkpoints?: unknown[]; events: HarnessEventEnvelope[] } };
    expect(rewindRes.rewound).toBe(true);
    expect(rewindRes.restoredFiles).toContain("/srv-rewind-file.txt");
    expect(await driver.fs.exists("/srv-rewind-file.txt")).toBe(false);
    expect(rewindRes.detail.checkpoints).toHaveLength(1);

    // WS 必须收到单调递增 seq 的 session.rewound 事件
    const deadlineWs = Date.now() + 3000;
    while (
      Date.now() < deadlineWs &&
      !wsEvents.some((e) => e.event.type === "session.rewound")
    ) {
      await new Promise((r) => setTimeout(r, 20));
    }
    const rewoundWs = wsEvents.find((e) => e.event.type === "session.rewound");
    expect(rewoundWs).toBeTruthy();
    const maxPriorSeq = Math.max(
      0,
      ...wsEvents.filter((e) => e !== rewoundWs).map((e) => e.seq)
    );
    expect(rewoundWs!.seq).toBeGreaterThan(maxPriorSeq);

    // 3. session.editAndResend + session.regenerate
    await rpcOn(baseUrl, "session.editAndResend", {
      sessionId: created.id,
      messageId: cp1.userMessageId!,
      content: "Server turn one edited prompt",
      restoreFiles: false
    });
    const detEdited = await waitIdleOn(baseUrl, created.id);
    const prevCpAfterEdit = detEdited.checkpoints![0]!.checkpointId;

    await rpcOn(baseUrl, "session.regenerate", {
      sessionId: created.id,
      messageId: detEdited.checkpoints![0]!.assistantMessageId!,
      userMessageId: cp1.userMessageId!
    });
    const detRegen = await waitIdleOn(baseUrl, created.id);
    expect(detRegen.checkpoints).toHaveLength(1);
    expect(detRegen.checkpoints![0]!.checkpointId).not.toBe(prevCpAfterEdit);

    // 4. 重启服务端与 SQLite 驱动，验证会话事件、检查点及分叉会话完全持久化一致
    ws.close();
    await server.close();
    driver = createLocalDriver({
      workspaceRoot: tmpDir,
      dbPath,
      enableBrowser: false
    });
    server = await createHarnessServer({ driver });
    baseUrl = await server.listen(0, "127.0.0.1");

    const reloadedMain = (await rpcOn(baseUrl, "session.get", {
      sessionId: created.id
    })).result as {
      events: HarnessEventEnvelope[];
      checkpoints?: Array<{ checkpointId: string }>;
    };
    expect(reloadedMain.checkpoints).toHaveLength(1);
    expect(reloadedMain.checkpoints![0]!.checkpointId).toBe(detRegen.checkpoints![0]!.checkpointId);
    expect(
      reloadedMain.events.some(
        (e) => e.event.type === "message.user" && e.event.content === "Server turn one edited prompt"
      )
    ).toBe(true);
    expect(
      reloadedMain.events.some(
        (e) => e.event.type === "message.user" && e.event.content.includes("Server turn two")
      )
    ).toBe(false);

    const reloadedFork = (await rpcOn(baseUrl, "session.get", {
      sessionId: forkRes.session.id
    })).result as {
      events: HarnessEventEnvelope[];
      checkpoints?: Array<{ checkpointId: string }>;
    };
    expect(reloadedFork.checkpoints).toHaveLength(1);
    expect(
      reloadedFork.events.some(
        (e) => e.event.type === "message.user" && e.event.content === "Server turn one anchor"
      )
    ).toBe(true);
  }, 20_000);

  it("handles session.export, session.runAutoArchive, and ephemeral session RPC lifecycle & shutdown cleanup", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "th-srv-107-"));
    const dbPath = path.join(tmpDir, "harness-107.db");
    let driver: ReturnType<typeof createLocalDriver> | null = createLocalDriver({
      workspaceRoot: tmpDir,
      dbPath,
      enableBrowser: false
    });
    const server = await createHarnessServer({ driver });
    const baseUrl = await server.listen(0, "127.0.0.1");

    let closed = false;
    cleanups.push(async () => {
      if (!closed) {
        await server.close();
      }
      await fs.rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    });

    const rpc = async (method: string, params: Record<string, unknown> = {}) => {
      const res = await fetch(`${baseUrl}/rpc`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: Math.random(), method, params })
      });
      return (await res.json()) as JsonRpcResponse;
    };

    const settingsRes = await rpc("settings.update", {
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
    });
    expect(settingsRes.error).toBeUndefined();

    const createdReg = await rpc("session.create", { title: "中文会话导出" });
    const reg = createdReg.result as { id: string };
    const sendRegRes = await rpc("session.send", { sessionId: reg.id, content: "请保留这段UTF8文本" });
    expect(sendRegRes.error).toBeUndefined();

    for (let i = 0; i < 60; i += 1) {
      const detail = (await rpc("session.get", { sessionId: reg.id })).result as {
        session: { status: string };
        events?: unknown[];
      };
      if (detail.session.status === "idle" && (detail.events?.length ?? 0) >= 2) break;
      await new Promise((r) => setTimeout(r, 50));
    }

    const mdExport = (await rpc("session.export", { sessionId: reg.id, format: "markdown" }))
      .result as { mimeType: string; fileName: string; content: string };
    expect(mdExport.mimeType).toBe("text/markdown;charset=utf-8");
    expect(mdExport.fileName).toMatch(/\.md$/);
    expect(mdExport.content).toContain("请保留这段UTF8文本");

    const jsonExport = (await rpc("session.export", { sessionId: reg.id, format: "json" }))
      .result as { mimeType: string; content: string };
    expect(jsonExport.mimeType).toBe("application/json;charset=utf-8");
    const parsedJson = JSON.parse(jsonExport.content) as {
      schemaVersion: number;
      messages: Array<{ content: string }>;
    };
    expect(parsedJson.schemaVersion).toBe(1);
    expect(parsedJson.messages.some((m) => m.content.includes("请保留这段UTF8文本"))).toBe(true);

    const ephRes = await rpc("session.create", { title: "服务端临时会话", isEphemeral: true });
    const eph = ephRes.result as { id: string; isEphemeral?: boolean };
    expect(eph.isEphemeral).toBe(true);
    await rpc("session.send", { sessionId: eph.id, content: "ServerEphemeralLeakProbe77" });

    for (let i = 0; i < 40; i += 1) {
      const detail = (await rpc("session.get", { sessionId: eph.id })).result as {
        session: { status: string };
      };
      if (detail.session.status === "idle") break;
      await new Promise((r) => setTimeout(r, 50));
    }

    const visibleSessions = (await rpc("session.list")).result as Array<{ id: string }>;
    expect(visibleSessions.some((s) => s.id === eph.id)).toBe(false);

    const searchSecret = (await rpc("session.search", { query: "ServerEphemeralLeakProbe77" }))
      .result as { items: unknown[] };
    expect(searchSecret.items).toHaveLength(0);

    const pinBlocked = await rpc("session.update", { sessionId: eph.id, isPinned: true });
    expect(pinBlocked.error).toBeDefined();

    const deletedEph = (await rpc("session.delete", { sessionId: eph.id })).result as {
      deleted: boolean;
      wasEphemeral?: boolean;
    };
    expect(deletedEph).toEqual({ deleted: true, wasEphemeral: true });

    const runArchive = (await rpc("session.runAutoArchive", {})).result as { archivedCount: number };
    expect(runArchive.archivedCount).toBe(0);

    const leftoverEph = (await rpc("session.create", { title: "关机清理临时", isEphemeral: true }))
      .result as { id: string };
    await server.close();
    closed = true;
    driver = null;

    const reopenDriver = createLocalDriver({
      workspaceRoot: tmpDir,
      dbPath,
      enableBrowser: false
    });
    try {
      expect(await reopenDriver.persistence.sessions.get(leftoverEph.id)).toBeNull();
      expect(await reopenDriver.persistence.sessions.get(reg.id)).not.toBeNull();
    } finally {
      await reopenDriver.close();
    }
  }, 20_000);

  it("returns Access-Control-Allow-Private-Network header on PNA preflight requests", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "th-srv-pna-"));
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

    const preflightRes = await fetch(`${baseUrl}/rpc`, {
      method: "OPTIONS",
      headers: {
        Origin: "https://tauri.localhost",
        "Access-Control-Request-Method": "POST",
        "Access-Control-Request-Private-Network": "true"
      }
    });
    expect(preflightRes.ok).toBe(true);
    expect(preflightRes.headers.get("access-control-allow-private-network")).toBe("true");
  });

  it("blocks untrusted third-party origins from CORS and PNA while allowing localhost", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "th-srv-cors-"));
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

    const evilPreflight = await fetch(`${baseUrl}/rpc`, {
      method: "OPTIONS",
      headers: {
        Origin: "https://evil.example.com",
        "Access-Control-Request-Method": "POST",
        "Access-Control-Request-Private-Network": "true"
      }
    });
    expect(evilPreflight.headers.get("access-control-allow-origin")).toBeNull();
    expect(evilPreflight.headers.get("access-control-allow-private-network")).toBeNull();

    const localRes = await fetch(`${baseUrl}/health`, {
      headers: { Origin: "http://127.0.0.1:17723" }
    });
    expect(localRes.ok).toBe(true);
    expect(localRes.headers.get("access-control-allow-origin")).toBe("http://127.0.0.1:17723");
  });
});
