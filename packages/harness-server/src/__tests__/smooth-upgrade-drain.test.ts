import { describe, expect, it } from "vitest";
import { createLocalDriver } from "@tracking-harness/driver-local";
import { DeterministicMockChatModel, HarnessEngine } from "@tracking-harness/harness-core";
import { createHarnessServer } from "../server.js";

describe("harness-server smooth upgrade & graceful drain", () => {
  it("exposes /internal/status & /internal/drain with atomic idle locking and busy protection", async () => {
    const driver = createLocalDriver({
      workspaceRoot: process.cwd(),
      dbPath: ":memory:",
      enableBrowser: false
    });

    let enteredSlowTurn = false;
    let releaseSlowTurn!: () => void;
    const slowTurnGate = new Promise<void>((resolve) => {
      releaseSlowTurn = resolve;
    });
    const baseMock = new DeterministicMockChatModel({ modelName: "slow-mock" });
    class ControlledSlowMockModel extends DeterministicMockChatModel {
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
        mockModelFactory: () => new ControlledSlowMockModel({ modelName: "slow-mock" })
      }
    });
    const internalToken = "sbx-drain-secret-token";
    const server = await createHarnessServer({
      driver,
      engine,
      internalToken,
      allowLocalCustomProviders: true
    });

    try {
      await engine.updateSettings({
        providers: [{ id: "p1", name: "Mock", type: "mock", enabled: true }],
        models: [
          {
            id: "m1",
            providerId: "p1",
            provider: "mock",
            model: "slow-mock",
            label: "Slow Mock",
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
      const authHeaders = {
        "Content-Type": "application/json",
        "x-harness-internal-token": internalToken
      };

      // 未携带内部 Token 拒绝访问 /internal/status
      const unauth = await fetch(`${baseUrl}/internal/status`);
      expect(unauth.status).toBe(401);

      // 初始空闲状态
      const idleStatus = (await fetch(`${baseUrl}/internal/status`, { headers: authHeaders }).then(
        (r) => r.json()
      )) as { busy: boolean; draining: boolean; busyReasons: string[] };
      expect(idleStatus.busy).toBe(false);
      expect(idleStatus.draining).toBe(false);

      // 发起一个正在工作中的慢对话任务
      const session = await engine.createSession({ title: "busy-agent", modelId: "m1" });
      await engine.sendMessage({ sessionId: session.id, content: "持续执行长任务" });

      const busyStatus = (await fetch(`${baseUrl}/internal/status`, { headers: authHeaders }).then(
        (r) => r.json()
      )) as { busy: boolean; draining: boolean; busyReasons: string[] };
      expect(busyStatus.busy).toBe(true);
      expect(busyStatus.busyReasons).toContain("agent_run");

      // 忙碌时请求 revertIfBusy=true 的原子排空：必须返回 drained=false 且不锁死沙箱
      const busyDrain = (await fetch(`${baseUrl}/internal/drain`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ waitMs: 0, revertIfBusy: true })
      }).then((r) => r.json())) as { drained: boolean; status: { draining: boolean } };
      expect(busyDrain.drained).toBe(false);
      expect(busyDrain.status.draining).toBe(false);

      // /health/ready 仍保持 200
      const readyWhileBusy = await fetch(`${baseUrl}/health/ready`);
      expect(readyWhileBusy.status).toBe(200);

      // 放行慢任务，等待任务完成
      for (let i = 0; i < 40 && !enteredSlowTurn; i += 1) {
        await new Promise((r) => setTimeout(r, 25));
      }
      releaseSlowTurn();
      expect(await engine.waitForIdle(5_000)).toBe(true);

      // 任务结束后进入空闲：原子 drain 成功锁定，/health/ready 变 503
      const idleDrain = (await fetch(`${baseUrl}/internal/drain`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ waitMs: 0, revertIfBusy: true })
      }).then((r) => r.json())) as { drained: boolean; status: { draining: boolean } };
      expect(idleDrain.drained).toBe(true);
      expect(idleDrain.status.draining).toBe(true);

      const readyDraining = await fetch(`${baseUrl}/health/ready`);
      expect(readyDraining.status).toBe(503);

      // draining 期间拒绝新的 session.send 与 bot-invoke，返回 503 SANDBOX_DRAINING
      const rejectedSend = await fetch(`${baseUrl}/rpc`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "session.send",
          params: { sessionId: session.id, content: "新消息" }
        })
      });
      expect(rejectedSend.status).toBe(503);
      const sendErr = (await rejectedSend.json()) as {
        error: { data: { code: string } };
      };
      expect(sendErr.error.data.code).toBe("SANDBOX_DRAINING");

      const rejectedRouter = await fetch(`${baseUrl}/internal/superagent/router/deliver`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({})
      });
      expect(rejectedRouter.status).toBe(503);

      const rejectedWorker = await fetch(`${baseUrl}/internal/superagent/worker/launch`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({})
      });
      expect(rejectedWorker.status).toBe(503);

      // 但只读查询仍被允许
      const listOk = await fetch(`${baseUrl}/rpc`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "session.list",
          params: {}
        })
      });
      expect(listOk.status).toBe(200);
    } finally {
      await server.close();
    }
  }, 15_000);
});
