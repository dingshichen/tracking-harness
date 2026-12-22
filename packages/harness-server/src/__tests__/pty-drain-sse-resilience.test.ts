import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import WebSocket from "ws";
import { createLocalDriver } from "@tracking-harness/driver-local";
import { DeterministicMockChatModel, HarnessEngine } from "@tracking-harness/harness-core";
import type { PtyHandle } from "@tracking-harness/protocol";
import { createHarnessServer } from "../server.js";
import { PtyManager, type TerminalSocketLike } from "../pty-manager.js";
import { cleanups, registerServerCleanup } from "./helpers/harness-server-helpers.js";

registerServerCleanup();

interface FakePtyRecord {
  id: string;
  killed: boolean;
  emitData: (chunk: string) => void;
  emitExit: (code?: number) => void;
  handle: PtyHandle;
}

function makeFakePty(id: string): FakePtyRecord {
  const dataListeners = new Set<(chunk: string) => void>();
  const exitListeners = new Set<(code: number) => void>();
  const rec: FakePtyRecord = {
    id,
    killed: false,
    emitData: (chunk) => dataListeners.forEach((cb) => cb(chunk)),
    emitExit: (code = 0) => exitListeners.forEach((cb) => cb(code)),
    handle: null as unknown as PtyHandle
  };
  rec.handle = {
    id,
    write: () => {},
    resize: () => {},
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
  return rec;
}

function makeFakeSocket(): TerminalSocketLike & {
  sent: string[];
  closeCalls: Array<{ code?: number; reason?: string }>;
  triggerClose: () => void;
} {
  const closeListeners = new Set<() => void>();
  const sent: string[] = [];
  const closeCalls: Array<{ code?: number; reason?: string }> = [];
  const sock = {
    readyState: 1,
    sent,
    closeCalls,
    send: (data: string) => {
      sent.push(data);
    },
    close: (code?: number, reason?: string) => {
      sock.readyState = 3;
      closeCalls.push({ code, reason });
      for (const fn of closeListeners) fn();
    },
    on: (event: string, listener: (...args: unknown[]) => void) => {
      if (event === "close") closeListeners.add(listener as () => void);
    },
    triggerClose: () => {
      sock.readyState = 3;
      for (const fn of closeListeners) fn();
    }
  };
  return sock;
}

describe("harness-server PTY limits/TTL/races, drain guards, and SSE Last-Event-ID (#675)", () => {
  it("enforces per-session/global PTY caps, detached idle TTL, and cancels pendingSpawns + session ephemeralPtys in closeSession", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "th-pty-mgr-675-"));
    const driver = createLocalDriver({
      workspaceRoot: tmpDir,
      dbPath: ":memory:",
      enableBrowser: false
    });
    cleanups.push(async () => {
      await driver.close();
      await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    });

    const spawned: FakePtyRecord[] = [];
    let spawnDelayGate: Promise<void> | null = null;
    driver.shell.spawnPty = async () => {
      if (spawnDelayGate) {
        await spawnDelayGate;
      }
      const rec = makeFakePty(`pty_${spawned.length + 1}`);
      spawned.push(rec);
      return rec.handle;
    };

    const now = new Date().toISOString();
    const sessA = await driver.persistence.sessions.create({
      id: "sess_pty_a",
      title: "PTY A",
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: tmpDir,
      lastSeq: 0,
      createdAt: now,
      updatedAt: now
    });
    const sessB = await driver.persistence.sessions.create({
      id: "sess_pty_b",
      title: "PTY B",
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: tmpDir,
      lastSeq: 0,
      createdAt: now,
      updatedAt: now
    });

    const manager = new PtyManager({
      driver,
      maxPtysPerSession: 2,
      maxTotalPtys: 3,
      detachedIdleTtlMs: 90
    });

    // 1. 单会话上限 2、全局上限 3
    await manager.createOrReuse({ sessionId: sessA.id, terminalId: "t1" });
    await manager.createOrReuse({ sessionId: sessA.id, terminalId: "t2" });
    await expect(
      manager.createOrReuse({ sessionId: sessA.id, terminalId: "t3" })
    ).rejects.toThrow(/当前会话终端数量已达上限/);

    await manager.createOrReuse({ sessionId: sessB.id, terminalId: "b1" });
    await expect(
      manager.createOrReuse({ sessionId: sessB.id, terminalId: "b2" })
    ).rejects.toThrow(/全局终端数量已达上限/);

    // 2. 断连空闲 TTL 自动回收无人挂载的命名 PTY
    await new Promise((r) => setTimeout(r, 150));
    expect(manager.getActiveCount()).toBe(0);
    expect(spawned.every((item) => item.killed)).toBe(true);

    // 3. closeSession 取消并回滚在途 pendingSpawns（后续 resolve 时立即 kill 不落盘）
    let releaseDelayedSpawn!: () => void;
    spawnDelayGate = new Promise<void>((r) => {
      releaseDelayedSpawn = r;
    });
    const pendingCreate = manager.createOrReuse({ sessionId: sessA.id, terminalId: "t_inflight" });
    await new Promise((r) => setTimeout(r, 20));
    manager.closeSession(sessA.id);
    releaseDelayedSpawn();
    spawnDelayGate = null;

    await expect(pendingCreate).rejects.toThrow(/已取消/);
    expect(manager.list(sessA.id)).toEqual([]);
    const lateSpawned = spawned[spawned.length - 1]!;
    expect(lateSpawned.killed).toBe(true);

    // 4. closeSession 按 sessionId 回收 ephemeralPtys，且不误伤其他会话的 ephemeralPty
    const sockA = makeFakeSocket();
    const sockB = makeFakeSocket();
    await manager.attachEphemeral(sessA.id, sockA);
    const ephA = spawned[spawned.length - 1]!;
    await manager.attachEphemeral(sessB.id, sockB);
    const ephB = spawned[spawned.length - 1]!;

    expect(manager.getActiveCount()).toBe(2);
    const closedCount = manager.closeSession(sessA.id);
    expect(closedCount).toBe(1);
    expect(ephA.killed).toBe(true);
    expect(sockA.readyState).toBe(3);
    expect(ephB.killed).toBe(false);
    expect(manager.getActiveCount()).toBe(1);

    manager.closeAll();
    expect(ephB.killed).toBe(true);
  });

  it("prevents stale revertIfBusy drain from overriding irreversible drain, waits for activeBotHttpRequests, and blocks /ws/terminal, /upload & mutating RPCs with 503", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "th-drain-675-"));
    const driver = createLocalDriver({
      workspaceRoot: tmpDir,
      dbPath: ":memory:",
      enableBrowser: false
    });

    let enteredSlowTurn = false;
    let releaseSlowTurn!: () => void;
    const slowTurnGate = new Promise<void>((r) => {
      releaseSlowTurn = r;
    });
    const baseMock = new DeterministicMockChatModel({ modelName: "slow-drain-mock" });
    class ControlledMockModel extends DeterministicMockChatModel {
      override bindTools() {
        return this;
      }
      override async *_streamResponseChunks(
        messages: Parameters<DeterministicMockChatModel["_streamResponseChunks"]>[0],
        options: Parameters<DeterministicMockChatModel["_streamResponseChunks"]>[1],
        runManager?: Parameters<DeterministicMockChatModel["_streamResponseChunks"]>[2]
      ) {
        enteredSlowTurn = true;
        await slowTurnGate;
        yield* baseMock._streamResponseChunks(messages, options, runManager);
      }
    }

    const engine = new HarnessEngine({
      driver,
      modelFactoryOptions: {
        mockModelFactory: () => new ControlledMockModel({ modelName: "slow-drain-mock" })
      }
    });
    const internalToken = "drain-race-secret-675";
    const server = await createHarnessServer({
      driver,
      engine,
      internalToken,
      allowLocalCustomProviders: true
    });
    cleanups.push(async () => {
      releaseSlowTurn();
      await server.close();
      await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    });

    await engine.updateSettings({
      providers: [{ id: "p1", name: "Mock", type: "mock", enabled: true }],
      models: [
        {
          id: "m1",
          providerId: "p1",
          provider: "mock",
          model: "slow-drain-mock",
          label: "Slow Drain Mock",
          enabled: true,
          reasoningEffort: "off",
          contextWindowTokens: 128000,
          maxOutputTokens: 4096,
          temperature: 0,
          fallbackModels: []
        }
      ],
      activeModelId: "m1"
    });

    const baseUrl = await server.listen(0, "127.0.0.1");
    const wsBase = baseUrl.replace("http://", "ws://");
    const authHeaders = {
      "Content-Type": "application/json",
      "x-harness-internal-token": internalToken
    };

    const sess = await engine.createSession({ title: "Drain Guard Session", modelId: "m1" });
    await engine.sendMessage({ sessionId: sess.id, content: "long running turn" });
    for (let i = 0; i < 40 && !enteredSlowTurn; i += 1) {
      await new Promise((r) => setTimeout(r, 20));
    }

    // 1. 并发：先发起 revertIfBusy=true 的长等待排空，期间滚动升级发起 revertIfBusy=false 的不可逆排空
    const reversibleDrainPromise = fetch(`${baseUrl}/internal/drain`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ waitMs: 250, revertIfBusy: true })
    }).then((r) => r.json() as Promise<{ drained: boolean; status: { draining: boolean } }>);

    await new Promise((r) => setTimeout(r, 50));
    const irreversibleDrain = (await fetch(`${baseUrl}/internal/drain`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ waitMs: 0, revertIfBusy: false })
    }).then((r) => r.json())) as { drained: boolean; status: { draining: boolean } };
    expect(irreversibleDrain.drained).toBe(false);
    expect(irreversibleDrain.status.draining).toBe(true);

    // 旧 revertIfBusy=true 超时返回后，绝对不能把 draining 撤销回 false！
    const reversibleDrainRes = await reversibleDrainPromise;
    expect(reversibleDrainRes.drained).toBe(false);
    expect(reversibleDrainRes.status.draining).toBe(true);
    expect(server.getRuntimeStatus().draining).toBe(true);

    // 2. draining 期间：/upload、/ws/terminal/* 及全部遗漏变更 RPC 均返回 503 SANDBOX_DRAINING
    const uploadRes = await fetch(`${baseUrl}/upload`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        name: "note.txt",
        contentBase64: Buffer.from("hello").toString("base64")
      })
    });
    expect(uploadRes.status).toBe(503);
    expect(((await uploadRes.json()) as { code?: string }).code).toBe("SANDBOX_DRAINING");

    const wsTerminalStatus = await new Promise<number | undefined>((resolve) => {
      const ws = new WebSocket(`${wsBase}/ws/terminal/${sess.id}`, {
        headers: { "x-harness-internal-token": internalToken }
      });
      ws.on("unexpected-response", (_req, res) => resolve(res.statusCode));
      ws.on("open", () => {
        ws.close();
        resolve(200);
      });
      ws.on("error", () => {});
    });
    expect(wsTerminalStatus).toBe(503);

    const wsNamedTerminalStatus = await new Promise<number | undefined>((resolve) => {
      const ws = new WebSocket(`${wsBase}/ws/terminal/${sess.id}/term_1`, {
        headers: { "x-harness-internal-token": internalToken }
      });
      ws.on("unexpected-response", (_req, res) => resolve(res.statusCode));
      ws.on("open", () => {
        ws.close();
        resolve(200);
      });
      ws.on("error", () => {});
    });
    expect(wsNamedTerminalStatus).toBe(503);

    const blockedMutatingRpcs = [
      "session.submitDiffComments",
      "session.sideChat",
      "session.create",
      "session.fork",
      "session.rewind",
      "session.compact",
      "skills.write",
      "skills.import",
      "memories.write",
      "workspace.checkoutBranch"
    ];
    for (const method of blockedMutatingRpcs) {
      const res = await fetch(`${baseUrl}/rpc`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ jsonrpc: "2.0", id: method, method, params: {} })
      });
      expect(res.status, `RPC ${method} should return 503 while draining`).toBe(503);
      const body = (await res.json()) as { error?: { data?: { code?: string } } };
      expect(body.error?.data?.code).toBe("SANDBOX_DRAINING");
    }

    // 放行慢回合并取消 drain，测试 waitForIdle 等待 activeBotHttpRequests
    releaseSlowTurn();
    expect(await engine.waitForIdle(5_000)).toBe(true);
    const cancelRes = await fetch(`${baseUrl}/internal/drain/cancel`, {
      method: "POST",
      headers: authHeaders,
      body: "{}"
    });
    expect(cancelRes.status).toBe(200);
    expect(server.getRuntimeStatus().draining).toBe(false);

    // 3. 模拟在途 Bot HTTP 请求（不经 agent run），验证 drainServer waitMs 正确等待其完成
    let releaseBotHttp!: () => void;
    let enteredBotHttp!: () => void;
    const botHttpEntered = new Promise<void>((r) => {
      enteredBotHttp = r;
    });
    const botHttpGate = new Promise<void>((r) => {
      releaseBotHttp = r;
    });
    const host = engine.getSuperagentHost();
    const origDeliver = host.deliverToRouter.bind(host);
    host.deliverToRouter = (async () => {
      enteredBotHttp();
      await botHttpGate;
      return { accepted: true, status: "running" };
    }) as typeof host.deliverToRouter;

    try {
      const botReqPromise = fetch(`${baseUrl}/internal/superagent/router/deliver`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          botId: "bot_1",
          sessionId: "sa-router",
          messageId: "msg_bot_1",
          mode: "queue",
          text: "hello",
          callback: {
            baseUrl: "http://127.0.0.1:17721",
            token: "tok",
            botId: "bot_1",
            botName: "Bot 1"
          }
        })
      });
      await botHttpEntered;
      expect(server.getRuntimeStatus().activeBotInvocations).toBe(1);

      const drainWaitingBot = server.drain({ waitMs: 2_000, revertIfBusy: true });
      await new Promise((r) => setTimeout(r, 80));
      releaseBotHttp();

      const [drainRes, botHttpRes] = await Promise.all([drainWaitingBot, botReqPromise]);
      expect(botHttpRes.status).toBe(200);
      expect(drainRes.drained).toBe(true);
      expect(drainRes.status.activeBotInvocations).toBe(0);
    } finally {
      host.deliverToRouter = origDeliver;
    }
  }, 15_000);

  it("honors max(query.afterSeq, Last-Event-ID) on SSE and cleans up stream on readAfter failure", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "th-sse-675-"));
    const driver = createLocalDriver({
      workspaceRoot: tmpDir,
      dbPath: ":memory:",
      enableBrowser: false
    });
    const server = await createHarnessServer({ driver });
    cleanups.push(async () => {
      await server.close();
      await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    });

    const baseUrl = await server.listen(0, "127.0.0.1");
    const sess = await server.engine.createSession({ title: "SSE Cursor Test" });

    // 追加 4 条持久化事件（seq 1..4）
    for (let i = 1; i <= 4; i += 1) {
      await driver.persistence.events.append(sess.id, `run_${i}`, {
        type: "message.user",
        messageId: `msg_${i}`,
        content: `event-payload-${i}`,
        attachments: []
      });
    }

    // 1. ?afterSeq=0 且携带 Last-Event-ID: 2 -> 必须从 seq > 2 开始回放，不能重放 seq 1/2
    const ac = new AbortController();
    const sseRes = await fetch(`${baseUrl}/events/${sess.id}?afterSeq=0`, {
      headers: { "Last-Event-ID": "2" },
      signal: ac.signal
    });
    expect(sseRes.status).toBe(200);
    const reader = sseRes.body!.getReader();
    const decoder = new TextDecoder();
    let text = "";
    const deadline = Date.now() + 2_000;
    while (Date.now() < deadline && !text.includes("event-payload-4")) {
      const { value, done } = await reader.read();
      if (done) break;
      text += decoder.decode(value, { stream: true });
    }
    ac.abort();

    expect(text).not.toContain("event-payload-1");
    expect(text).not.toContain("event-payload-2");
    expect(text).toContain("event-payload-3");
    expect(text).toContain("event-payload-4");

    // 等待断连清理生效
    await new Promise((r) => setTimeout(r, 50));
    expect(server.getRuntimeStatus().activeSseStreams).toBe(0);

    // 2. readAfter 抛错时必须执行 cleanupSse() 与 reply.raw.end()，不能挂死或泄漏 activeSseStreams
    const origReadAfter = driver.persistence.events.readAfter.bind(driver.persistence.events);
    driver.persistence.events.readAfter = async () => {
      throw new Error("simulated sqlite read failure");
    };
    try {
      const errRes = await fetch(`${baseUrl}/events/${sess.id}?afterSeq=0`);
      expect(errRes.status).toBe(200);
      // 服务端应主动结束响应流，text() 会立刻返回空串而不是永久挂死
      const bodyText = await Promise.race([
        errRes.text(),
        new Promise<string>((_, reject) =>
          setTimeout(() => reject(new Error("SSE error stream hung without closing")), 2_000)
        )
      ]);
      expect(bodyText).toBe("");
      expect(server.getRuntimeStatus().activeSseStreams).toBe(0);
    } finally {
      driver.persistence.events.readAfter = origReadAfter;
    }
  }, 15_000);
});
