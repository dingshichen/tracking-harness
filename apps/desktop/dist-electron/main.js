import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { app, BrowserWindow, dialog, ipcMain, shell } from "electron";
const __dirname = path.dirname(fileURLToPath(import.meta.url));
let mainWindow = null;
let daemonProc = null;
const DAEMON_PORT = Number(process.env.HARNESS_SERVER_PORT || 14310);
const DAEMON_URL = `http://127.0.0.1:${DAEMON_PORT}`;
async function isDaemonHealthy() {
    try {
        const res = await fetch(`${DAEMON_URL}/health`);
        return res.ok;
    }
    catch {
        return false;
    }
}
async function ensureLocalDaemon() {
    if (await isDaemonHealthy())
        return;
    const repoServerBin = path.resolve(__dirname, "../../../packages/harness-server/dist/bin/daemon.js");
    const exists = await fs
        .access(repoServerBin)
        .then(() => true)
        .catch(() => false);
    if (!exists)
        return;
    daemonProc = spawn(process.execPath, [repoServerBin, "--port", String(DAEMON_PORT)], {
        env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
        stdio: "ignore"
    });
}
function createWindow() {
    mainWindow = new BrowserWindow({
        width: 1360,
        height: 860,
        minWidth: 960,
        minHeight: 640,
        frame: false,
        titleBarStyle: "hidden",
        backgroundColor: "#1c1b19",
        webPreferences: {
            preload: path.join(__dirname, "preload.cjs"),
            contextIsolation: true,
            nodeIntegration: false
        }
    });
    const devUrl = process.env.VITE_DEV_SERVER_URL;
    if (devUrl) {
        void mainWindow.loadURL(devUrl);
    }
    else {
        void mainWindow.loadFile(path.resolve(__dirname, "../dist/index.html"));
    }
}
ipcMain.handle("window:minimize", () => {
    mainWindow?.minimize();
});
ipcMain.handle("window:toggleMaximize", () => {
    if (!mainWindow)
        return;
    if (mainWindow.isMaximized())
        mainWindow.unmaximize();
    else
        mainWindow.maximize();
});
ipcMain.handle("window:close", () => {
    mainWindow?.close();
});
ipcMain.handle("daemon:url", () => DAEMON_URL);
function readControlCenterUrlArg() {
    const args = process.argv.slice(1);
    for (let i = 0; i < args.length; i += 1) {
        const arg = args[i] ?? "";
        if (arg.startsWith("--control-center-url=")) {
            const val = arg.slice("--control-center-url=".length).trim();
            if (val)
                return val;
        }
        else if (arg === "--control-center-url" && args[i + 1]) {
            const val = args[i + 1].trim();
            if (val)
                return val;
        }
    }
    return null;
}
async function resolveStartupControlCenterUrl() {
    const fromArg = readControlCenterUrlArg();
    if (fromArg)
        return fromArg;
    const fromEnv = process.env.CONTROL_CENTER_URL?.trim() || process.env.VITE_CONTROL_CENTER_URL?.trim();
    if (fromEnv)
        return fromEnv;
    try {
        const configPath = path.join(app.getPath("userData"), "config.json");
        const raw = await fs.readFile(configPath, "utf-8");
        const parsed = JSON.parse(raw);
        if (typeof parsed.controlCenterUrl === "string" && parsed.controlCenterUrl.trim()) {
            return parsed.controlCenterUrl.trim();
        }
    }
    catch {
        // 无本地启动配置文件时回退至默认逻辑
    }
    return null;
}
ipcMain.handle("controlCenter:url", async () => resolveStartupControlCenterUrl());
ipcMain.handle("dialog:pickFolder", async () => {
    if (!mainWindow)
        return null;
    const res = await dialog.showOpenDialog(mainWindow, {
        properties: ["openDirectory"]
    });
    return res.canceled ? null : (res.filePaths[0] ?? null);
});
ipcMain.handle("dialog:pickFiles", async () => {
    if (!mainWindow)
        return [];
    const res = await dialog.showOpenDialog(mainWindow, {
        properties: ["openFile", "multiSelections"]
    });
    if (res.canceled)
        return [];
    const items = [];
    for (const filePath of res.filePaths) {
        const buf = await fs.readFile(filePath);
        items.push({
            name: path.basename(filePath),
            path: filePath,
            contentBase64: buf.toString("base64")
        });
    }
    return items;
});
ipcMain.handle("shell:openExternal", async (_ev, url) => {
    await shell.openExternal(url);
});
const AUTH_SESSION_FILE = () => path.join(app.getPath("userData"), "control-center-session.json");
ipcMain.handle("auth:loadSession", async () => {
    try {
        const raw = await fs.readFile(AUTH_SESSION_FILE(), "utf-8");
        const parsed = JSON.parse(raw);
        if (typeof parsed.controlCenterUrl === "string" && typeof parsed.refreshToken === "string") {
            return { controlCenterUrl: parsed.controlCenterUrl, refreshToken: parsed.refreshToken };
        }
        return null;
    }
    catch {
        return null;
    }
});
ipcMain.handle("auth:saveSession", async (_ev, session) => {
    const target = AUTH_SESSION_FILE();
    if (!session) {
        await fs.rm(target, { force: true }).catch(() => { });
        return;
    }
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, JSON.stringify(session), "utf-8");
});
app.whenReady().then(async () => {
    await ensureLocalDaemon();
    createWindow();
    app.on("activate", () => {
        if (BrowserWindow.getAllWindows().length === 0)
            createWindow();
    });
});
app.on("window-all-closed", () => {
    daemonProc?.kill();
    daemonProc = null;
    if (process.platform !== "darwin") {
        app.quit();
    }
});
//# sourceMappingURL=main.js.map