"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
const electron_1 = require("electron");
electron_1.contextBridge.exposeInMainWorld("electronAPI", {
    platform: process.platform,
    minimizeWindow: () => electron_1.ipcRenderer.invoke("window:minimize"),
    toggleMaximizeWindow: () => electron_1.ipcRenderer.invoke("window:toggleMaximize"),
    closeWindow: () => electron_1.ipcRenderer.invoke("window:close"),
    pickFolder: () => electron_1.ipcRenderer.invoke("dialog:pickFolder"),
    pickFiles: () => electron_1.ipcRenderer.invoke("dialog:pickFiles"),
    getDaemonUrl: () => electron_1.ipcRenderer.invoke("daemon:url"),
    getControlCenterUrl: () => electron_1.ipcRenderer.invoke("controlCenter:url"),
    getControlCenterPortalUrl: () => electron_1.ipcRenderer.invoke("controlCenter:portalUrl"),
    openExternalUrl: (url) => electron_1.ipcRenderer.invoke("shell:openExternal", url),
    sendNotification: (payload) => electron_1.ipcRenderer.invoke("app:sendNotification", payload),
    setPreventSleep: (active, reason) => electron_1.ipcRenderer.invoke("power:setPreventSleep", active, reason),
    startSsoLoopback: () => electron_1.ipcRenderer.invoke("auth:startSsoLoopback"),
    awaitSsoLoopback: (expectedState, timeoutMs) => electron_1.ipcRenderer.invoke("auth:awaitSsoLoopback", expectedState, timeoutMs),
    cancelSsoLoopback: () => electron_1.ipcRenderer.invoke("auth:cancelSsoLoopback"),
    loadAuthSession: () => electron_1.ipcRenderer.invoke("auth:loadSession"),
    saveAuthSession: (session) => electron_1.ipcRenderer.invoke("auth:saveSession", session)
});
//# sourceMappingURL=preload.cjs.map