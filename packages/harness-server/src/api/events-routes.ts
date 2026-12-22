import type { FastifyInstance } from "fastify";
import type { HarnessEventEnvelope } from "@tracking-harness/protocol";
import type { HarnessApiContext } from "./context.js";
import { isAllowedHarnessOrigin } from "./index.js";

function parseNonNegativeSeq(raw: unknown): number {
  if (typeof raw !== "string" && typeof raw !== "number") return 0;
  const trimmed = String(raw).trim();
  if (!trimmed) return 0;
  const parsed = Number(trimmed);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : 0;
}

export function registerEventsRoutes(app: FastifyInstance, ctx: HarnessApiContext): void {
  const { driver, engine, incrementSseStreams, decrementSseStreams } = ctx;

  app.get("/events/:sessionId", async (request, reply) => {
    const { sessionId } = request.params as { sessionId: string };
    const query = request.query as { afterSeq?: string };
    const lastEventIdHeader = request.headers["last-event-id"];
    const queryAfterSeq = parseNonNegativeSeq(query.afterSeq);
    const lastEventId = parseNonNegativeSeq(
      Array.isArray(lastEventIdHeader) ? lastEventIdHeader[0] : lastEventIdHeader
    );
    const afterSeq = Math.max(0, queryAfterSeq, lastEventId);

    const reqOrigin = typeof request.headers.origin === "string" ? request.headers.origin : undefined;
    const corsHeaders: Record<string, string> =
      reqOrigin && isAllowedHarnessOrigin(reqOrigin)
        ? { "Access-Control-Allow-Origin": reqOrigin, Vary: "Origin" }
        : {};

    request.raw.socket?.setNoDelay?.(true);
    reply.raw.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache, no-transform",
      "X-Accel-Buffering": "no",
      Connection: "keep-alive",
      ...corsHeaders
    });
    reply.raw.flushHeaders?.();

    let lastSentSeq = afterSeq;
    let replayDone = false;
    let disposed = false;
    const buffered: HarnessEventEnvelope[] = [];
    incrementSseStreams();

    const cleanupSse = () => {
      if (disposed) return;
      disposed = true;
      decrementSseStreams();
      clearInterval(heartbeat);
      unsubscribe();
    };

    const writeEnvelope = (env: { seq: number; replay?: boolean }, isReplay = false) => {
      if (disposed || reply.raw.destroyed || reply.raw.writableEnded) {
        cleanupSse();
        return;
      }
      const payload = isReplay ? { ...env, replay: true } : env;
      try {
        reply.raw.write(`id: ${env.seq}\n`);
        reply.raw.write(`event: harness\n`);
        reply.raw.write(`data: ${JSON.stringify(payload)}\n\n`);
      } catch {
        cleanupSse();
      }
    };

    const unsubscribe = engine.subscribeSessionEvents(sessionId, (env) => {
      if (disposed) return;
      if (!replayDone) {
        buffered.push(env);
        return;
      }
      if (env.seq <= lastSentSeq) return;
      lastSentSeq = env.seq;
      writeEnvelope(env, false);
    });

    const heartbeat = setInterval(() => {
      if (disposed || reply.raw.destroyed || reply.raw.writableEnded) {
        cleanupSse();
        return;
      }
      try {
        reply.raw.write(`: heartbeat\n\n`);
      } catch {
        cleanupSse();
      }
    }, 15_000);
    heartbeat.unref?.();

    request.raw.on("close", cleanupSse);

    try {
      const missed = await driver.persistence.events.readAfter(sessionId, afterSeq);
      if (disposed) {
        return reply;
      }
      for (const env of missed) {
        if (env.seq <= lastSentSeq) continue;
        writeEnvelope(env, true);
        lastSentSeq = env.seq;
      }
      for (const env of buffered) {
        if (env.seq <= lastSentSeq) continue;
        writeEnvelope(env, false);
        lastSentSeq = env.seq;
      }
      buffered.length = 0;
      replayDone = true;
    } catch {
      cleanupSse();
      if (!reply.raw.writableEnded) {
        reply.raw.end();
      }
    }

    return reply;
  });
}
