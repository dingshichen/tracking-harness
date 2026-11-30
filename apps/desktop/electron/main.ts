import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { app, BrowserWindow, dialog, ipcMain, Notification, powerSaveBlocker, shell } from "electron";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
let mainWindow: BrowserWindow | null = null;
let daemonProc: ChildProcess | null = null;
let activePowerSaveBlockerId: number | null = null;
const DAEMON_PORT = Number(process.env.HARNESS_SERVER_PORT || 14310);
const DAEMON_URL = `http://127.0.0.1:${DAEMON_PORT}`;

async function isDaemonHealthy(): Promise<boolean> {
  try {
    const res = await fetch(`${DAEMON_URL}/health`);
    return res.ok;
  } catch {
    return false;
  }
}

async function ensureLocalDaemon(): Promise<void> {
  if (await isDaemonHealthy()) return;

  const repoServerBin = path.resolve(
    __dirname,
    "../../../packages/harness-server/dist/bin/daemon.js"
  );
  const exists = await fs
    .access(repoServerBin)
    .then(() => true)
    .catch(() => false);
  if (!exists) return;

  daemonProc = spawn(process.execPath, [repoServerBin, "--port", String(DAEMON_PORT)], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
    stdio: "ignore"
  });
}

function createWindow(): void {
  const windowIconPath = path.resolve(
    __dirname,
    process.platform === "win32"
      ? "../src-tauri/icons/icon.ico"
      : "../src-tauri/icons/icon.png"
  );
  mainWindow = new BrowserWindow({
    width: 1360,
    height: 860,
    minWidth: 960,
    minHeight: 640,
    frame: false,
    titleBarStyle: "hidden",
    backgroundColor: "#1c1b19",
    icon: windowIconPath,
    webPreferences: {
      preload: path.join(__dirname, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false
    }
  });

  const devUrl = process.env.VITE_DEV_SERVER_URL;
  if (devUrl) {
    void mainWindow.loadURL(devUrl);
  } else {
    void mainWindow.loadFile(path.resolve(__dirname, "../dist/index.html"));
  }
}

ipcMain.handle("window:minimize", () => {
  mainWindow?.minimize();
});

ipcMain.handle("window:toggleMaximize", () => {
  if (!mainWindow) return;
  if (mainWindow.isMaximized()) mainWindow.unmaximize();
  else mainWindow.maximize();
});

ipcMain.handle("window:close", () => {
  mainWindow?.close();
});

ipcMain.handle("daemon:url", () => DAEMON_URL);

function readCliFlagValue(flagName: string): string | null {
  const prefix = `${flagName}=`;
  const args = process.argv.slice(1);
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] ?? "";
    if (arg.startsWith(prefix)) {
      const val = arg.slice(prefix.length).trim();
      if (val) return val;
    } else if (arg === flagName && args[i + 1]) {
      const val = args[i + 1]!.trim();
      if (val) return val;
    }
  }
  return null;
}

async function resolveStartupControlCenterUrl(): Promise<string | null> {
  const fromArg = readCliFlagValue("--control-center-url");
  if (fromArg) return fromArg;

  const fromEnv =
    process.env.CONTROL_CENTER_URL?.trim() || process.env.VITE_CONTROL_CENTER_URL?.trim();
  if (fromEnv) return fromEnv;

  try {
    const configPath = path.join(app.getPath("userData"), "config.json");
    const raw = await fs.readFile(configPath, "utf-8");
    const parsed = JSON.parse(raw) as { controlCenterUrl?: unknown };
    if (typeof parsed.controlCenterUrl === "string" && parsed.controlCenterUrl.trim()) {
      return parsed.controlCenterUrl.trim();
    }
  } catch {
    // 无本地启动配置文件时回退至默认逻辑
  }
  return null;
}

async function resolveStartupControlCenterPortalUrl(): Promise<string | null> {
  const fromArg = readCliFlagValue("--control-center-portal-url");
  if (fromArg) return fromArg;

  const fromEnv =
    process.env.CONTROL_CENTER_PORTAL_URL?.trim() ||
    process.env.VITE_CONTROL_CENTER_PORTAL_URL?.trim();
  if (fromEnv) return fromEnv;

  try {
    const configPath = path.join(app.getPath("userData"), "config.json");
    const raw = await fs.readFile(configPath, "utf-8");
    const parsed = JSON.parse(raw) as { controlCenterPortalUrl?: unknown };
    if (
      typeof parsed.controlCenterPortalUrl === "string" &&
      parsed.controlCenterPortalUrl.trim()
    ) {
      return parsed.controlCenterPortalUrl.trim();
    }
  } catch {
    // 无本地启动配置文件时回退至默认逻辑
  }
  return null;
}

ipcMain.handle("controlCenter:url", async () => resolveStartupControlCenterUrl());
ipcMain.handle("controlCenter:portalUrl", async () => resolveStartupControlCenterPortalUrl());

ipcMain.handle("dialog:pickFolder", async () => {
  if (!mainWindow) return null;
  const res = await dialog.showOpenDialog(mainWindow, {
    properties: ["openDirectory"]
  });
  return res.canceled ? null : (res.filePaths[0] ?? null);
});

const ELECTRON_PICKER_MIME_BY_EXT: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  bmp: "image/bmp",
  avif: "image/avif",
  svg: "image/svg+xml",
  pdf: "application/pdf",
  md: "text/markdown",
  markdown: "text/markdown",
  txt: "text/plain",
  log: "text/plain",
  csv: "text/csv",
  json: "application/json",
  html: "text/html",
  htm: "text/html",
  xml: "application/xml",
  yaml: "application/yaml",
  yml: "application/yaml",
  ts: "text/plain",
  tsx: "text/plain",
  js: "text/plain",
  jsx: "text/plain",
  py: "text/plain"
};

/**
 * 根据本地文件路径扩展名推断 MIME 类型，确保 Electron 原生选择器返回图片 MIME。
 * @author ding.shichen
 */
function inferElectronPickedMimeType(filePath: string): string {
  const ext = path.extname(filePath).replace(/^\./, "").toLowerCase();
  return (ext && ELECTRON_PICKER_MIME_BY_EXT[ext]) || "application/octet-stream";
}

ipcMain.handle("dialog:pickFiles", async () => {
  if (!mainWindow) return [];
  const res = await dialog.showOpenDialog(mainWindow, {
    properties: ["openFile", "multiSelections"]
  });
  if (res.canceled) return [];
  const items = [];
  for (const filePath of res.filePaths) {
    const buf = await fs.readFile(filePath);
    items.push({
      name: path.basename(filePath),
      path: filePath,
      mimeType: inferElectronPickedMimeType(filePath),
      contentBase64: buf.toString("base64")
    });
  }
  return items;
});

ipcMain.handle("shell:openExternal", async (_ev, url: string) => {
  const trimmed = String(url ?? "").trim();
  if (!(trimmed.startsWith("http://") || trimmed.startsWith("https://"))) {
    throw new Error("仅允许通过外部浏览器打开 http:// 或 https:// 链接。");
  }
  await shell.openExternal(trimmed);
});

/**
 * 发送 Electron 系统原生通知，点击后自动唤起并聚焦主窗口。
 * @author ding.shichen
 */
ipcMain.handle(
  "app:sendNotification",
  async (_ev, payload: { title?: unknown; body?: unknown }) => {
    if (!Notification.isSupported()) return;
    const title = String(payload?.title ?? "Tracking Harness").slice(0, 120);
    const body = String(payload?.body ?? "").slice(0, 400);
    const notification = new Notification({ title, body });
    notification.on("click", () => {
      if (mainWindow) {
        if (mainWindow.isMinimized()) mainWindow.restore();
        mainWindow.show();
        mainWindow.focus();
      }
    });
    notification.show();
  }
);

function setElectronPreventSleep(active: boolean): void {
  if (active) {
    if (
      activePowerSaveBlockerId === null ||
      !powerSaveBlocker.isStarted(activePowerSaveBlockerId)
    ) {
      activePowerSaveBlockerId = powerSaveBlocker.start("prevent-app-suspension");
    }
    return;
  }
  if (activePowerSaveBlockerId !== null) {
    if (powerSaveBlocker.isStarted(activePowerSaveBlockerId)) {
      powerSaveBlocker.stop(activePowerSaveBlockerId);
    }
    activePowerSaveBlockerId = null;
  }
}

ipcMain.handle("power:setPreventSleep", (_ev, active: boolean) => {
  setElectronPreventSleep(Boolean(active));
});

interface ElectronLoopbackHandle {
  server: http.Server;
  port: number;
  redirectUri: string;
  cancel: () => void;
}

let activeElectronLoopback: ElectronLoopbackHandle | null = null;

function renderLoopbackResultHtml(success: boolean, title: string, detail: string): string {
  const badge = success ? "✓" : "!";
  const color = success ? "#15803d" : "#b91c1c";
  const autoClose = success
    ? "<script>setTimeout(function(){try{window.close();}catch(e){}}, 900);</script>"
    : "";
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"/><title>${title}</title><style>body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;background:#f7f5f0;color:#1c1b19}.card{max-width:420px;padding:32px;border-radius:16px;background:#fff;border:1px solid #e5e0d5;box-shadow:0 12px 32px rgba(0,0,0,.08);text-align:center}.badge{width:44px;height:44px;margin:0 auto 14px;border-radius:999px;display:flex;align-items:center;justify-content:center;font-size:20px;font-weight:700;color:#fff;background:${color}}h1{margin:0 0 8px;font-size:18px}p{margin:0;font-size:13px;line-height:1.6;color:#5c5852}</style></head><body><div class="card"><div class="badge">${badge}</div><h1>${title}</h1><p>${detail}</p></div>${autoClose}</body></html>`;
}

ipcMain.handle("auth:startSsoLoopback", async () => {
  activeElectronLoopback?.cancel();
  activeElectronLoopback = null;

  const server = http.createServer();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.removeListener("error", reject);
      resolve();
    });
  });

  const addr = server.address();
  if (!addr || typeof addr === "string") {
    server.close();
    throw new Error("无法启动桌面端 SSO 本地回调服务。");
  }

  const redirectUri = `http://127.0.0.1:${addr.port}/auth/callback`;
  activeElectronLoopback = {
    server,
    port: addr.port,
    redirectUri,
    cancel: () => {
      try {
        server.close();
      } catch {
        // 忽略关闭异常
      }
    }
  };
  return { port: addr.port, redirectUri };
});

ipcMain.handle(
  "auth:awaitSsoLoopback",
  async (_ev, expectedState: string, timeoutMs = 300_000) => {
    const current = activeElectronLoopback;
    if (!current) {
      throw new Error("SSO 本地回调监听未启动。");
    }

    return new Promise<{
      code?: string;
      state?: string;
      error?: string;
      errorDescription?: string;
    }>((resolve, reject) => {
      let settled = false;
      const cleanup = () => {
        clearTimeout(timer);
        if (activeElectronLoopback === current) {
          activeElectronLoopback = null;
        }
        try {
          current.server.close();
        } catch {
          // 忽略关闭异常
        }
      };

      const finish = (
        payload: { code?: string; state?: string; error?: string; errorDescription?: string } | Error
      ) => {
        if (settled) return;
        settled = true;
        cleanup();
        if (payload instanceof Error) reject(payload);
        else resolve(payload);
      };

      current.cancel = () => {
        finish(new Error("已取消 SSO 登录。"));
      };

      const timer = setTimeout(() => {
        finish(new Error("等待浏览器 SSO 回调超时。"));
      }, Math.min(Math.max(timeoutMs, 5_000), 600_000));

      current.server.on("request", (req, res) => {
        const parsed = new URL(req.url ?? "/", `http://127.0.0.1:${current.port}`);
        if (parsed.pathname === "/favicon.ico") {
          res.writeHead(204);
          res.end();
          return;
        }
        if (parsed.pathname !== "/auth/callback") {
          res.writeHead(404, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
          res.end(renderLoopbackResultHtml(false, "无效的回调路径", "请关闭此页面并重试。"));
          return;
        }

        const code = parsed.searchParams.get("code") ?? undefined;
        const cbState = parsed.searchParams.get("state") ?? undefined;
        const err = parsed.searchParams.get("error") ?? undefined;
        const errDesc = parsed.searchParams.get("error_description") ?? undefined;

        if (!err && cbState !== expectedState) {
          res.writeHead(400, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
          res.end(
            renderLoopbackResultHtml(
              false,
              "登录状态校验失败",
              "state 参数不匹配，请回到客户端重新发起登录。"
            )
          );
          finish({
            state: cbState,
            error: "state_mismatch",
            errorDescription: "SSO 状态校验参数（state）不匹配。"
          });
          return;
        }

        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
        res.end(
          err
            ? renderLoopbackResultHtml(false, "授权未完成", errDesc || err)
            : renderLoopbackResultHtml(
                true,
                "登录成功",
                "您已成功授权 Tracking Harness 客户端，正在返回应用（可关闭此浏览器标签页）。"
              )
        );
        if (mainWindow) {
          if (mainWindow.isMinimized()) mainWindow.restore();
          mainWindow.show();
          mainWindow.focus();
        }
        finish({ code, state: cbState, error: err, errorDescription: errDesc });
      });
    });
  }
);

ipcMain.handle("auth:cancelSsoLoopback", async () => {
  activeElectronLoopback?.cancel();
  activeElectronLoopback = null;
});

const AUTH_SESSION_FILE = () => path.join(app.getPath("userData"), "control-center-session.json");

ipcMain.handle("auth:loadSession", async () => {
  try {
    const raw = await fs.readFile(AUTH_SESSION_FILE(), "utf-8");
    const parsed = JSON.parse(raw) as { controlCenterUrl?: string; refreshToken?: string };
    if (typeof parsed.controlCenterUrl === "string" && typeof parsed.refreshToken === "string") {
      return { controlCenterUrl: parsed.controlCenterUrl, refreshToken: parsed.refreshToken };
    }
    return null;
  } catch {
    return null;
  }
});

ipcMain.handle(
  "auth:saveSession",
  async (_ev, session: { controlCenterUrl: string; refreshToken: string } | null) => {
    const target = AUTH_SESSION_FILE();
    if (!session) {
      await fs.rm(target, { force: true }).catch(() => {});
      return;
    }
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, JSON.stringify(session), "utf-8");
  }
);

app.whenReady().then(async () => {
  await ensureLocalDaemon();
  createWindow();

  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on("before-quit", () => {
  setElectronPreventSleep(false);
});

app.on("window-all-closed", () => {
  setElectronPreventSleep(false);
  daemonProc?.kill();
  daemonProc = null;
  if (process.platform !== "darwin") {
    app.quit();
  }
});
