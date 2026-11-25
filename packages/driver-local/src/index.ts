import os from "node:os";
import path from "node:path";
import type { IHarnessDriver } from "@tracking-harness/protocol";
import { LocalPlaywrightBrowserDriver } from "./browser-driver.js";
import { LocalEnvMetadataDriver } from "./env-driver.js";
import { LocalFileSystemDriver } from "./fs-driver.js";
import { LocalShellDriver } from "./shell-driver.js";
import { SqlitePersistenceDriver } from "./sqlite-persistence.js";

export * from "./fs-driver.js";
export * from "./shell-driver.js";
export * from "./sqlite-persistence.js";
export * from "./browser-driver.js";
export * from "./env-driver.js";
export * from "./memory-loader.js";
export * from "./skills-loader.js";
export * from "./storage-stats.js";

export interface LocalDriverOptions {
  workspaceRoot?: string;
  dbPath?: string;
  dataDir?: string;
  homeDir?: string;
  enableBrowser?: boolean;
  headlessBrowser?: boolean;
}

export function createLocalDriver(options: LocalDriverOptions = {}): IHarnessDriver {
  const workspaceRoot = path.resolve(options.workspaceRoot ?? process.cwd());
  const dbPath =
    options.dbPath ??
    path.join(os.homedir(), ".tracking-harness", "harness.db");
  const dataDir =
    options.dataDir ??
    (dbPath !== ":memory:" ? path.dirname(path.resolve(dbPath)) : undefined);

  const fs = new LocalFileSystemDriver(workspaceRoot);
  const shell = new LocalShellDriver(workspaceRoot);
  const persistence = new SqlitePersistenceDriver(dbPath);
  const env = new LocalEnvMetadataDriver(options.homeDir, dbPath, dataDir);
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
