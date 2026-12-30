import type { FastifyInstance } from "fastify";
import type { HarnessEventEnvelope } from "@tracking-harness/protocol";
import { dispatchJsonRpc } from "../rpc-dispatcher.js";
import {
  DRAIN_BLOCKED_RPC_METHODS,
  NON_ACTIVITY_RPC_METHODS,
  parseClientContext,
  type HarnessApiContext
} from "./context.js";

export function registerWsRoutes(app: FastifyInstance, ctx: HarnessApiContext): void {
  const {
    driver,
    engine,
    ptyManager,
    isDraining,
    touchServerActivity,
    incrementWsConnections,
    decrementWsConnections
  } = ctx;

  app.get("/ws", { websocket: true }, (socket, req) => {
    const subscriptions = new Map<string, () => void>();
    const wsClientContext = parseClientContext(req.headers as Record<string, unknown>);
    let socketClosed = false;
    incrementWsConnections();

    socket.on("message", async (raw) => {
      try {
        const msg = JSON.parse(raw.toString()) as Record<string, unknown>;
        if (msg.type === "subscribe" && typeof msg.sessionId === "string") {
          const sessionId = msg.sessionId;
          const afterSeq = typeof msg.afterSeq === "number" ? msg.afterSeq : 0;

          subscriptions.get(sessionId)?.();

          let lastSentSeq = afterSeq;
          let replayDone = false;
          let subDisposed = false;
          const buffered: HarnessEventEnvelope[] = [];

          const rawUnsub = engine.subscribeSessionEvents(sessionId, (env) => {
            if (subDisposed || socketClosed) return;
            if (!replayDone) {
              buffered.push(env);
              return;
            }
            if (env.seq <= lastSentSeq) return;
            lastSentSeq = env.seq;
            if (socket.readyState === 1) {
              socket.send(JSON.stringify({ type: "event", envelope: env }));
            }
          });
          const cleanupSub = () => {
            if (subDisposed) return;
            subDisposed = true;
            buffered.length = 0;
            if (subscriptions.get(sessionId) === cleanupSub) {
              subscriptions.delete(sessionId);
            }
            rawUnsub();
          };
          subscriptions.set(sessionId, cleanupSub);

          let missed: HarnessEventEnvelope[];
          try {
            missed = await driver.persistence.events.readAfter(sessionId, afterSeq);
          } catch (err) {
            cleanupSub();
            if (!socketClosed && socket.readyState === 1) {
              socket.send(
                JSON.stringify({
                  type: "error",
                  sessionId,
                  message: err instanceof Error ? err.message : String(err)
                })
              );
            }
            return;
          }
          if (subDisposed || socketClosed) {
            cleanupSub();
            return;
          }
          for (const env of missed) {
            if (env.seq <= lastSentSeq) continue;
            lastSentSeq = env.seq;
            if (socket.readyState === 1) {
              socket.send(JSON.stringify({ type: "event", envelope: { ...env, replay: true } }));
            }
          }
          for (const env of buffered) {
            if (env.seq <= lastSentSeq) continue;
            lastSentSeq = env.seq;
            if (socket.readyState === 1) {
              socket.send(JSON.stringify({ type: "event", envelope: env }));
            }
          }
          buffered.length = 0;
          replayDone = true;

          if (socket.readyState === 1) {
            socket.send(JSON.stringify({ type: "subscribed", sessionId, lastSeq: lastSentSeq }));
          }
          return;
        }

        if (msg.type === "unsubscribe" && typeof msg.sessionId === "string") {
          subscriptions.get(msg.sessionId)?.();
          subscriptions.delete(msg.sessionId);
          return;
        }

        // 否则将其视为 JSON-RPC 2.0 帧
        if (
          isDraining() &&
          typeof msg.method === "string" &&
          DRAIN_BLOCKED_RPC_METHODS.has(msg.method)
        ) {
          socket.send(
            JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id ?? null,
              error: {
                code: -32053,
                message: "沙箱正在平滑升级，请稍候。",
                data: { code: "SANDBOX_DRAINING" }
              }
            })
          );
          return;
        }
        if (typeof msg.method === "string" && !NON_ACTIVITY_RPC_METHODS.has(msg.method)) {
          touchServerActivity();
        }
        const rpcRes = await dispatchJsonRpc(msg, {
          engine,
          driver,
          ptyManager,
          clientContext: wsClientContext
        });
        socket.send(JSON.stringify(rpcRes));
      } catch (err) {
        if (!socketClosed && socket.readyState === 1) {
          socket.send(
            JSON.stringify({
              type: "error",
              message: err instanceof Error ? err.message : String(err)
            })
          );
        }
      }
    });

    socket.on("close", () => {
      if (!socketClosed) {
        socketClosed = true;
        decrementWsConnections();
      }
      for (const unsub of subscriptions.values()) {
        unsub();
      }
      subscriptions.clear();
    });
  });
}
