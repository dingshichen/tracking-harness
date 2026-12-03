import path from "node:path";
import type { IHarnessDriver } from "@tracking-harness/protocol";
import { SqlitePersistenceDriver } from "@tracking-harness/driver-local";
import { SandboxPlaywrightGuiDriver } from "./playwright-gui-driver.js";
import { SandboxEnvMetadataDriver } from "./sandbox-env-driver.js";
import { SandboxShellDriver } from "./sandbox-shell-driver.js";
import { SandboxVolumeFsDriver } from "./volume-fs-driver.js";

export * from "./volume-fs-driver.js";
export * from "./sandbox-shell-driver.js";
export * from "./playwright-gui-driver.js";
export * from "./sandbox-env-driver.js";

export interface SandboxDriverOptions {
  sandboxId?: string;
  workspaceRoot?: string;
  dataDir?: string;
  dbPath?: string;
  homeDir?: string;
  vncEndpoint?: string;
  enableDesktop?: boolean;
}

/**
 * 构建云端沙箱驱动，所有会话/事件/检查点持久化至工作区独占卷 /data/harness.db，
 * 不向沙箱注入任何中心 PostgreSQL 或 Redis 凭据。
 * @author ding.shichen
 */
export function createSandboxDriver(options: SandboxDriverOptions = {}): IHarnessDriver {
  const sandboxId = options.sandboxId ?? process.env.SANDBOX_ID ?? "sandbox-default";
  const workspaceRoot = options.workspaceRoot ?? process.env.SANDBOX_WORKSPACE_DIR ?? "/workspace";
  const dataDir = options.dataDir ?? process.env.SANDBOX_DATA_DIR ?? "/data";
  const dbPath =
    options.dbPath ??
    process.env.SANDBOX_DB_PATH ??
    path.join(dataDir, "harness.db");
  const enableDesktop =
    options.enableDesktop ?? process.env.SANDBOX_ENABLE_DESKTOP !== "false";

  const fs = new SandboxVolumeFsDriver(workspaceRoot);
  const shell = new SandboxShellDriver(workspaceRoot);
  const browser = enableDesktop
    ? new SandboxPlaywrightGuiDriver({
        profileDir: path.join(dataDir, "browser-profile"),
        vncEndpoint:
          options.vncEndpoint ?? process.env.SANDBOX_VNC_WS_URL ?? "ws://127.0.0.1:6080"
      })
    : undefined;
  const persistence = new SqlitePersistenceDriver(dbPath);
  const env = new SandboxEnvMetadataDriver(
    sandboxId,
    dataDir,
    dbPath,
    options.homeDir,
    enableDesktop
  );

  return {
    mode: "sandbox",
    fs,
    shell,
    browser,
    persistence,
    env,
    close: async () => {
      if (browser) {
        await browser.close();
      }
      await persistence.close();
    }
  };
}
