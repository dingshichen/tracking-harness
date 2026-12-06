import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import WebSocket from "ws";
import { createLocalDriver } from "@tracking-harness/driver-local";
import { DeterministicMockChatModel, HarnessEngine } from "@tracking-harness/harness-core";
import type {
  HarnessEventEnvelope,
  IBrowserDriver,
  JsonRpcResponse,
  PtyHandle
} from "@tracking-harness/protocol";
import { createHarnessServer } from "../index.js";

const execFileAsync = promisify(execFile);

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

  it("handles skills.read/toggle and memories.read/write/toggle RPCs with path safety and live context sync (#98)", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "th-srv-98-"));
    const homeDir = await fs.mkdtemp(path.join(os.tmpdir(), "th-srv-home-98-"));
    await fs.mkdir(path.join(tmpDir, ".agents", "skills", "srv-proj-skill"), { recursive: true });
    await fs.writeFile(
      path.join(tmpDir, ".agents", "skills", "srv-proj-skill", "SKILL.md"),
      "---\nname: srv-proj-skill\ndescription: Server project skill\n---\n# Server Skill Body\n",
      "utf8"
    );
    await fs.mkdir(path.join(homeDir, ".agents", "skills", "srv-global-skill"), { recursive: true });
    await fs.writeFile(
      path.join(homeDir, ".agents", "skills", "srv-global-skill", "SKILL.md"),
      "---\nname: srv-global-skill\ndescription: Server global skill\n---\n# Global Skill Body\n",
      "utf8"
    );
    await fs.writeFile(
      path.join(tmpDir, "AGENTS.md"),
      "# Repo Rules\nInitial project instructions.\n",
      "utf8"
    );

    const driver = createLocalDriver({
      workspaceRoot: tmpDir,
      homeDir,
      dbPath: ":memory:",
      enableBrowser: false
    });
    const server = await createHarnessServer({ driver });
    const baseUrl = await server.listen(0, "127.0.0.1");

    cleanups.push(async () => {
      await server.close();
      await fs.rm(tmpDir, { recursive: true, force: true });
      await fs.rm(homeDir, { recursive: true, force: true });
    });

    let rpcSeq = 1;
    const rpc = async (method: string, params: unknown = {}) => {
      const res = await fetch(`${baseUrl}/rpc`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: rpcSeq++, method, params })
      });
      return (await res.json()) as JsonRpcResponse;
    };

    const sessRes = await rpc("session.create", { title: "Skills/Memory RPC" });
    const sessionId = (sessRes.result as { id: string }).id;

    const skillsListRes = await rpc("skills.list");
    const skills = skillsListRes.result as Array<{ id: string; scope: string; enabled: boolean }>;
    expect(skills.find((s) => s.id === "srv-proj-skill")).toMatchObject({
      scope: "project",
      enabled: true
    });
    expect(skills.find((s) => s.id === "srv-global-skill")).toMatchObject({
      scope: "global",
      enabled: true
    });

    const readSkillRes = await rpc("skills.read", { id: "srv-proj-skill" });
    expect((readSkillRes.result as { content: string }).content).toContain("# Server Skill Body");

    const beforeDetail = (await rpc("session.get", { sessionId })).result as {
      context?: { categories: Array<{ key: string; tokens: number }> };
    };
    const beforeSkillsTok =
      beforeDetail.context?.categories.find((c) => c.key === "skills")?.tokens ?? 0;
    const beforeMemTok =
      beforeDetail.context?.categories.find((c) => c.key === "memory_files")?.tokens ?? 0;
    expect(beforeSkillsTok).toBeGreaterThan(0);
    expect(beforeMemTok).toBeGreaterThan(0);

    await rpc("skills.toggle", { id: "srv-proj-skill", enabled: false });
    const afterToggleDetail = (await rpc("session.get", { sessionId })).result as {
      context?: { categories: Array<{ key: string; tokens: number }> };
    };
    const afterSkillsTok =
      afterToggleDetail.context?.categories.find((c) => c.key === "skills")?.tokens ?? 0;
    expect(afterSkillsTok).toBeLessThan(beforeSkillsTok);

    const readMemRes = await rpc("memories.read", { path: "/memories/AGENTS.md" });
    expect((readMemRes.result as { content: string }).content).toContain("Initial project instructions.");

    const updatedMemory =
      "# Repo Rules\n" + "Expanded memory directive for token delta verification. ".repeat(6);
    const writeMemRes = await rpc("memories.write", {
      path: "/memories/AGENTS.md",
      content: updatedMemory
    });
    expect((writeMemRes.result as { tokensEstimate: number }).tokensEstimate).toBe(
      Math.ceil(updatedMemory.length / 4)
    );
    expect(await fs.readFile(path.join(tmpDir, "AGENTS.md"), "utf8")).toBe(updatedMemory);

    const afterWriteDetail = (await rpc("session.get", { sessionId })).result as {
      context?: { categories: Array<{ key: string; tokens: number }> };
    };
    const afterWriteMemTok =
      afterWriteDetail.context?.categories.find((c) => c.key === "memory_files")?.tokens ?? 0;
    expect(afterWriteMemTok).toBeGreaterThan(beforeMemTok);

    await rpc("memories.toggle", { path: "/memories/AGENTS.md", enabled: false });
    const afterMemOffDetail = (await rpc("session.get", { sessionId })).result as {
      context?: { categories: Array<{ key: string; tokens: number }> };
    };
    expect(
      afterMemOffDetail.context?.categories.find((c) => c.key === "memory_files")?.tokens
    ).toBe(0);

    const badRead = await rpc("memories.read", { path: "/memories/../secret.txt" });
    expect(badRead.error?.message).toMatch(/access denied|not found/i);
    const badWrite = await rpc("memories.write", {
      path: "/memories/../../pwn.txt",
      content: "nope"
    });
    expect(badWrite.error?.message).toMatch(/denied/i);
  });

  it("handles skills.write and skills.import RPCs with path safety and live context sync (#181)", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "th-srv-181-"));
    const homeDir = await fs.mkdtemp(path.join(os.tmpdir(), "th-srv-home-181-"));
    const driver = createLocalDriver({
      workspaceRoot: tmpDir,
      homeDir,
      dbPath: ":memory:",
      enableBrowser: false
    });
    const server = await createHarnessServer({ driver });
    const baseUrl = await server.listen(0, "127.0.0.1");

    cleanups.push(async () => {
      await server.close();
      await fs.rm(tmpDir, { recursive: true, force: true });
      await fs.rm(homeDir, { recursive: true, force: true });
    });

    const rpc = async (method: string, params: unknown) => {
      const res = await fetch(`${baseUrl}/rpc`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: `${method}-${Date.now()}`, method, params })
      });
      return res.json() as Promise<{ result?: unknown; error?: { message: string } }>;
    };

    const createdSess = (await rpc("session.create", { title: "Skill write RPC" })).result as {
      id: string;
    };

    const skillCreateRes = await rpc("skills.write", {
      id: "srv-created-skill",
      scope: "project",
      mode: "create",
      content: "---\nname: srv-created-skill\ndescription: Created via RPC\n---\n\n# Initial Body"
    });
    expect((skillCreateRes.result as { id: string; scope: string })).toMatchObject({
      id: "srv-created-skill",
      scope: "project"
    });

    const skillEditRes = await rpc("skills.write", {
      id: "srv-created-skill",
      scope: "project",
      mode: "edit",
      content: "---\nname: srv-created-skill\ndescription: Edited via RPC\n---\n\n# Edited Body Next Turn"
    });
    expect((skillEditRes.result as { description: string }).description).toBe("Edited via RPC");
    const readCreatedAfterEdit = await rpc("skills.read", { id: "srv-created-skill" });
    expect((readCreatedAfterEdit.result as { content: string }).content).toContain("# Edited Body Next Turn");

    const skillImportRes = await rpc("skills.import", {
      id: "srv-imported-skill",
      scope: "global",
      files: [
        { relativePath: "SKILL.md", content: "---\ndescription: Imported via RPC\n---\n\n# Imported" },
        { relativePath: "docs/note.md", content: "Extra note" }
      ]
    });
    expect((skillImportRes.result as { id: string; scope: string })).toMatchObject({
      id: "srv-imported-skill",
      scope: "global"
    });

    const detailRes = (await rpc("session.get", { sessionId: createdSess.id })).result as {
      context?: { skillsList?: Array<{ id: string }> };
    };
    const skillIdsInCtx = (detailRes.context?.skillsList ?? []).map((s) => s.id);
    expect(skillIdsInCtx).toContain("srv-created-skill");
    expect(skillIdsInCtx).toContain("srv-imported-skill");

    const badSkillImport = await rpc("skills.import", {
      id: "srv-bad-import",
      scope: "project",
      files: [{ relativePath: "README.md", content: "missing skill md" }]
    });
    expect(badSkillImport.error?.message).toContain("缺少顶层 SKILL.md");

    const badSkillWrite = await rpc("skills.write", {
      id: "../escape-skill",
      scope: "project",
      content: "# Escape",
      mode: "create"
    });
    expect(badSkillWrite.error?.message).toMatch(/非法字符或路径穿越/);
  }, 15_000);

  it("supports multi-terminal PTY creation, reuse with buffer replay, close, session cleanup, and legacy path (#100)", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "th-srv-pty-"));
    const driver = createLocalDriver({
      workspaceRoot: tmpDir,
      dbPath: ":memory:",
      enableBrowser: false
    });

    interface FakePtyRecord {
      id: string;
      writes: string[];
      resizes: Array<{ cols: number; rows: number }>;
      killed: boolean;
      emitData: (chunk: string) => void;
      emitExit: (code?: number) => void;
    }
    const spawned: FakePtyRecord[] = [];
    let ptySeq = 0;
    driver.shell.spawnPty = async () => {
      const id = `fake_pty_${++ptySeq}`;
      const dataListeners = new Set<(d: string) => void>();
      const exitListeners = new Set<(code: number) => void>();
      const rec: FakePtyRecord = {
        id,
        writes: [],
        resizes: [],
        killed: false,
        emitData: (chunk) => dataListeners.forEach((cb) => cb(chunk)),
        emitExit: (code = 0) => exitListeners.forEach((cb) => cb(code))
      };
      spawned.push(rec);
      const handle: PtyHandle = {
        id,
        write: (d) => {
          rec.writes.push(d);
          rec.emitData(`[${id}] ${d}`);
        },
        resize: (cols, rows) => {
          rec.resizes.push({ cols, rows });
        },
        kill: () => {
          if (!rec.killed) {
            rec.killed = true;
            rec.emitExit(0);
          }
        },
        onData: (cb) => {
          dataListeners.add(cb);
          return () => dataListeners.delete(cb);
        },
        onExit: (cb) => {
          exitListeners.add(cb);
          return () => exitListeners.delete(cb);
        }
      };
      return handle;
    };

    const server = await createHarnessServer({ driver });
    const baseUrl = await server.listen(0, "127.0.0.1");
    const wsBase = baseUrl.replace("http://", "ws://");

    cleanups.push(async () => {
      await server.close();
      await fs.rm(tmpDir, { recursive: true, force: true });
    });

    let rpcSeq = 1;
    const rpc = async (method: string, params: unknown = {}) => {
      const res = await fetch(`${baseUrl}/rpc`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: rpcSeq++, method, params })
      });
      return (await res.json()) as JsonRpcResponse;
    };

    const sessA = (await rpc("session.create", { title: "Term Session A" })).result as { id: string };
    const sessB = (await rpc("session.create", { title: "Term Session B" })).result as { id: string };

    // 1. 同会话并发连接两个独立 terminalId
    const ws1 = new WebSocket(`${wsBase}/ws/terminal/${sessA.id}/term_one`);
    const ws2 = new WebSocket(`${wsBase}/ws/terminal/${sessA.id}/term_two`);
    const logs1: string[] = [];
    const logs2: string[] = [];
    ws1.on("message", (d) => logs1.push(d.toString()));
    ws2.on("message", (d) => logs2.push(d.toString()));

    await Promise.all([
      new Promise<void>((resolve, reject) => {
        ws1.once("open", () => resolve());
        ws1.once("error", reject);
      }),
      new Promise<void>((resolve, reject) => {
        ws2.once("open", () => resolve());
        ws2.once("error", reject);
      })
    ]);

    expect(spawned).toHaveLength(2);
    ws1.send(JSON.stringify({ type: "resize", cols: 110, rows: 32 }));
    ws1.send(JSON.stringify({ type: "input", data: "echo one\n" }));
    ws2.send(JSON.stringify({ type: "input", data: "echo two\n" }));

    await new Promise((r) => setTimeout(r, 80));
    expect(logs1.join("")).toContain("[fake_pty_1] echo one");
    expect(logs1.join("")).not.toContain("echo two");
    expect(logs2.join("")).toContain("[fake_pty_2] echo two");
    expect(logs2.join("")).not.toContain("echo one");
    expect(spawned[0]!.resizes).toContainEqual({ cols: 110, rows: 32 });

    // 2. 断开 WS 不杀死命名 PTY，重连后复用同一个 PTY 并回放输出缓冲
    ws1.close();
    await new Promise((r) => setTimeout(r, 60));
    expect(spawned[0]!.killed).toBe(false);

    const ws1Reconnected = new WebSocket(`${wsBase}/ws/terminal/${sessA.id}/term_one`);
    const replayLogs: string[] = [];
    ws1Reconnected.on("message", (d) => replayLogs.push(d.toString()));
    await new Promise<void>((resolve, reject) => {
      ws1Reconnected.once("open", () => resolve());
      ws1Reconnected.once("error", reject);
    });
    await new Promise((r) => setTimeout(r, 60));
    expect(spawned).toHaveLength(2);
    expect(replayLogs.join("")).toContain("[fake_pty_1] echo one");

    // 发送 clear 帧清除重连回放缓冲
    ws1Reconnected.send(JSON.stringify({ type: "clear" }));
    await new Promise((r) => setTimeout(r, 40));

    // 3. terminal.list / terminal.rename / terminal.close 闭环
    const listRes = (await rpc("terminal.list", { sessionId: sessA.id })).result as Array<{
      terminalId: string;
      title: string;
      alive: boolean;
    }>;
    expect(listRes.map((t) => t.terminalId)).toEqual(["term_one", "term_two"]);

    const renamed = (
      await rpc("terminal.rename", {
        sessionId: sessA.id,
        terminalId: "term_one",
        title: "Dev Server"
      })
    ).result as { title: string };
    expect(renamed.title).toBe("Dev Server");

    const ws1ClosedPromise = new Promise<void>((resolve) => {
      if (ws1Reconnected.readyState === WebSocket.CLOSED) resolve();
      else ws1Reconnected.once("close", () => resolve());
    });
    const closedRes = (
      await rpc("terminal.close", { sessionId: sessA.id, terminalId: "term_one" })
    ).result as { closed: boolean };
    expect(closedRes.closed).toBe(true);
    await ws1ClosedPromise;
    expect(spawned[0]!.killed).toBe(true);
    expect(spawned[1]!.killed).toBe(false);

    const listAfterClose = (await rpc("terminal.list", { sessionId: sessA.id })).result as Array<{
      terminalId: string;
    }>;
    expect(listAfterClose.map((t) => t.terminalId)).toEqual(["term_two"]);

    // 4. 删除会话时自动关闭其全部关联 PTY
    await rpc("session.delete", { sessionId: sessA.id });
    expect(spawned[1]!.killed).toBe(true);
    ws2.close();

    // 5. 向后兼容无 terminalId 的旧路径 /ws/terminal/:sessionId（关闭 WS 即销毁）
    const legacyWs = new WebSocket(`${wsBase}/ws/terminal/${sessB.id}`);
    const legacyLogs: string[] = [];
    legacyWs.on("message", (d) => legacyLogs.push(d.toString()));
    await new Promise<void>((resolve, reject) => {
      legacyWs.once("open", () => resolve());
      legacyWs.once("error", reject);
    });
    expect(spawned).toHaveLength(3);
    legacyWs.send("legacy-cmd\n");
    await new Promise((r) => setTimeout(r, 60));
    expect(legacyLogs.join("")).toContain("[fake_pty_3] legacy-cmd");

    legacyWs.close();
    await new Promise((r) => setTimeout(r, 60));
    expect(spawned[2]!.killed).toBe(true);

    // 6. 非法 terminalId（含 ..）被拒绝
    const badWs = new WebSocket(`${wsBase}/ws/terminal/${sessB.id}?terminalId=..`);
    const badCloseCode = await new Promise<number>((resolve) => {
      badWs.once("close", (code) => resolve(code));
    });
    expect(badCloseCode).toBe(4400);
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

  it("handles mcp.test RPC, masks secrets in settings.get/mcp.list, and syncs plugin toggles", async () => {
    const seenHeaders: string[] = [];
    const mcpHttpStub = http.createServer((req, res) => {
      const auth = typeof req.headers.authorization === "string" ? req.headers.authorization : "";
      seenHeaders.push(auth);
      if (auth !== "Bearer srv-secret-abc123") {
        res.writeHead(401);
        res.end();
        return;
      }
      if (req.method === "GET") {
        res.writeHead(405);
        res.end();
        return;
      }
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const body = chunks.length > 0 ? (JSON.parse(Buffer.concat(chunks).toString("utf8")) as { id?: number; method?: string }) : {};
        if (body.method === "notifications/initialized" || body.id === undefined) {
          res.writeHead(202);
          res.end();
          return;
        }
        if (body.method === "initialize") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              jsonrpc: "2.0",
              id: body.id,
              result: {
                protocolVersion: "2024-11-05",
                capabilities: { tools: {} },
                serverInfo: { name: "srv-mcp-stub", version: "1.0.0" }
              }
            })
          );
          return;
        }
        if (body.method === "tools/list") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              jsonrpc: "2.0",
              id: body.id,
              result: {
                tools: [
                  {
                    name: "query_catalog",
                    description: "Stub query",
                    inputSchema: { type: "object", properties: {} }
                  }
                ]
              }
            })
          );
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: {} }));
      });
    });

    await new Promise<void>((resolve) => mcpHttpStub.listen(0, "127.0.0.1", () => resolve()));
    const stubPort = (mcpHttpStub.address() as { port: number }).port;
    cleanups.push(() => new Promise<void>((resolve) => mcpHttpStub.close(() => resolve())));

    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "th-srv-mcp-"));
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

    const rpc = async (method: string, params: unknown) => {
      const res = await fetch(`${baseUrl}/rpc`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: `mcp_${Date.now()}`, method, params })
      });
      return (await res.json()) as JsonRpcResponse;
    };

    const saved = (
      await rpc("settings.update", {
        mcpServers: [
          {
            id: "srv-stub",
            name: "Stub HTTP",
            transport: "streamable_http",
            url: `http://127.0.0.1:${stubPort}/mcp`,
            headers: {
              Authorization: "Bearer srv-secret-abc123",
              "X-Tenant": "public-val"
            },
            enabled: false,
            toolCount: 0
          }
        ]
      })
    ).result as { mcpServers: Array<{ id: string; headers?: Record<string, string>; toolCount: number }> };

    expect(saved.mcpServers[0]?.headers?.Authorization).not.toContain("srv-secret-abc123");
    expect(saved.mcpServers[0]?.headers?.["X-Tenant"]).toBe("public-val");

    const listedBefore = (await rpc("mcp.list", {})).result as Array<{
      id: string;
      headers?: Record<string, string>;
      toolCount: number;
      enabled: boolean;
    }>;
    expect(listedBefore[0]?.headers?.Authorization).not.toContain("srv-secret-abc123");

    const testRes = (await rpc("mcp.test", { id: "srv-stub" })).result as {
      ok: boolean;
      toolCount: number;
      tools: Array<{ name: string }>;
    };
    expect(testRes.ok).toBe(true);
    expect(testRes.toolCount).toBe(1);
    expect(testRes.tools[0]?.name).toBe("query_catalog");
    expect(seenHeaders).toContain("Bearer srv-secret-abc123");

    // 通过插件开启与关闭连接器，应反映在 mcp.list 结果中 (@author ding.shichen)
    await rpc("settings.update", {
      plugins: [
        {
          id: "plg-stub",
          name: "Stub Pack",
          description: "Test Pack",
          enabled: true,
          skills: [],
          mcpServerIds: ["srv-stub"]
        }
      ]
    });
    const afterPluginEnable = (await rpc("mcp.list", {})).result as Array<{ id: string; enabled: boolean; toolCount: number }>;
    expect(afterPluginEnable[0]?.enabled).toBe(true);
    expect(afterPluginEnable[0]?.toolCount).toBe(1);

    await rpc("settings.update", {
      plugins: [
        {
          id: "plg-stub",
          name: "Stub Pack",
          description: "Test Pack",
          enabled: false,
          skills: [],
          mcpServerIds: ["srv-stub"]
        }
      ]
    });
    const afterPluginDisable = (await rpc("mcp.list", {})).result as Array<{ id: string; enabled: boolean }>;
    expect(afterPluginDisable[0]?.enabled).toBe(false);
  }, 15_000);

  it("handles workspace.writeFile RPC with traversal guard and local apiKeyEnv without plaintext persistence (#104)", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "th-srv-issue104-"));
    const dbPath = path.join(tmpDir, "harness.db");
    const driver = createLocalDriver({
      workspaceRoot: tmpDir,
      dbPath,
      enableBrowser: false
    });

    const seenAuth: string[] = [];
    const stubServer = await new Promise<{ port: number; close: () => Promise<void> }>((resolve) => {
      const srv = http.createServer((req, res) => {
        seenAuth.push(String(req.headers.authorization ?? ""));
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ data: [{ id: "stub-env-model" }] }));
      });
      srv.listen(0, "127.0.0.1", () => {
        const addr = srv.address();
        const port = typeof addr === "object" && addr ? addr.port : 0;
        resolve({
          port,
          close: () => new Promise<void>((resClose) => srv.close(() => resClose()))
        });
      });
    });

    const server = await createHarnessServer({
      driver,
      envLookup: (key) => (key === "TH_SRV_LOCAL_KEY" ? "sk-srv-secret-104" : undefined)
    });
    const baseUrl = await server.listen(0, "127.0.0.1");

    cleanups.push(async () => {
      await server.close();
      await stubServer.close();
      await fs.rm(tmpDir, { recursive: true, force: true });
    });

    const rpc = async (method: string, params: unknown) => {
      const res = await fetch(`${baseUrl}/rpc`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: Date.now(), method, params })
      });
      return (await res.json()) as JsonRpcResponse;
    };

    // 1. workspace.writeFile 写入并读取，且拦截路径穿越
    const writeRes = await rpc("workspace.writeFile", {
      path: "artifacts/demo.py",
      content: "print('saved from artifact')\n"
    });
    expect(writeRes.error).toBeUndefined();
    expect(writeRes.result).toEqual({ path: "/artifacts/demo.py" });

    const readRes = await rpc("workspace.readFile", { path: "artifacts/demo.py" });
    expect(readRes.error).toBeUndefined();
    expect((readRes.result as { content: string }).content).toContain("print('saved from artifact')");

    const traversalRes = await rpc("workspace.writeFile", {
      path: "../outside-escape.txt",
      content: "blocked"
    });
    expect(traversalRes.error?.code).toBe(-32000);
    expect(traversalRes.error?.message).toContain("Path traversal denied");

    // 2. apiKeyEnv 落盘至 SQLite 不含明文密钥且可正常发现模型
    const updatedRes = await rpc("settings.update", {
      providers: [
        {
          id: "prov-srv-env",
          name: "Local Env Stub",
          type: "openai",
          baseUrl: `http://127.0.0.1:${stubServer.port}/v1`,
          apiKeyEnv: "TH_SRV_LOCAL_KEY",
          enabled: true,
          scope: "local",
          managed: false
        }
      ]
    });
    expect(updatedRes.error).toBeUndefined();

    const persistedSettings = await driver.persistence.settings.get();
    expect(persistedSettings?.providers[0]?.apiKey).toBeUndefined();
    expect(persistedSettings?.providers[0]?.apiKeyEnv).toBe("TH_SRV_LOCAL_KEY");
    expect(JSON.stringify(persistedSettings)).not.toContain("sk-srv-secret-104");

    const fetchRes = await rpc("provider.fetchModels", { providerId: "prov-srv-env" });
    expect(fetchRes.error).toBeUndefined();
    expect((fetchRes.result as { models: Array<{ model: string }> }).models.map((m) => m.model)).toEqual([
      "stub-env-model"
    ]);
    expect(seenAuth[0]).toBe("Bearer sk-srv-secret-104");

    // 3. 无 sessionId 时仍支持 workspace.mount 与 workspace.contextPreview
    const mountDir = path.join(tmpDir, "mounted-draft");
    await fs.mkdir(mountDir, { recursive: true });
    const mountRes = await rpc("workspace.mount", { rootPath: mountDir });
    expect(mountRes.error).toBeUndefined();
    expect((mountRes.result as { activeRoot: string }).activeRoot).toBe(mountDir);

    const previewRes = await rpc("workspace.contextPreview", { workspaceRoot: mountDir });
    expect(previewRes.error).toBeUndefined();
    expect((previewRes.result as { categories: unknown[] }).categories).toHaveLength(8);
  }, 15_000);

  it("isolates Code Git Worktree FS, upload, PTY cwd, status check, and safe cleanup over HTTP RPC (#105)", async () => {
    const baseDir = await fs.mkdtemp(path.join(os.tmpdir(), "th-srv-wt-"));
    const repoDir = path.join(baseDir, "repo");
    const dataDir = path.join(baseDir, "data");
    await fs.mkdir(repoDir, { recursive: true });
    await fs.mkdir(dataDir, { recursive: true });

    const runGit = async (cwd: string, args: string[]) => {
      const { stdout } = await execFileAsync("git", args, { cwd, windowsHide: true });
      return stdout.trim();
    };

    await runGit(repoDir, ["init"]);
    await runGit(repoDir, ["config", "user.name", "Test Server"]);
    await runGit(repoDir, ["config", "user.email", "srv@example.com"]);
    await fs.writeFile(path.join(repoDir, "README.md"), "# Server Worktree Repo\n", "utf8");
    await runGit(repoDir, ["add", "README.md"]);
    await runGit(repoDir, ["commit", "-m", "init"]);
    await runGit(repoDir, ["branch", "-M", "main"]);

    const driver = createLocalDriver({
      workspaceRoot: repoDir,
      dbPath: path.join(dataDir, "harness.db"),
      enableBrowser: false
    });
    const server = await createHarnessServer({ driver });
    const baseUrl = await server.listen(0, "127.0.0.1");

    cleanups.push(async () => {
      await server.close();
      await driver.close().catch(() => {});
      await fs.rm(baseDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    });

    const rpc = async (method: string, params: unknown) => {
      const res = await fetch(`${baseUrl}/rpc`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: Date.now(), method, params })
      });
      return (await res.json()) as JsonRpcResponse;
    };

    await rpc("settings.update", {
      worktreePreferences: { worktreeBranchPrefix: "code-wt/", defaultUseWorktree: false }
    });

    const wt1Res = await rpc("session.create", {
      title: "RPC Alpha",
      useWorktree: true
    });
    expect(wt1Res.error).toBeUndefined();
    const s1 = wt1Res.result as {
      id: string;
      workspaceRoot: string;
      worktree?: { path: string; branch: string; repoRoot: string; baseBranch?: string };
    };
    expect(s1.worktree).toBeDefined();
    expect(s1.worktree!.branch.startsWith("code-wt/")).toBe(true);
    expect(s1.workspaceRoot).toBe(s1.worktree!.path);

    const regularRes = await rpc("session.create", {
      title: "RPC Regular",
      useWorktree: false
    });
    const sReg = regularRes.result as { id: string; workspaceRoot: string; worktree?: unknown };
    expect(sReg.worktree).toBeUndefined();
    expect(sReg.workspaceRoot).toBe(repoDir);

    // 1. sessionId 路由 workspace FS 与 POST /upload 至独立 Worktree
    const writeWt = await rpc("workspace.writeFile", {
      sessionId: s1.id,
      path: "isolated.ts",
      content: "export const isolated = true;\n"
    });
    expect(writeWt.error).toBeUndefined();
    const readWt = await rpc("workspace.readFile", { sessionId: s1.id, path: "isolated.ts" });
    expect((readWt.result as { content: string }).content).toContain("isolated = true");
    const readMain = await rpc("workspace.readFile", { path: "isolated.ts" });
    expect(readMain.error).toBeDefined();

    const uploadRes = await fetch(`${baseUrl}/upload`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        sessionId: s1.id,
        name: "wt-note.txt",
        mimeType: "text/plain",
        contentBase64: Buffer.from("upload-in-worktree", "utf8").toString("base64")
      })
    });
    expect(uploadRes.ok).toBe(true);
    const uploadedAtt = (await uploadRes.json()) as { path: string };
    expect(await fs.readFile(path.join(s1.worktree!.path, uploadedAtt.path), "utf8")).toBe(
      "upload-in-worktree"
    );

    // 2. PTY 终端 cwd 绑定到各自的 worktree 与主仓库
    const ptyWtRes = await rpc("terminal.create", { sessionId: s1.id, cols: 80, rows: 24 });
    const ptyRegRes = await rpc("terminal.create", { sessionId: sReg.id, cols: 80, rows: 24 });
    expect(ptyWtRes.error).toBeUndefined();
    expect(ptyRegRes.error).toBeUndefined();
    const ptyWt = ptyWtRes.result as { terminalId: string; cwd: string };
    const ptyReg = ptyRegRes.result as { terminalId: string; cwd: string };
    expect(path.resolve(ptyWt.cwd).toLowerCase()).toBe(path.resolve(s1.worktree!.path).toLowerCase());
    expect(path.resolve(ptyReg.cwd).toLowerCase()).toBe(path.resolve(repoDir).toLowerCase());
    await rpc("terminal.close", { sessionId: s1.id, terminalId: ptyWt.terminalId });
    await rpc("terminal.close", { sessionId: sReg.id, terminalId: ptyReg.terminalId });

    // 3. dirty 状态检查、非强制拦截与强制清理删除
    const statusRes = await rpc("session.worktreeStatus", { sessionId: s1.id });
    expect((statusRes.result as { dirty: boolean; dirtyCount: number }).dirty).toBe(true);

    const blockedDel = await rpc("session.delete", {
      sessionId: s1.id,
      removeWorktree: true,
      forceRemoveWorktree: false
    });
    expect(blockedDel.error?.code).toBe(-32000);
    expect(blockedDel.error?.message).toContain("未提交");

    const forcedDel = await rpc("session.delete", {
      sessionId: s1.id,
      removeWorktree: true,
      forceRemoveWorktree: true,
      deleteWorktreeBranch: true
    });
    expect(forcedDel.result).toEqual({ deleted: true, worktreeRemoved: true });
    await expect(fs.access(s1.worktree!.path)).rejects.toThrow();

    // 4. session.cleanupWorktree 主动解绑第二个 worktree 会话
    const wt2Res = await rpc("session.create", {
      title: "RPC Beta",
      useWorktree: true
    });
    const s2 = wt2Res.result as {
      id: string;
      worktree: { path: string; branch: string };
    };
    const cleanupRes = await rpc("session.cleanupWorktree", {
      sessionId: s2.id,
      force: true,
      deleteBranch: true
    });
    const cleaned = cleanupRes.result as {
      removed: boolean;
      branchDeleted: boolean;
      session: { workspaceRoot: string; worktree?: unknown };
    };
    expect(cleaned.removed).toBe(true);
    expect(cleaned.branchDeleted).toBe(true);
    expect(cleaned.session.worktree).toBeUndefined();
    expect(cleaned.session.workspaceRoot).toBe(repoDir);
    await expect(fs.access(s2.worktree.path)).rejects.toThrow();

    const listPorcelain = await runGit(repoDir, ["worktree", "list", "--porcelain"]);
    expect(listPorcelain).not.toContain(s1.id);
    expect(listPorcelain).not.toContain(s2.id);

    // 5. workspace.gitBranches 与 workspace.checkoutBranch HTTP RPC 端到端验证
    await runGit(repoDir, ["branch", "feat/rpc-branch"]);
    const branchesRes = await rpc("workspace.gitBranches", { sessionId: sReg.id });
    expect(branchesRes.error).toBeUndefined();
    const branchList = branchesRes.result as {
      isGitRepo: boolean;
      currentBranch?: string;
      branches: Array<{ name: string; current: boolean }>;
    };
    expect(branchList.isGitRepo).toBe(true);
    expect(branchList.currentBranch).toBe("main");
    expect(branchList.branches.some((b) => b.name === "feat/rpc-branch" && !b.current)).toBe(true);

    const checkoutRes = await rpc("workspace.checkoutBranch", {
      sessionId: sReg.id,
      branch: "feat/rpc-branch"
    });
    expect(checkoutRes.error).toBeUndefined();
    expect((checkoutRes.result as { gitBranch?: string }).gitBranch).toBe("feat/rpc-branch");

    const checkoutBackRes = await rpc("workspace.checkoutBranch", {
      branch: "main"
    });
    expect(checkoutBackRes.error).toBeUndefined();
    expect((checkoutBackRes.result as { gitBranch?: string }).gitBranch).toBe("main");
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
        { title: "Remote Approval Session", permissionMode: "ask" },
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

  it("infers image kind and mimeType on POST /upload when client omits mimeType (#176)", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "th-srv-upload-176-"));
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

    const tinyPngB64 =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
    const fakeJpgB64 = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]).toString("base64");

    // 1) 省略 mimeType 上传 .png
    const pngRes = await fetch(`${baseUrl}/upload`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "desktop-shot.PNG", contentBase64: tinyPngB64 })
    });
    expect(pngRes.status).toBe(200);
    const pngAtt = (await pngRes.json()) as {
      kind: string;
      mimeType?: string;
      path: string;
    };
    expect(pngAtt.kind).toBe("image");
    expect(pngAtt.mimeType).toBe("image/png");
    const savedPngBytes = await driver.fs.readBinary!(pngAtt.path);
    expect(Buffer.from(savedPngBytes).equals(Buffer.from(tinyPngB64, "base64"))).toBe(true);
    const savedPngText = await driver.fs.read(pngAtt.path);
    expect(savedPngText).not.toContain("[base64:");

    // 2) 传非图片占位 mimeType (application/octet-stream) 上传 .jpg
    const jpgRes = await fetch(`${baseUrl}/upload`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "photo.jpg",
        contentBase64: fakeJpgB64,
        mimeType: "application/octet-stream"
      })
    });
    expect(jpgRes.status).toBe(200);
    const jpgAtt = (await jpgRes.json()) as {
      kind: string;
      mimeType?: string;
      path: string;
    };
    expect(jpgAtt.kind).toBe("image");
    expect(jpgAtt.mimeType).toBe("image/jpeg");
    const savedJpgBytes = await driver.fs.readBinary!(jpgAtt.path);
    expect(Buffer.from(savedJpgBytes).equals(Buffer.from(fakeJpgB64, "base64"))).toBe(true);

    // 3) Web 正常携带 file.type 时不得回退
    const webRes = await fetch(`${baseUrl}/upload`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "web-clip.webp",
        contentBase64: tinyPngB64,
        mimeType: "image/webp"
      })
    });
    expect(webRes.status).toBe(200);
    const webAtt = (await webRes.json()) as { kind: string; mimeType?: string };
    expect(webAtt.kind).toBe("image");
    expect(webAtt.mimeType).toBe("image/webp");

    // 4) 非图片文件保持 kind = "file"
    const pdfRes = await fetch(`${baseUrl}/upload`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "manual.pdf",
        contentBase64: Buffer.from("%PDF-1.4").toString("base64")
      })
    });
    expect(pdfRes.status).toBe(200);
    const pdfAtt = (await pdfRes.json()) as { kind: string; mimeType?: string };
    expect(pdfAtt.kind).toBe("file");
  });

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

  it("writes raw bytes to session/worktree workspace on POST /upload and validates errors (#175)", async () => {
    const baseDir = await fs.mkdtemp(path.join(os.tmpdir(), "th-srv-upload-175-"));
    const repoDir = path.join(baseDir, "repo");
    const dataDir = path.join(baseDir, "data");
    await fs.mkdir(repoDir, { recursive: true });
    await fs.mkdir(dataDir, { recursive: true });

    await execFileAsync("git", ["init"], { cwd: repoDir, windowsHide: true });
    await execFileAsync("git", ["config", "user.name", "Test Upload 175"], { cwd: repoDir, windowsHide: true });
    await execFileAsync("git", ["config", "user.email", "upload175@example.com"], { cwd: repoDir, windowsHide: true });
    await fs.writeFile(path.join(repoDir, "README.md"), "# Upload 175 Repo\n", "utf8");
    await execFileAsync("git", ["add", "README.md"], { cwd: repoDir, windowsHide: true });
    await execFileAsync("git", ["commit", "-m", "init"], { cwd: repoDir, windowsHide: true });
    await execFileAsync("git", ["branch", "-M", "main"], { cwd: repoDir, windowsHide: true });

    const driver = createLocalDriver({
      workspaceRoot: repoDir,
      dbPath: path.join(dataDir, "harness.db"),
      enableBrowser: false
    });
    const server = await createHarnessServer({ driver });
    const baseUrl = await server.listen(0, "127.0.0.1");

    cleanups.push(async () => {
      await server.close();
      await fs.rm(baseDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    });

    const rpc = async (method: string, params: unknown) => {
      const res = await fetch(`${baseUrl}/rpc`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: Date.now(), method, params })
      });
      return (await res.json()) as JsonRpcResponse;
    };

    await rpc("settings.update", {
      activeModelId: "prov-m175::vision-mock",
      providers: [{ id: "prov-m175", name: "Mock", type: "mock", enabled: true }],
      models: [
        {
          id: "prov-m175::vision-mock",
          providerId: "prov-m175",
          provider: "mock",
          model: "mock-echo-agent",
          label: "Mock Vision 175",
          enabled: true,
          supportsVision: true,
          supportsReasoning: false,
          supportedReasoningEfforts: [],
          reasoningEffort: "low",
          contextWindowTokens: 128_000,
          maxOutputTokens: 4096,
          temperature: 0.2,
          fallbackModels: []
        }
      ],
      worktreePreferences: { worktreeBranchPrefix: "feat/", defaultUseWorktree: false }
    });

    const wtRes = await rpc("session.create", {
      title: "Upload 175 Worktree",
      useWorktree: true
    });
    expect(wtRes.error).toBeUndefined();
    const wtSession = wtRes.result as {
      id: string;
      workspaceRoot: string;
      worktree?: { path: string; branch: string };
    };
    expect(wtSession.worktree).toBeDefined();

    const pngBytes = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
      "base64"
    );
    const pdfBytes = Buffer.from("%PDF-1.4\n%\xe2\xe3\xcf\xd3\n1 0 obj<<>>endobj\n%%EOF", "latin1");
    const mdText = "# Worktree Attachment\n\n原始文本内容 175\n";
    const jsonText = '{"ok":true,"issue":175}\n';

    const uploadToSession = async (name: string, buf: Buffer, mimeType: string) => {
      const res = await fetch(`${baseUrl}/upload`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name,
          mimeType,
          sessionId: wtSession.id,
          contentBase64: buf.toString("base64")
        })
      });
      expect(res.status).toBe(200);
      return (await res.json()) as {
        id: string;
        kind: string;
        name: string;
        path: string;
        mimeType?: string;
        sizeBytes?: number;
      };
    };

    const pngAtt = await uploadToSession("wt-shot.png", pngBytes, "image/png");
    const pdfAtt = await uploadToSession("wt-manual.pdf", pdfBytes, "application/pdf");
    const mdAtt = await uploadToSession("wt-notes.md", Buffer.from(mdText, "utf8"), "text/markdown");
    const jsonAtt = await uploadToSession("wt-config.json", Buffer.from(jsonText, "utf8"), "application/json");

    // 1) 文件仅落在 Worktree 的 /.tracking-harness/uploads/ 下，且内容为原始字节（无 [base64:] 包装）
    for (const [att, expectedBuf] of [
      [pngAtt, pngBytes],
      [pdfAtt, pdfBytes],
      [mdAtt, Buffer.from(mdText, "utf8")],
      [jsonAtt, Buffer.from(jsonText, "utf8")]
    ] as const) {
      expect(att.path.startsWith("/.tracking-harness/uploads/")).toBe(true);
      const wtDiskPath = path.join(wtSession.worktree!.path, att.path.replace(/^\/+/, ""));
      const mainDiskPath = path.join(repoDir, att.path.replace(/^\/+/, ""));
      const actualBuf = await fs.readFile(wtDiskPath);
      expect(actualBuf.equals(expectedBuf)).toBe(true);
      expect(actualBuf.toString("latin1")).not.toContain("[base64:");
      await expect(fs.access(mainDiskPath)).rejects.toThrow();
    }

    // 2) 会话内 workspace.readFile 与 Agent read_file 均能读取 worktree 内文件真实内容
    const readMdRpc = await rpc("workspace.readFile", { sessionId: wtSession.id, path: mdAtt.path });
    expect((readMdRpc.result as { content: string }).content).toBe(mdText);
    const readMainErr = await rpc("workspace.readFile", { path: mdAtt.path });
    expect(readMainErr.error).toBeDefined();

    await rpc("session.send", {
      sessionId: wtSession.id,
      content: `[read:${pdfAtt.path}] 请确认 Worktree PDF 附件`,
      attachments: [pngAtt, pdfAtt, mdAtt, jsonAtt]
    });

    const deadline = Date.now() + 15_000;
    type SessionDetailShape = {
      session: { status: string };
      events: Array<{ event: { type: string; toolName?: string; result?: string } }>;
    };
    let detailResult: SessionDetailShape | undefined;
    while (Date.now() < deadline) {
      const detRes = await rpc("session.get", { sessionId: wtSession.id });
      const det = detRes.result as SessionDetailShape | undefined;
      if (det?.session.status === "idle") {
        detailResult = det;
        break;
      }
      await new Promise((r) => setTimeout(r, 80));
    }
    expect(detailResult?.session.status).toBe("idle");
    const toolEv = detailResult?.events.find(
      (e) => e.event.type === "tool.completed" && e.event.toolName === "read_file"
    );
    expect(toolEv?.event.result).toContain(`application/pdf，${pdfBytes.byteLength} 字节`);

    // 3) 异常参数与无效 sessionId 返回简体中文错误提示
    const missingBodyRes = await fetch(`${baseUrl}/upload`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "empty.txt" })
    });
    expect(missingBodyRes.status).toBe(400);
    expect(((await missingBodyRes.json()) as { error: string }).error).toContain("上传参数无效");

    const badNameRes = await fetch(`${baseUrl}/upload`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "..", contentBase64: "AAAA" })
    });
    expect(badNameRes.status).toBe(400);
    expect(((await badNameRes.json()) as { error: string }).error).toContain("文件名无效");

    const missingSessRes = await fetch(`${baseUrl}/upload`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "orphan.txt",
        contentBase64: Buffer.from("x").toString("base64"),
        sessionId: "sess_not_exists_175"
      })
    });
    expect(missingSessRes.status).toBe(404);
    expect(((await missingSessRes.json()) as { error: string }).error).toContain("未找到目标会话");

    await rpc("session.delete", {
      sessionId: wtSession.id,
      removeWorktree: true,
      forceRemoveWorktree: true,
      deleteWorktreeBranch: true
    });
  }, 25_000);

  it("workspace.previewFile 准确返回图片原始 Base64、可读 UTF-8 文本与不可预览类型的中文拦截，并支持 Worktree 路由 (#179)", async () => {
    const baseDir = await fs.mkdtemp(path.join(os.tmpdir(), "th-preview-repo-179-"));
    const repoDir = path.join(baseDir, "repo");
    const dataDir = path.join(baseDir, "data");
    await fs.mkdir(repoDir, { recursive: true });
    await fs.mkdir(dataDir, { recursive: true });

    await execFileAsync("git", ["init"], { cwd: repoDir, windowsHide: true });
    await execFileAsync("git", ["config", "user.name", "Preview Test 179"], { cwd: repoDir, windowsHide: true });
    await execFileAsync("git", ["config", "user.email", "preview179@example.com"], { cwd: repoDir, windowsHide: true });
    await fs.writeFile(path.join(repoDir, "README.md"), "# Preview 179 Repo\n", "utf8");
    await execFileAsync("git", ["add", "README.md"], { cwd: repoDir, windowsHide: true });
    await execFileAsync("git", ["commit", "-m", "init"], { cwd: repoDir, windowsHide: true });
    await execFileAsync("git", ["branch", "-M", "main"], { cwd: repoDir, windowsHide: true });

    const driver = createLocalDriver({
      workspaceRoot: repoDir,
      dbPath: path.join(dataDir, "harness.db"),
      enableBrowser: false
    });
    const server = await createHarnessServer({ driver });
    const baseUrl = await server.listen(0, "127.0.0.1");
    cleanups.push(async () => {
      await server.close();
      await fs.rm(baseDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    });

    const rpc = async (method: string, params: unknown) => {
      const res = await fetch(`${baseUrl}/rpc`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: `${method}_${Date.now()}`, method, params })
      });
      return (await res.json()) as {
        result?: {
          path: string;
          name: string;
          kind: "image" | "text" | "unsupported";
          mimeType: string;
          sizeBytes: number;
          contentBase64?: string;
          textContent?: string;
          truncated?: boolean;
          reason?: string;
        };
        error?: { code: number; message: string };
      };
    };

    const pngBytes = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
      "base64"
    );
    const pdfBytes = Buffer.from("%PDF-1.4\n%\xe2\xe3\xcf\xd3\n1 0 obj<<>>endobj\n%%EOF", "latin1");
    const zipBytes = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x00, 0x00]);
    const rawBinNoExt = Buffer.from([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37, 0x00, 0xff]);
    const mdText = "# 预览标题\n\n第一行中文内容\n第二行正文\n第三行结束\n";
    const tsText = "export const issue = 179;\nconsole.log('preview ok');\n";

    await driver.fs.writeBinary!("/assets/logo.png", pngBytes);
    await driver.fs.writeBinary!("/docs/manual.pdf", pdfBytes);
    await driver.fs.writeBinary!("/docs/bundle.zip", zipBytes);
    await driver.fs.writeBinary!("/docs/mystery-blob", rawBinNoExt);
    await driver.fs.write("/docs/guide.md", mdText);
    await driver.fs.write("/src/app.ts", tsText);
    await driver.fs.write("/docs/zh-boundary.txt", "你好世界".repeat(20));

    // 1. 图片返回原始 Base64（无 [base64:] 包装）
    const imgRes = await rpc("workspace.previewFile", { path: "/assets/logo.png" });
    expect(imgRes.error).toBeUndefined();
    expect(imgRes.result?.kind).toBe("image");
    expect(imgRes.result?.mimeType).toBe("image/png");
    expect(imgRes.result?.sizeBytes).toBe(pngBytes.byteLength);
    expect(Buffer.from(imgRes.result?.contentBase64 ?? "", "base64").equals(pngBytes)).toBe(true);

    // 2. Markdown、TypeScript 与多字节中文按字节/行截断不产生乱码
    const mdRes = await rpc("workspace.previewFile", { path: "/docs/guide.md", maxLines: 3 });
    expect(mdRes.result?.kind).toBe("text");
    expect(mdRes.result?.mimeType).toBe("text/markdown");
    expect(mdRes.result?.textContent).toBe("# 预览标题\n\n第一行中文内容");
    expect(mdRes.result?.truncated).toBe(true);

    const tsRes = await rpc("workspace.previewFile", { path: "/src/app.ts" });
    expect(tsRes.result?.kind).toBe("text");
    expect(tsRes.result?.textContent).toBe(tsText);
    expect(tsRes.result?.truncated).toBe(false);

    // 按非 3 字节整数倍字节上限截断中文，应回退到完整字符边界而不被误判为二进制
    const zhBoundaryRes = await rpc("workspace.previewFile", {
      path: "/docs/zh-boundary.txt",
      maxBytes: 10
    });
    expect(zhBoundaryRes.result?.kind).toBe("text");
    expect(zhBoundaryRes.result?.textContent).toBe("你好世");
    expect(zhBoundaryRes.result?.truncated).toBe(true);

    // 3. PDF、ZIP、无扩展名二进制与目录均返回 unsupported + 中文提示
    for (const badPath of ["/docs/manual.pdf", "/docs/bundle.zip", "/docs/mystery-blob", "/docs"]) {
      const badRes = await rpc("workspace.previewFile", { path: badPath });
      expect(badRes.error).toBeUndefined();
      expect(badRes.result?.kind).toBe("unsupported");
      expect(badRes.result?.reason).toContain("暂不支持");
      expect(badRes.result?.textContent).toBeUndefined();
    }

    // 4. Worktree 会话通过 sessionId 隔离读取 worktree 内文件
    const wtCreateRes = await rpc("session.create", {
      title: "Preview WT 179",
      useWorktree: true,
      workspaceRoot: repoDir
    });
    const wtSession = wtCreateRes.result as unknown as {
      id: string;
      worktree?: { path: string };
    };
    expect(wtSession.worktree?.path).toBeTruthy();

    const uploadRes = await fetch(`${baseUrl}/upload`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "wt-preview.png",
        mimeType: "image/png",
        sessionId: wtSession.id,
        contentBase64: pngBytes.toString("base64")
      })
    });
    expect(uploadRes.status).toBe(200);
    const wtAtt = (await uploadRes.json()) as { path: string };

    const wtPreview = await rpc("workspace.previewFile", {
      sessionId: wtSession.id,
      path: wtAtt.path
    });
    expect(wtPreview.result?.kind).toBe("image");
    expect(Buffer.from(wtPreview.result?.contentBase64 ?? "", "base64").equals(pngBytes)).toBe(true);

    const mainMiss = await rpc("workspace.previewFile", { path: wtAtt.path });
    expect(mainMiss.error?.message).toContain("文件不存在");

    // 5. 路径穿越必须拒绝
    const traversalRes = await rpc("workspace.previewFile", { path: "../../secret.txt" });
    expect(traversalRes.error?.message).toMatch(/traversal denied/i);

    await rpc("session.delete", {
      sessionId: wtSession.id,
      removeWorktree: true,
      forceRemoveWorktree: true,
      deleteWorktreeBranch: true
    });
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

  it("workspace.readFile(encoding=base64) 读取工作区原始字节并经 /upload 写入会话工作区支持读图与 Agent 读取 (#209)", async () => {
    const baseDir = await fs.mkdtemp(path.join(os.tmpdir(), "th-attach-209-"));
    const repoDir = path.join(baseDir, "repo");
    const dataDir = path.join(baseDir, "data");
    await fs.mkdir(repoDir, { recursive: true });
    await fs.mkdir(dataDir, { recursive: true });

    await execFileAsync("git", ["init"], { cwd: repoDir, windowsHide: true });
    await execFileAsync("git", ["config", "user.name", "Attach Test 209"], { cwd: repoDir, windowsHide: true });
    await execFileAsync("git", ["config", "user.email", "attach209@example.com"], { cwd: repoDir, windowsHide: true });
    await fs.writeFile(path.join(repoDir, "README.md"), "# Attach 209 Repo\n", "utf8");
    await execFileAsync("git", ["add", "README.md"], { cwd: repoDir, windowsHide: true });
    await execFileAsync("git", ["commit", "-m", "init"], { cwd: repoDir, windowsHide: true });
    await execFileAsync("git", ["branch", "-M", "main"], { cwd: repoDir, windowsHide: true });

    const driver = createLocalDriver({
      workspaceRoot: repoDir,
      dbPath: path.join(dataDir, "harness.db"),
      enableBrowser: false
    });
    const server = await createHarnessServer({ driver });
    const baseUrl = await server.listen(0, "127.0.0.1");

    const capturedMessages: unknown[][] = [];
    const origStream = DeterministicMockChatModel.prototype._streamResponseChunks;
    const streamSpy = vi
      .spyOn(DeterministicMockChatModel.prototype, "_streamResponseChunks")
      .mockImplementation(async function* (
        this: DeterministicMockChatModel,
        messages,
        options,
        runManager
      ) {
        capturedMessages.push(messages);
        yield* origStream.call(this, messages, options, runManager);
      });

    cleanups.push(async () => {
      streamSpy.mockRestore();
      await server.close();
      await fs.rm(baseDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
    });

    const rpc = async (method: string, params: unknown) => {
      const res = await fetch(`${baseUrl}/rpc`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: `${method}_${Date.now()}`, method, params })
      });
      return (await res.json()) as JsonRpcResponse;
    };

    await rpc("settings.update", {
      activeModelId: "prov-209::vision",
      providers: [{ id: "prov-209", name: "Mock", type: "mock", enabled: true }],
      models: [
        {
          id: "prov-209::vision",
          providerId: "prov-209",
          provider: "mock",
          model: "mock-echo-agent",
          label: "Vision 209",
          enabled: true,
          supportsVision: true,
          supportsReasoning: false,
          supportedReasoningEfforts: [],
          reasoningEffort: "low",
          contextWindowTokens: 128_000,
          maxOutputTokens: 4096,
          temperature: 0.2,
          fallbackModels: []
        },
        {
          id: "prov-209::text-only",
          providerId: "prov-209",
          provider: "mock",
          model: "mock-echo-agent",
          label: "Text Only 209",
          enabled: true,
          supportsVision: false,
          supportsReasoning: false,
          supportedReasoningEfforts: [],
          reasoningEffort: "low",
          contextWindowTokens: 32_000,
          maxOutputTokens: 4096,
          temperature: 0.2,
          fallbackModels: []
        }
      ],
      worktreePreferences: { worktreeBranchPrefix: "feat/", defaultUseWorktree: false }
    });

    const wtRes = await rpc("session.create", {
      title: "Attach 209 WT",
      useWorktree: true
    });
    const wtSession = wtRes.result as {
      id: string;
      worktree?: { path: string };
    };
    expect(wtSession.worktree?.path).toBeTruthy();
    const wtFs = driver.fs.withRootPath!(wtSession.worktree!.path);

    const pngBytes = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
      "base64"
    );
    const jpegBytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]);
    const webpBytes = Buffer.from([
      0x52, 0x49, 0x46, 0x46, 0x14, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x20
    ]);
    const gifBytes = Buffer.from("GIF89a\x01\x00\x01\x00\x80\x00\x00\xff\xff\xff\x00\x00\x00!\xf9\x04\x01\x00\x00\x00\x00,\x00\x00\x00\x00\x01\x00\x01\x00\x00\x02\x02D\x01\x00;", "latin1");
    const docText = "# 工作区附件正文 209\n\n从文件树直接添加为附件测试。\n";

    await wtFs.write!("/docs/guide-209.md", docText);
    await wtFs.writeBinary!("/assets/shot.png", pngBytes);
    await wtFs.writeBinary!("/assets/photo.jpeg", jpegBytes);
    await wtFs.writeBinary!("/assets/banner.webp", webpBytes);
    await wtFs.writeBinary!("/assets/anim.gif", gifBytes);
    await wtFs.writeBinary!("/assets/magic-noext", pngBytes);

    // 1. 默认 utf8 读取保持兼容
    const utf8Res = await rpc("workspace.readFile", {
      sessionId: wtSession.id,
      path: "/docs/guide-209.md"
    });
    expect((utf8Res.result as { content: string; encoding?: string }).content).toBe(docText);
    expect((utf8Res.result as { encoding?: string }).encoding).toBeUndefined();

    // 2. encoding: "base64" 精确读取原始字节与 mimeType（无 [base64:] 文本包装）并经 /upload 写入 worktree
    const readAndUpload = async (filePath: string) => {
      const readRes = await rpc("workspace.readFile", {
        sessionId: wtSession.id,
        path: filePath,
        encoding: "base64"
      });
      expect(readRes.error).toBeUndefined();
      const payload = readRes.result as {
        path: string;
        content: string;
        encoding: string;
        contentBase64: string;
        mimeType: string;
        sizeBytes: number;
      };
      expect(payload.encoding).toBe("base64");
      expect(payload.content).toBe("");
      expect(Buffer.from(payload.contentBase64, "base64").toString("latin1")).not.toContain("[base64:");

      const uploadRes = await fetch(`${baseUrl}/upload`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: path.posix.basename(filePath),
          contentBase64: payload.contentBase64,
          mimeType: payload.mimeType,
          sessionId: wtSession.id
        })
      });
      expect(uploadRes.status).toBe(200);
      return {
        readPayload: payload,
        attachment: (await uploadRes.json()) as {
          id: string;
          kind: "file" | "image";
          name: string;
          path: string;
          mimeType?: string;
          sizeBytes?: number;
        }
      };
    };

    const mdUploaded = await readAndUpload("/docs/guide-209.md");
    expect(mdUploaded.readPayload.mimeType).toBe("text/markdown");
    expect(mdUploaded.attachment.kind).toBe("file");
    expect(mdUploaded.attachment.path.startsWith("/.tracking-harness/uploads/")).toBe(true);
    expect(
      (await fs.readFile(path.join(wtSession.worktree!.path, mdUploaded.attachment.path.replace(/^\/+/, "")), "utf8"))
    ).toBe(docText);
    await expect(
      fs.access(path.join(repoDir, mdUploaded.attachment.path.replace(/^\/+/, "")))
    ).rejects.toThrow();

    const imageCases = [
      ["/assets/shot.png", pngBytes, "image/png"],
      ["/assets/photo.jpeg", jpegBytes, "image/jpeg"],
      ["/assets/banner.webp", webpBytes, "image/webp"],
      ["/assets/anim.gif", gifBytes, "image/gif"],
      ["/assets/magic-noext", pngBytes, "image/png"]
    ] as const;
    const uploadedImages = [];
    for (const [imgPath, expectedBytes, expectedMime] of imageCases) {
      const uploaded = await readAndUpload(imgPath);
      expect(uploaded.readPayload.mimeType).toBe(expectedMime);
      expect(Buffer.from(uploaded.readPayload.contentBase64, "base64").equals(expectedBytes)).toBe(true);
      expect(uploaded.attachment.kind).toBe("image");
      expect(uploaded.attachment.mimeType).toBe(expectedMime);
      uploadedImages.push(uploaded.attachment);
    }

    // 3. 图片附件在非视觉模型下被拦截，在视觉模型下携带真实 image_url 且 Agent read_file 能读出文本附件内容
    const textOnlyFail = await rpc("session.send", {
      sessionId: wtSession.id,
      modelId: "prov-209::text-only",
      content: "请看图",
      attachments: [uploadedImages[0]!]
    });
    expect(textOnlyFail.error?.message).toContain("不支持读图能力");

    await rpc("session.send", {
      sessionId: wtSession.id,
      modelId: "prov-209::vision",
      content: `[read:${mdUploaded.attachment.path}] 请读取文本附件并查看工作区图片`,
      attachments: [mdUploaded.attachment, uploadedImages[0]!, uploadedImages[2]!]
    });

    type Detail209 = {
      session: { status: string };
      events: Array<{ event: { type: string; toolName?: string; result?: string } }>;
    };
    let detail209: Detail209 | undefined;
    for (let deadline = Date.now() + 15_000; Date.now() < deadline; ) {
      const detRes = await rpc("session.get", { sessionId: wtSession.id });
      const det = detRes.result as Detail209 | undefined;
      if (det?.session.status === "idle") {
        detail209 = det;
        break;
      }
      await new Promise((r) => setTimeout(r, 80));
    }
    expect(detail209?.session.status).toBe("idle");
    const toolEv = detail209?.events.find(
      (e) => e.event.type === "tool.completed" && e.event.toolName === "read_file"
    );
    expect(toolEv?.event.result).toContain("工作区附件正文 209");

    const firstTurnMessages = capturedMessages[0] ?? [];
    const humanMsg = firstTurnMessages.find(
      (m) => typeof m === "object" && m !== null && "getType" in m && (m as { getType: () => string }).getType() === "human"
    ) as { content: unknown } | undefined;
    expect(Array.isArray(humanMsg?.content)).toBe(true);
    const parts = (humanMsg?.content ?? []) as Array<{ type?: string; image_url?: { url?: string } }>;
    const imgUrls = parts.filter((p) => p.type === "image_url").map((p) => p.image_url?.url ?? "");
    expect(imgUrls).toContain(`data:image/png;base64,${pngBytes.toString("base64")}`);
    expect(imgUrls).toContain(`data:image/webp;base64,${webpBytes.toString("base64")}`);

    // 4. 异常场景：缺失文件 / 目录 / 超限体积 / 路径穿越
    const missingRes = await rpc("workspace.readFile", {
      sessionId: wtSession.id,
      path: "/docs/missing-209.txt",
      encoding: "base64"
    });
    expect(missingRes.error?.message).toContain("文件不存在");

    const dirRes = await rpc("workspace.readFile", {
      sessionId: wtSession.id,
      path: "/docs",
      encoding: "base64"
    });
    expect(dirRes.error?.message).toContain("暂不支持将文件夹直接添加为附件");

    await wtFs.writeBinary!("/assets/too-large-209.bin", Buffer.alloc(10 * 1024 * 1024 + 1, 0x41));
    const tooLargeRes = await rpc("workspace.readFile", {
      sessionId: wtSession.id,
      path: "/assets/too-large-209.bin",
      encoding: "base64"
    });
    expect(tooLargeRes.error?.message).toContain("10 MB 上限");

    const traversalRes = await rpc("workspace.readFile", {
      sessionId: wtSession.id,
      path: "../../outside.txt",
      encoding: "base64"
    });
    expect(traversalRes.error?.message).toMatch(/traversal denied/i);

    await rpc("session.delete", {
      sessionId: wtSession.id,
      removeWorktree: true,
      forceRemoveWorktree: true,
      deleteWorktreeBranch: true
    });
  }, 30_000);

  it("#241 真实本地守护进程会话级 grep 正则/gitignore、read_file PARTIAL 护栏与 edit_file 严格匹配门禁", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "th-srv-241-"));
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

    await fs.writeFile(path.join(tmpDir, ".gitignore"), "ignored/\n*.ignored.log\n", "utf8");
    await fs.mkdir(path.join(tmpDir, "src"), { recursive: true });
    await fs.mkdir(path.join(tmpDir, "ignored"), { recursive: true });
    await fs.writeFile(
      path.join(tmpDir, "src", "service.ts"),
      [
        'export const firstSignal = "alpha_241_match";',
        'export const secondSignal = "beta_241_match";',
        'export const thirdSignal = "gamma_other";'
      ].join("\n"),
      "utf8"
    );
    await fs.writeFile(
      path.join(tmpDir, "ignored", "secret.log"),
      [
        "ignored_hit = alpha_241_match",
        "ignored_secret = beta_241_match"
      ].join("\n"),
      "utf8"
    );

    const bigLines = Array.from({ length: 650 }, (_, idx) => {
      const n = String(idx + 1).padStart(4, "0");
      if (idx + 1 === 10) return `line-${n}: header-anchor=HEADER_BEFORE`;
      if (idx + 1 === 620) return `line-${n}: tail-anchor=TAIL_BEFORE`;
      return `line-${n}: payload=${n}`;
    });
    const bigFilePath = path.join(tmpDir, "large-notes.txt");
    await fs.writeFile(bigFilePath, bigLines.join("\n"), "utf8");

    const strictFilePath = path.join(tmpDir, "strict-edit.ts");
    const initialStrictText = [
      'export const firstTag = "DUP_TOKEN_241";',
      'export const secondTag = "DUP_TOKEN_241";',
      'export const uniqueTag = "UNIQUE_TOKEN_241_OLD";'
    ].join("\n");
    await fs.writeFile(strictFilePath, initialStrictText, "utf8");

    const rpc = async (method: string, params: Record<string, unknown>) => {
      const res = await fetch(`${baseUrl}/rpc`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: `${method}_${Date.now()}`, method, params })
      });
      return (await res.json()) as JsonRpcResponse;
    };

    await rpc("settings.update", {
      permissionMode: "auto",
      activeModelId: "prov-241::echo",
      providers: [{ id: "prov-241", name: "Mock 241", type: "mock", enabled: true }],
      models: [
        {
          id: "prov-241::echo",
          providerId: "prov-241",
          provider: "mock",
          model: "mock-echo-agent",
          label: "Mock 241",
          enabled: true,
          supportsVision: false,
          supportsReasoning: false,
          supportedReasoningEfforts: [],
          reasoningEffort: "off",
          contextWindowTokens: 128000,
          maxOutputTokens: 4096,
          temperature: 0.2,
          fallbackModels: []
        }
      ]
    });

    const createdRes = await rpc("session.create", {
      title: "Issue 241 Server File Tools",
      permissionMode: "auto"
    });
    const sessionId = (createdRes.result as { id: string }).id;

    type Detail241 = {
      session: { status: string };
      events: Array<{
        seq: number;
        event: {
          type: string;
          toolName?: string;
          result?: string;
          isError?: boolean;
          diff?: { filePath: string };
        };
      }>;
    };

    let turnIndex = 0;
    let prevMaxSeq = 0;
    const runTurn = async (content: string) => {
      turnIndex += 1;
      await rpc("session.send", { sessionId, content });
      for (let deadline = Date.now() + 20_000; Date.now() < deadline; ) {
        const detRes = await rpc("session.get", { sessionId });
        const det = detRes.result as Detail241;
        const completedCount = det.events.filter((e) => e.event.type === "message.completed").length;
        if (det.session.status === "idle" && completedCount >= turnIndex) {
          const turnEvents = det.events.filter((e) => e.seq > prevMaxSeq);
          prevMaxSeq = det.events[det.events.length - 1]?.seq ?? prevMaxSeq;
          return { det, turnEvents };
        }
        await new Promise((r) => setTimeout(r, 40));
      }
      throw new Error(`Timeout waiting for turn ${turnIndex}`);
    };

    const findToolEv = (turnEvents: Detail241["events"], toolName: string) =>
      turnEvents.find((e) => e.event.type === "tool.completed" && e.event.toolName === toolName)?.event;

    // 1. grep 正则命中并默认跳过 .gitignore
    const t1 = await runTurn('[call-tool:grep:{"pattern":"(alpha|beta)_241_[a-z]+","path":"/"}]');
    const g1 = findToolEv(t1.turnEvents, "grep");
    expect(g1?.isError).toBe(false);
    expect(g1?.result).toContain("/src/service.ts");
    expect(g1?.result).toContain("alpha_241_match");
    expect(g1?.result).toContain("beta_241_match");
    expect(g1?.result).not.toContain("ignored/secret.log");

    // 2. grep 显式指向被忽略文件时仍可搜到
    const t2 = await runTurn('[call-tool:grep:{"pattern":"(alpha|beta)_241_[a-z]+","path":"/ignored/secret.log"}]');
    const g2 = findToolEv(t2.turnEvents, "grep");
    expect(g2?.isError).toBe(false);
    expect(g2?.result).toContain("/ignored/secret.log");
    expect(g2?.result).toContain("ignored_hit = alpha_241_match");

    // 3. grep 非法正则返回可改写诊断，而非空结果或 No matches found
    const t3 = await runTurn('[call-tool:grep:{"pattern":"(unclosed[group","path":"/"}]');
    const g3 = findToolEv(t3.turnEvents, "grep");
    expect(g3?.isError).toBe(true);
    expect(g3?.result).toMatch(/正则|regex/i);
    expect(g3?.result).not.toContain("No matches found");

    // 4. 超限 read_file 返回 PARTIAL VIEW 及续读引导
    const t4 = await runTurn('[call-tool:read_file:{"file_path":"/large-notes.txt"}]');
    const r4 = findToolEv(t4.turnEvents, "read_file");
    expect(r4?.isError).toBe(false);
    expect(r4?.result).toContain("[PARTIAL VIEW]");
    expect(r4?.result).toContain("offset=500");

    // 5. 仅有 PARTIAL 视图时 edit_file 必须被拒绝
    const t5 = await runTurn(
      '[call-tool:edit_file:{"file_path":"/large-notes.txt","old_string":"line-0010: header-anchor=HEADER_BEFORE","new_string":"line-0010: header-anchor=HEADER_MUTATED","replace_all":false}]'
    );
    const e5 = findToolEv(t5.turnEvents, "edit_file");
    expect(e5?.isError).toBe(true);
    expect(e5?.result).toContain("PARTIAL view");
    expect(await fs.readFile(bigFilePath, "utf8")).toContain("HEADER_BEFORE");

    // 6. 显式分页读取尾部区段
    const t6 = await runTurn('[call-tool:read_file:{"file_path":"/large-notes.txt","offset":610,"limit":30}]');
    const r6 = findToolEv(t6.turnEvents, "read_file");
    expect(r6?.isError).toBe(false);
    expect(r6?.result).toContain("line-0620: tail-anchor=TAIL_BEFORE");

    // 7. 未在显式分页区段内的文本仍被 edit_file 拒绝
    const t7 = await runTurn(
      '[call-tool:edit_file:{"file_path":"/large-notes.txt","old_string":"line-0010: header-anchor=HEADER_BEFORE","new_string":"line-0010: header-anchor=HEADER_MUTATED","replace_all":false}]'
    );
    const e7 = findToolEv(t7.turnEvents, "edit_file");
    expect(e7?.isError).toBe(true);
    expect(e7?.result).toContain("outside the line ranges");

    // 8. 在显式读取区段内唯一匹配编辑成功
    const t8 = await runTurn(
      '[call-tool:edit_file:{"file_path":"/large-notes.txt","old_string":"line-0620: tail-anchor=TAIL_BEFORE","new_string":"line-0620: tail-anchor=TAIL_AFTER","replace_all":false}]'
    );
    const e8 = findToolEv(t8.turnEvents, "edit_file");
    expect(e8?.isError).toBe(false);
    expect(e8?.result).toContain("Successfully replaced 1");
    const bigAfter = await fs.readFile(bigFilePath, "utf8");
    expect(bigAfter).toContain("TAIL_AFTER");
    expect(bigAfter).toContain("HEADER_BEFORE");

    // 9. 完整读取 strict-edit.ts
    const t9 = await runTurn('[call-tool:read_file:{"file_path":"/strict-edit.ts"}]');
    const r9 = findToolEv(t9.turnEvents, "read_file");
    expect(r9?.isError).toBe(false);
    expect(r9?.result).toContain("complete");

    // 10. 0 次匹配必须失败且不改写文件
    const t10 = await runTurn(
      '[call-tool:edit_file:{"file_path":"/strict-edit.ts","old_string":"NON_EXISTENT_TOKEN_241","new_string":"X","replace_all":false}]'
    );
    const e10 = findToolEv(t10.turnEvents, "edit_file");
    expect(e10?.isError).toBe(true);
    expect(e10?.result).toContain("not found");
    expect(await fs.readFile(strictFilePath, "utf8")).toBe(initialStrictText);

    // 11. 多处匹配且 replace_all=false 必须失败并提示补充上下文或 replace_all
    const t11 = await runTurn(
      '[call-tool:edit_file:{"file_path":"/strict-edit.ts","old_string":"DUP_TOKEN_241","new_string":"REPLACED","replace_all":false}]'
    );
    const e11 = findToolEv(t11.turnEvents, "edit_file");
    expect(e11?.isError).toBe(true);
    expect(e11?.result).toContain("multiple occurrences");
    expect(e11?.result).toContain("replace_all=true");
    expect(e11?.result).toContain("context");
    expect(await fs.readFile(strictFilePath, "utf8")).toBe(initialStrictText);

    // 12. 补充唯一上下文后编辑成功
    const t12 = await runTurn(
      '[call-tool:edit_file:{"file_path":"/strict-edit.ts","old_string":"export const firstTag = \\"DUP_TOKEN_241\\";","new_string":"export const firstTag = \\"DUP_TOKEN_241_FIRST\\";","replace_all":false}]'
    );
    const e12 = findToolEv(t12.turnEvents, "edit_file");
    expect(e12?.isError).toBe(false);
    expect(e12?.result).toContain("Successfully replaced 1");
    const strictAfter = await fs.readFile(strictFilePath, "utf8");
    expect(strictAfter).toContain('export const firstTag = "DUP_TOKEN_241_FIRST";');
    expect(strictAfter).toContain('export const secondTag = "DUP_TOKEN_241";');

    expect(t12.det.events.some((e) => e.event.toolName === "execute")).toBe(false);
    const recordedDiffPaths = t12.det.events
      .filter((e) => e.event.type === "diff.recorded")
      .map((e) => e.event.diff?.filePath);
    expect(recordedDiffPaths).toEqual(["/large-notes.txt", "/strict-edit.ts"]);
  }, 30_000);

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
        reason: "stopped_by_test"
      })
    });
    expect(stopRes.status).toBe(200);
    expect(((await stopRes.json()) as { stopped: boolean }).stopped).toBe(true);
  }, 20_000);
});
