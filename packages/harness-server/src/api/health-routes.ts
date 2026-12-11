import type { FastifyInstance } from "fastify";
import type { HarnessApiContext } from "./context.js";

export function registerHealthRoutes(app: FastifyInstance, ctx: HarnessApiContext): void {
  const { driver, engine, buildVersion, getRuntimeStatus, isDraining } = ctx;

  app.get("/health", async () => {
    const runtime = getRuntimeStatus();
    return {
      ok: true,
      mode: driver.mode,
      workspaceRoot: driver.fs.getRootPath(),
      takeoverCapable: Boolean(driver.browser?.isGuiCapable),
      vncEndpoint: driver.browser?.getVncEndpoint(),
      managed: Boolean(engine.getManagedContext()?.managed),
      draining: runtime.draining,
      busy: runtime.busy,
      ...(buildVersion ? { buildVersion } : {})
    };
  });

  app.get("/health/live", async () => ({
    ok: true,
    mode: driver.mode
  }));

  app.get("/health/ready", async (_request, reply) => {
    if (isDraining()) {
      return reply.status(503).send({
        ok: false,
        draining: true,
        code: "SANDBOX_DRAINING"
      });
    }
    return { ok: true, mode: driver.mode, draining: false };
  });
}
