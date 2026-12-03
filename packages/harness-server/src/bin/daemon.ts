import path from "node:path";
import { createLocalDriver } from "@tracking-harness/driver-local";
import { createSandboxDriver } from "@tracking-harness/driver-sandbox";
import { createHarnessServer } from "../server.js";

function parseArg(flag: string, fallback: string): string {
  const idx = process.argv.indexOf(flag);
  if (idx >= 0 && process.argv[idx + 1]) {
    return process.argv[idx + 1]!;
  }
  return fallback;
}

async function main() {
  const port = Number(parseArg("--port", process.env.HARNESS_SERVER_PORT ?? "14310"));
  const host = parseArg("--host", process.env.HARNESS_SERVER_HOST ?? "127.0.0.1");
  const mode = parseArg("--mode", process.env.HARNESS_DRIVER_MODE ?? "local");
  const workspaceRoot = parseArg(
    "--workspace",
    mode === "sandbox" ? process.env.SANDBOX_WORKSPACE_DIR ?? "/workspace" : process.cwd()
  );
  const dataDir = process.env.SANDBOX_DATA_DIR ?? "/data";
  const dbPath = parseArg(
    "--db",
    mode === "sandbox"
      ? process.env.SANDBOX_DB_PATH ?? path.join(dataDir, "harness.db")
      : process.env.HARNESS_DB_PATH || `${workspaceRoot}/.tracking-harness/harness.db`
  );
  const internalToken = process.env.HARNESS_INTERNAL_TOKEN?.trim() || undefined;

  const driver =
    mode === "sandbox"
      ? createSandboxDriver({
          workspaceRoot,
          sandboxId: process.env.SANDBOX_ID ?? "sandbox-1",
          dataDir,
          dbPath,
          vncEndpoint: process.env.SANDBOX_VNC_WS_URL,
          enableDesktop: process.env.SANDBOX_ENABLE_DESKTOP !== "false"
        })
      : createLocalDriver({
          workspaceRoot,
          dbPath,
          enableBrowser: true,
          headlessBrowser: process.env.HARNESS_HEADLESS !== "false"
        });

  const server = await createHarnessServer({
    driver,
    internalToken,
    allowLocalCustomProviders: mode !== "sandbox"
  });
  const address = await server.listen(port, host);
  console.log(
    `[harness-server] Listening at ${address} (driver=${mode}, workspace=${workspaceRoot})`
  );

  const shutdown = async () => {
    await server.close();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

main().catch((err) => {
  console.error("[harness-server] Fatal error:", err);
  process.exit(1);
});
