import os from "node:os";
import path from "node:path";
import type { IHarnessDriver } from "@tracking-harness/protocol";
import { LocalPlaywrightBrowserDriver } from "./browser-driver.js";
import { LocalEnvMetadataDriver } from "./env-driver.js";
import { LocalFileSystemDriver } from "./fs-driver.js";
import { LocalShellDriver } from "./shell-driver.js";
import { SqlitePersistenceDriver } from "./sqlite-persistence.js";

export * from "./fs-driver.js";
export * from "./file-edit.js";
export * from "./file-read-guard.js";
export * from "./ripgrep.js";
export * from "./shell-driver.js";
export * from "./sqlite-checkpointer.js";
export * from "./sqlite-persistence.js";
export * from "./sqlite-project-repository.js";
export * from "./browser-driver.js";
export * from "./env-driver.js";
export * from "./git-worktree.js";
export * from "./memory-loader.js";
export * from "./session-plan-storage.js";
export * from "./skills-loader.js";
export * from "./storage-stats.js";
export * from "./workspace-mcp-loader.js";
export * from "./workspace-path.js";
export * from "./workspace-search.js";

export interface LocalDriverOptions {
  workspaceRoot?: string;
  dbPath?: string;
  dataDir?: string;
  homeDir?: string;
  enableBrowser?: boolean;
  headlessBrowser?: boolean;
  /** 覆盖宿主标识与运行环境模式（供中控 local-process 云端沙箱复用时标识云端身份）。 */
  hostLabel?: string;
  environmentMode?: "local" | "sandbox";
  sandboxId?: string;
}

export function createLocalDriver(options: LocalDriverOptions = {}): IHarnessDriver {
  const workspaceRoot = path.resolve(options.workspaceRoot ?? process.cwd());
  const effectiveHomeDir = options.homeDir ?? os.homedir();
  const dbPath =
    options.dbPath ??
    path.join(effectiveHomeDir, ".tracking-harness", "harness.db");
  const dataDir =
    options.dataDir ??
    (dbPath !== ":memory:" ? path.dirname(path.resolve(dbPath)) : undefined);

  const fs = new LocalFileSystemDriver(workspaceRoot);
  const shell = new LocalShellDriver(workspaceRoot);
  const persistence = new SqlitePersistenceDriver(dbPath);
  const env = new LocalEnvMetadataDriver(effectiveHomeDir, dbPath, dataDir, {
    hostLabel: options.hostLabel,
    mode: options.environmentMode,
    sandboxId: options.sandboxId
  });
  const browser =
    options.enableBrowser === false
      ? undefined
      : new LocalPlaywrightBrowserDriver(options.headlessBrowser ?? true);

  return {
    mode: "local",
    fs,
    shell,
    browser,
    persistence,
    env,
    close: async () => {
      await browser?.close();
      await persistence.close();
    }
  };
}
