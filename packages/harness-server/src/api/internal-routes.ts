import type { FastifyInstance } from "fastify";
import { ManagedRuntimeContextSchema } from "@tracking-harness/protocol";
import type { SandboxDrainOptions } from "../server.js";
import type { HarnessApiContext } from "./context.js";

export function registerInternalRoutes(app: FastifyInstance, ctx: HarnessApiContext): void {
  const { engine, getRuntimeStatus, setDraining, drainServer, requestShutdown } = ctx;

  app.get("/internal/status", async () => getRuntimeStatus());

  app.post("/internal/shutdown", async (request) => {
    const body = (request.body ?? {}) as { drainTimeoutMs?: unknown };
    const drainTimeoutMs =
      typeof body.drainTimeoutMs === "number" && Number.isFinite(body.drainTimeoutMs)
        ? Math.min(30_000, Math.max(0, Math.trunc(body.drainTimeoutMs)))
        : 2_000;
    setDraining(true);
    setImmediate(() => {
      requestShutdown?.({ drainTimeoutMs });
    });
    return { ok: true, shuttingDown: true };
  });

  app.post("/internal/drain", async (request) => {
    const body = (request.body ?? {}) as SandboxDrainOptions;
    return drainServer({
      waitMs: typeof body.waitMs === "number" ? body.waitMs : 0,
      revertIfBusy: Boolean(body.revertIfBusy),
      allowIdlePty: Boolean(body.allowIdlePty),
      allowPendingInterrupts: Boolean(body.allowPendingInterrupts)
    });
  });

  app.post("/internal/drain/cancel", async () => {
    setDraining(false);
    return { ok: true, status: getRuntimeStatus() };
  });

  app.post("/internal/runtime-context", async (request, reply) => {
    const parsed = ManagedRuntimeContextSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply
        .status(400)
        .send({ error: "Invalid runtime context", details: parsed.error.flatten() });
    }
    engine.setManagedContext(parsed.data);
    return { ok: true, managed: parsed.data.managed, modelCount: parsed.data.models.length };
  });
}
