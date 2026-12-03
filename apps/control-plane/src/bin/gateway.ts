import { createControlPlaneServer } from "../server.js";

async function main() {
  const port = Number(process.env.CONTROL_PLANE_PORT ?? 17721);
  const host = process.env.CONTROL_PLANE_HOST ?? "0.0.0.0";
  const cp = await createControlPlaneServer();
  const address = await cp.listen(port, host);
  const status = cp.lifecycle.getStatus();
  console.log(
    `[control-plane] Gateway listening at ${address} (slot=${status.slot}, instance=${status.instanceId})`
  );

  const drainTimeoutMs = Math.max(
    0,
    Number(process.env.CONTROL_PLANE_DRAIN_TIMEOUT_MS ?? 600_000) || 600_000
  );
  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(
      `[control-plane] Received ${signal}, entering graceful drain (timeout=${drainTimeoutMs}ms)...`
    );
    try {
      await cp.gracefulShutdown({ drainTimeoutMs });
      console.log("[control-plane] Graceful shutdown completed.");
      process.exit(0);
    } catch (err) {
      console.error("[control-plane] Graceful shutdown failed:", err);
      process.exit(1);
    }
  };
  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
}

main().catch((err) => {
  console.error("[control-plane] Fatal error:", err);
  process.exit(1);
});
