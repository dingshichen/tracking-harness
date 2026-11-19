import type { IHarnessDriver } from "@tracking-harness/protocol";
import { PostgresRedisPersistenceDriver } from "./pg-redis-persistence.js";
import { SandboxPlaywrightGuiDriver } from "./playwright-gui-driver.js";
import { SandboxEnvMetadataDriver } from "./sandbox-env-driver.js";
import { SandboxShellDriver } from "./sandbox-shell-driver.js";
import { SandboxVolumeFsDriver } from "./volume-fs-driver.js";

export * from "./volume-fs-driver.js";
export * from "./sandbox-shell-driver.js";
export * from "./playwright-gui-driver.js";
export * from "./pg-redis-persistence.js";
export * from "./sandbox-env-driver.js";

export interface SandboxDriverOptions {
  sandboxId?: string;
  workspaceRoot?: string;
  dataDir?: string;
  postgresUrl?: string;
  redisUrl?: string;
  vncEndpoint?: string;
}

export function createSandboxDriver(options: SandboxDriverOptions = {}): IHarnessDriver {
  const sandboxId = options.sandboxId ?? process.env.SANDBOX_ID ?? "sandbox-default";
  const workspaceRoot = options.workspaceRoot ?? process.env.SANDBOX_WORKSPACE_DIR ?? "/workspace";
  const dataDir = options.dataDir ?? process.env.SANDBOX_DATA_DIR ?? "/data";
  const postgresUrl =
    options.postgresUrl ??
    process.env.POSTGRES_URL ??
    "postgresql://harness:harness@postgres:5432/tracking_harness";
  const redisUrl =
    options.redisUrl ?? process.env.REDIS_URL ?? "redis://redis:6379";

  const fs = new SandboxVolumeFsDriver(workspaceRoot);
  const shell = new SandboxShellDriver(workspaceRoot);
  const browser = new SandboxPlaywrightGuiDriver({
    profileDir: `${dataDir}/browser-profile`,
    vncEndpoint: options.vncEndpoint ?? process.env.SANDBOX_VNC_WS_URL ?? "ws://127.0.0.1:6080"
  });
  const persistence = new PostgresRedisPersistenceDriver({
    postgresUrl,
    redisUrl,
    lazyConnect: true
  });
  const env = new SandboxEnvMetadataDriver(sandboxId, dataDir);

  return {
    mode: "sandbox",
    fs,
    shell,
    browser,
    persistence,
    env,
    close: async () => {
      await browser.close();
      await persistence.close();
    }
  };
}
