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
          enableDesktop: process.env.SANDBOX_ENABLE_DESKTOP !== "false",
          browserMode: process.env.SANDBOX_BROWSER_MODE as "remote_pool" | "local_gui" | "disabled" | undefined,
          browserPoolControlUrl: process.env.BROWSER_POOL_CONTROL_URL ?? process.env.CONTROL_PLANE_INTERNAL_URL,
          internalToken
        })
      : createLocalDriver({
          workspaceRoot,
          dbPath,
          enableBrowser: true,
          headlessBrowser: process.env.HARNESS_HEADLESS !== "false"
        });

  const drainTimeoutMs = Math.max(
    0,
    Number(process.env.HARNESS_SHUTDOWN_DRAIN_TIMEOUT_MS ?? 300_000) || 300_000
  );
  const rawParentPid = Number(process.env.HARNESS_PARENT_PID ?? "");
  const parentPid =
    mode === "local" && Number.isInteger(rawParentPid) && rawParentPid > 1 && rawParentPid !== process.pid
      ? rawParentPid
      : null;
  let parentWatchTimer: ReturnType<typeof setInterval> | null = null;
  let shuttingDown = false;
  let serverRef: Awaited<ReturnType<typeof createHarnessServer>> | null = null;
  const shutdown = async (signal: string, overrideDrainTimeoutMs?: number) => {
    if (shuttingDown) return;
    shuttingDown = true;
    if (parentWatchTimer) {
      clearInterval(parentWatchTimer);
      parentWatchTimer = null;
    }
    const effectiveDrainTimeoutMs = overrideDrainTimeoutMs ?? drainTimeoutMs;
    console.log(
      `[harness-server] Received ${signal}, draining active agent work (timeout=${effectiveDrainTimeoutMs}ms)...`
    );
    try {
      await serverRef?.close({ drainTimeoutMs: effectiveDrainTimeoutMs });
      process.exit(0);
    } catch (err) {
      console.error("[harness-server] Error during graceful shutdown:", err);
      process.exit(1);
    }
  };

  const server = await createHarnessServer({
    driver,
    internalToken,
    allowLocalCustomProviders: mode !== "sandbox",
    onShutdownRequested: (opts) => shutdown("HTTP_INTERNAL_SHUTDOWN", opts?.drainTimeoutMs)
  });
  serverRef = server;
  const address = await server.listen(port, host);
  console.log(
    `[harness-server] Listening at ${address} (driver=${mode}, workspace=${workspaceRoot})`
  );

  // 桌面壳强退或覆盖更新时自动感知父进程退出并优雅停机，从源头避免遗留持有旧令牌的孤儿守护进程
  if (parentPid !== null) {
    parentWatchTimer = setInterval(() => {
      try {
        process.kill(parentPid, 0);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException | null)?.code;
        if (code === "ESRCH") {
          void shutdown("PARENT_EXITED", 1_500);
        }
      }
    }, 3_000);
    parentWatchTimer.unref?.();
  }

  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
}

main().catch((err) => {
  console.error("[harness-server] Fatal error:", err);
  process.exit(1);
});
