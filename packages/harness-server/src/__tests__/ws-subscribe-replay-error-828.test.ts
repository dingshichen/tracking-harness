import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import WebSocket from "ws";
import { createLocalDriver } from "@tracking-harness/driver-local";
import type { HarnessEventEnvelope } from "@tracking-harness/protocol";
import { createHarnessServer } from "../index.js";
import { cleanups, registerServerCleanup } from "./helpers/harness-server-helpers.js";

registerServerCleanup();

interface WsFrame {
  type?: string;
  sessionId?: string;
  message?: string;
  lastSeq?: number;
  envelope?: HarnessEventEnvelope & { replay?: boolean };
}

function connectWs(url: string): Promise<{
  ws: WebSocket;
  frames: WsFrame[];
  waitForFrame: (predicate: (frame: WsFrame) => boolean, timeoutMs?: number) => Promise<WsFrame>;
  close: () => Promise<void>;
}> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const frames: WsFrame[] = [];
    const waiters: Array<{
      predicate: (frame: WsFrame) => boolean;
      resolve: (frame: WsFrame) => void;
    }> = [];

    ws.on("message", (raw) => {
      const parsed = JSON.parse(raw.toString()) as WsFrame;
      frames.push(parsed);
      for (let i = waiters.length - 1; i >= 0; i -= 1) {
        if (waiters[i]!.predicate(parsed)) {
          const [matched] = waiters.splice(i, 1);
          matched?.resolve(parsed);
        }
      }
    });

    const waitForFrame = (
      predicate: (frame: WsFrame) => boolean,
      timeoutMs = 3000
    ): Promise<WsFrame> => {
      const existing = frames.find(predicate);
      if (existing) return Promise.resolve(existing);
      return new Promise((res, rej) => {
        const timer = setTimeout(() => {
          rej(new Error(`Timed out waiting for WS frame. Received: ${JSON.stringify(frames)}`));
        }, timeoutMs);
        waiters.push({
          predicate,
          resolve: (frame) => {
            clearTimeout(timer);
            res(frame);
          }
        });
      });
    };

    const close = (): Promise<void> =>
      new Promise((res) => {
        if (ws.readyState === WebSocket.CLOSED) {
          res();
          return;
        }
        ws.once("close", () => res());
        ws.close();
      });

    ws.once("open", () => resolve({ ws, frames, waitForFrame, close }));
    ws.once("error", reject);
  });
}

describe("WebSocket 历史回放失败清理订阅与重订阅恢复 (#828)", () => {
  it("readAfter 抛错时立即释放监听与缓冲、错误帧关联 sessionId，并在重订阅后正常回放与接收实时事件", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "th-ws-replay-err-828-"));
    const driver = createLocalDriver({
      workspaceRoot: tmpDir,
      dbPath: ":memory:",
      enableBrowser: false
    });

    // 包装事件存储：第一次 readAfter 抛出临时错误，并统计 subscribe / unsubscribe 次数
    const originalReadAfter = driver.persistence.events.readAfter.bind(driver.persistence.events);
    const originalSubscribe = driver.persistence.events.subscribe.bind(driver.persistence.events);
    let readAfterCalls = 0;
    let subscribeCount = 0;
    let unsubscribeCount = 0;
    let activeListeners = 0;

    driver.persistence.events.readAfter = async (sessionId, afterSeq) => {
      readAfterCalls += 1;
      if (readAfterCalls === 1) {
        throw new Error("Simulated transient event log read failure");
      }
      return originalReadAfter(sessionId, afterSeq);
    };

    driver.persistence.events.subscribe = (sessionId, listener) => {
      subscribeCount += 1;
      activeListeners += 1;
      let disposed = false;
      const rawUnsub = originalSubscribe(sessionId, listener);
      return () => {
        if (disposed) return;
        disposed = true;
        unsubscribeCount += 1;
        activeListeners -= 1;
        rawUnsub();
      };
    };

    const server = await createHarnessServer({ driver });
    cleanups.push(async () => {
      await server.close();
      await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    });

    const url = await server.listen(0, "127.0.0.1");
    const wsUrl = `${url.replace(/^http/, "ws")}/ws`;
    const session = await server.engine.createSession({ title: "WS Replay Error Test" });

    // 先写入一条历史事件
    await driver.persistence.events.append(session.id, "run-hist", {
      type: "message.user",
      messageId: "m-hist-1",
      content: "第一条历史消息",
      attachments: []
    });

    const client = await connectWs(wsUrl);
    try {
      // 1. 首次订阅触发临时 readAfter 异常
      client.ws.send(JSON.stringify({ type: "subscribe", sessionId: session.id, afterSeq: 0 }));
      const errFrame = await client.waitForFrame((f) => f.type === "error");

      expect(errFrame.sessionId).toBe(session.id);
      expect(errFrame.message).toContain("Simulated transient event log read failure");
      // 关键断言：失败后无需等待断开连接，监听已立即注销
      expect(subscribeCount).toBe(1);
      expect(unsubscribeCount).toBe(1);
      expect(activeListeners).toBe(0);

      // 2. 保持同一连接打开并发布一条新事件：不应发送给失败的订阅，也不应留在未关闭的缓冲中
      const frameCountBeforePublish = client.frames.length;
      await driver.persistence.events.append(session.id, "run-mid", {
        type: "message.completed",
        messageId: "m-mid-2",
        content: "失败期间产生的新消息"
      });
      await new Promise((r) => setTimeout(r, 80));
      expect(client.frames.length).toBe(frameCountBeforePublish);
      expect(activeListeners).toBe(0);

      // 3. 在同一连接重新订阅：此时 readAfter 恢复正常，应回放全部 2 条历史并发送 subscribed
      client.ws.send(JSON.stringify({ type: "subscribe", sessionId: session.id, afterSeq: 0 }));
      const subFrame = await client.waitForFrame(
        (f) => f.type === "subscribed" && f.sessionId === session.id
      );
      expect(subFrame.lastSeq).toBe(2);
      expect(subscribeCount).toBe(2);
      expect(activeListeners).toBe(1);

      const replayedEvents = client.frames.filter((f) => f.type === "event" && f.envelope?.replay);
      expect(replayedEvents.map((f) => f.envelope?.seq)).toEqual([1, 2]);

      // 4. 再发布一条实时事件，客户端应立即收到非 replay 实时事件
      await driver.persistence.events.append(session.id, "run-live", {
        type: "message.user",
        messageId: "m-live-3",
        content: "重订阅后的实时消息",
        attachments: []
      });
      const liveFrame = await client.waitForFrame(
        (f) => f.type === "event" && f.envelope?.seq === 3
      );
      expect(liveFrame.envelope?.replay).toBeUndefined();
      expect(liveFrame.envelope?.event.type).toBe("message.user");
    } finally {
      await client.close();
    }

    // 等待服务端 close 回调完成，验证最终无残留监听
    await new Promise((r) => setTimeout(r, 50));
    expect(unsubscribeCount).toBe(2);
    expect(activeListeners).toBe(0);
  });
});
