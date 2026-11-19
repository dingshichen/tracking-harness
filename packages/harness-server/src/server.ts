import path from "node:path";
import cors from "@fastify/cors";
import websocket from "@fastify/websocket";
import Fastify, { type FastifyInstance } from "fastify";
import type { AttachmentRef, IHarnessDriver } from "@tracking-harness/protocol";
import { createId, HarnessEngine } from "@tracking-harness/harness-core";
import { dispatchJsonRpc } from "./rpc-dispatcher.js";

export interface HarnessServerOptions {
  driver: IHarnessDriver;
  engine?: HarnessEngine;
  envLookup?: (key: string) => string | undefined;
}

export interface HarnessServerInstance {
  app: FastifyInstance;
  engine: HarnessEngine;
  driver: IHarnessDriver;
  listen: (port?: number, host?: string) => Promise<string>;
  close: () => Promise<void>;
}

export async function createHarnessServer(
  options: HarnessServerOptions
): Promise<HarnessServerInstance> {
  const { driver } = options;
  const engine =
    options.engine ??
    new HarnessEngine({
      driver,
      modelFactoryOptions: {
        envLookup: options.envLookup ?? ((k) => process.env[k])
      }
    });

  const app = Fastify({ logger: false, bodyLimit: 16 * 1024 * 1024 });
  await app.register(cors, { origin: true });
  await app.register(websocket);

  app.get("/health", async () => ({
    ok: true,
    mode: driver.mode,
    workspaceRoot: driver.fs.getRootPath(),
    takeoverCapable: Boolean(driver.browser?.isGuiCapable),
    vncEndpoint: driver.browser?.getVncEndpoint()
  }));

  app.post("/rpc", async (request) => {
    return dispatchJsonRpc(request.body, { engine, driver });
  });

  app.post("/upload", async (request, reply) => {
    const body = request.body as
      | { name?: string; contentBase64?: string; mimeType?: string }
      | undefined;
    if (!body?.name || typeof body.contentBase64 !== "string") {
      return reply.status(400).send({ error: "Expected { name, contentBase64 }" });
    }
    const safeName = path.basename(body.name).replace(/[^a-zA-Z0-9._-]/g, "_");
    const relPath = `/.tracking-harness/uploads/${Date.now()}_${safeName}`;
    const decoded = Buffer.from(body.contentBase64, "base64");
    const isText = (body.mimeType ?? "").startsWith("text/") || /\.(md|txt|json|ts|tsx|js|py)$/i.test(safeName);
    await driver.fs.write(
      relPath,
      isText ? decoded.toString("utf8") : `[base64:${body.mimeType ?? "application/octet-stream"}]\n${body.contentBase64}`
    );

    const attachment: AttachmentRef = {
      id: createId("att"),
      kind: (body.mimeType ?? "").startsWith("image/") ? "image" : "file",
      name: safeName,
      path: relPath,
      mimeType: body.mimeType,
      sizeBytes: decoded.byteLength
    };
    return attachment;
  });

  app.get("/events/:sessionId", async (request, reply) => {
    const { sessionId } = request.params as { sessionId: string };
    const query = request.query as { afterSeq?: string };
    const lastEventIdHeader = request.headers["last-event-id"];
    const afterSeq = Number(
      query.afterSeq ?? (typeof lastEventIdHeader === "string" ? lastEventIdHeader : "0")
    ) || 0;

    reply.raw.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "Access-Control-Allow-Origin": "*"
    });

    const writeEnvelope = (env: { seq: number; replay?: boolean }, isReplay = false) => {
      const payload = isReplay ? { ...env, replay: true } : env;
      reply.raw.write(`id: ${env.seq}\n`);
      reply.raw.write(`event: harness\n`);
      reply.raw.write(`data: ${JSON.stringify(payload)}\n\n`);
    };

    let lastSentSeq = afterSeq;
    const missed = await driver.persistence.events.readAfter(sessionId, afterSeq);
    for (const env of missed) {
      writeEnvelope(env, true);
      lastSentSeq = Math.max(lastSentSeq, env.seq);
    }

    const unsubscribe = engine.subscribeSessionEvents(sessionId, (env) => {
      if (env.seq <= lastSentSeq) return;
      lastSentSeq = env.seq;
      writeEnvelope(env, false);
    });

    const heartbeat = setInterval(() => {
      reply.raw.write(`: heartbeat\n\n`);
    }, 15_000);

    request.raw.on("close", () => {
      clearInterval(heartbeat);
      unsubscribe();
    });

    return reply;
  });

  app.get("/ws", { websocket: true }, (socket) => {
    const subscriptions = new Map<string, () => void>();

    socket.on("message", async (raw) => {
      try {
        const msg = JSON.parse(raw.toString()) as Record<string, unknown>;
        if (msg.type === "subscribe" && typeof msg.sessionId === "string") {
          const sessionId = msg.sessionId;
          const afterSeq = typeof msg.afterSeq === "number" ? msg.afterSeq : 0;

          subscriptions.get(sessionId)?.();

          let lastSentSeq = afterSeq;
          const missed = await driver.persistence.events.readAfter(sessionId, afterSeq);
          for (const env of missed) {
            lastSentSeq = Math.max(lastSentSeq, env.seq);
            socket.send(JSON.stringify({ type: "event", envelope: { ...env, replay: true } }));
          }

          const unsub = engine.subscribeSessionEvents(sessionId, (env) => {
            if (env.seq <= lastSentSeq) return;
            lastSentSeq = env.seq;
            if (socket.readyState === 1) {
              socket.send(JSON.stringify({ type: "event", envelope: env }));
            }
          });
          subscriptions.set(sessionId, unsub);
          socket.send(JSON.stringify({ type: "subscribed", sessionId, lastSeq: lastSentSeq }));
          return;
        }

        if (msg.type === "unsubscribe" && typeof msg.sessionId === "string") {
          subscriptions.get(msg.sessionId)?.();
          subscriptions.delete(msg.sessionId);
          return;
        }

        // Otherwise treat as JSON-RPC 2.0 frame
        const rpcRes = await dispatchJsonRpc(msg, { engine, driver });
        socket.send(JSON.stringify(rpcRes));
      } catch (err) {
        socket.send(
          JSON.stringify({
            type: "error",
            message: err instanceof Error ? err.message : String(err)
          })
        );
      }
    });

    socket.on("close", () => {
      for (const unsub of subscriptions.values()) {
        unsub();
      }
      subscriptions.clear();
    });
  });

  app.get("/ws/terminal/:sessionId", { websocket: true }, async (socket, req) => {
    const { sessionId } = req.params as { sessionId: string };
    const session = await driver.persistence.sessions.get(sessionId).catch(() => null);
    const cwd = session?.workspaceRoot ?? driver.fs.getRootPath();

    if (!driver.shell.spawnPty) {
      socket.send("Interactive PTY not supported by current shell driver.\r\n");
      socket.close();
      return;
    }

    const pty = await driver.shell.spawnPty({ cwd });
    const unsubData = pty.onData((chunk) => {
      if (socket.readyState === 1) {
        socket.send(chunk);
      }
    });
    const unsubExit = pty.onExit(() => {
      if (socket.readyState === 1) socket.close();
    });

    socket.on("message", (raw) => {
      const text = raw.toString();
      try {
        const parsed = JSON.parse(text) as { type?: string; data?: string; cols?: number; rows?: number };
        if (parsed.type === "resize" && parsed.cols && parsed.rows) {
          pty.resize(parsed.cols, parsed.rows);
          return;
        }
        if (parsed.type === "input" && typeof parsed.data === "string") {
          pty.write(parsed.data);
          return;
        }
      } catch {
        // Plain terminal input
      }
      pty.write(text);
    });

    socket.on("close", () => {
      unsubData();
      unsubExit();
      pty.kill();
    });
  });

  return {
    app,
    engine,
    driver,
    listen: async (port = 14310, host = "127.0.0.1") => {
      return app.listen({ port, host });
    },
    close: async () => {
      await app.close();
      await driver.close();
    }
  };
}
