import path from "node:path";
import type { IBrowserDriver, IHarnessDriver } from "@tracking-harness/protocol";
import { SqlitePersistenceDriver } from "@tracking-harness/driver-local";
import { SandboxPlaywrightGuiDriver } from "./playwright-gui-driver.js";
import { RemoteCdpBrowserDriver } from "./remote-cdp-browser-driver.js";
import { SandboxEnvMetadataDriver } from "./sandbox-env-driver.js";
import { SandboxShellDriver } from "./sandbox-shell-driver.js";
import { SandboxVolumeFsDriver } from "./volume-fs-driver.js";

export * from "./volume-fs-driver.js";
export * from "./sandbox-shell-driver.js";
export * from "./playwright-gui-driver.js";
export * from "./remote-cdp-browser-driver.js";
export * from "./sandbox-env-driver.js";

export type SandboxBrowserMode = "remote_pool" | "local_gui" | "disabled";

export interface SandboxDriverOptions {
  sandboxId?: string;
  workspaceRoot?: string;
  dataDir?: string;
  dbPath?: string;
  homeDir?: string;
  vncEndpoint?: string;
  enableDesktop?: boolean;
  browserMode?: SandboxBrowserMode;
  browserPoolControlUrl?: string;
  internalToken?: string;
  browserScopeKind?: "bot" | "session_space" | "user_workspace";
  browserScopeId?: string;
}

function resolveBrowserMode(
  options: SandboxDriverOptions,
  enableDesktop: boolean,
  controlUrl: string | undefined
): SandboxBrowserMode {
  const raw = options.browserMode ?? (process.env.SANDBOX_BROWSER_MODE as SandboxBrowserMode | undefined);
  if (raw === "remote_pool") {
    return controlUrl ? "remote_pool" : "disabled";
  }
  if (raw === "local_gui") return "local_gui";
  if (raw === "disabled") return "disabled";
  if (controlUrl) return "remote_pool";
  return enableDesktop ? "local_gui" : "disabled";
}

/**
 * 构建云端沙箱驱动，所有会话/事件/检查点持久化至工作区独占卷 /data/harness.db，
 * 不向沙箱注入任何中心 PostgreSQL 或 Redis 凭据；
 * 支持解耦的独立弹性浏览器池模式（remote_pool），轻量无桌面沙箱与 Bot 均可使用浏览器与原地人工接管。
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
  const browserPoolControlUrl =
    (options.browserPoolControlUrl ?? process.env.BROWSER_POOL_CONTROL_URL ?? process.env.CONTROL_PLANE_INTERNAL_URL)?.trim() ||
    undefined;
  const internalToken = (options.internalToken ?? process.env.HARNESS_INTERNAL_TOKEN)?.trim() || undefined;
  const browserMode = resolveBrowserMode(options, enableDesktop, browserPoolControlUrl);

  const fs = new SandboxVolumeFsDriver(workspaceRoot);
  const shell = new SandboxShellDriver(workspaceRoot);

  let browser: IBrowserDriver | undefined;
  if (browserMode === "remote_pool" && browserPoolControlUrl) {
    const scopeKind =
      options.browserScopeKind ??
      (sandboxId.includes("bot_") ? "bot" : "session_space");
    const scopeId =
      options.browserScopeId ??
      process.env.SANDBOX_SCOPE_ID ??
      sandboxId.replace(/^th-sandbox-/, "");
    browser = new RemoteCdpBrowserDriver({
      controlPlaneUrl: browserPoolControlUrl,
      internalToken,
      scope: { scopeKind, scopeId }
    });
  } else if (browserMode === "local_gui") {
    browser = new SandboxPlaywrightGuiDriver({
      profileDir: path.join(dataDir, "browser-profile"),
      vncEndpoint:
        options.vncEndpoint ?? process.env.SANDBOX_VNC_WS_URL ?? "ws://127.0.0.1:6080"
    });
  }

  const persistence = new SqlitePersistenceDriver(dbPath);
  const env = new SandboxEnvMetadataDriver(
    sandboxId,
    dataDir,
    dbPath,
    options.homeDir,
    enableDesktop || browserMode === "remote_pool"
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
