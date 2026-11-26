import { createControlPlaneServer } from "../server.js";

async function main() {
  const port = Number(process.env.CONTROL_PLANE_PORT ?? 17721);
  const host = process.env.CONTROL_PLANE_HOST ?? "0.0.0.0";
  const cp = await createControlPlaneServer();
  const address = await cp.listen(port, host);
  console.log(`[control-plane] Gateway listening at ${address}`);

  const shutdown = async () => {
    await cp.close();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

main().catch((err) => {
  console.error("[control-plane] Fatal error:", err);
  process.exit(1);
});
