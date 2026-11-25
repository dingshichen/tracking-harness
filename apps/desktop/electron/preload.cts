import { contextBridge, ipcRenderer } from "electron";

contextBridge.exposeInMainWorld("electronAPI", {
  platform: process.platform,
  minimizeWindow: () => ipcRenderer.invoke("window:minimize"),
  toggleMaximizeWindow: () => ipcRenderer.invoke("window:toggleMaximize"),
  closeWindow: () => ipcRenderer.invoke("window:close"),
  pickFolder: () => ipcRenderer.invoke("dialog:pickFolder"),
  pickFiles: () => ipcRenderer.invoke("dialog:pickFiles"),
  getDaemonUrl: () => ipcRenderer.invoke("daemon:url"),
  getControlCenterUrl: () => ipcRenderer.invoke("controlCenter:url"),
  getControlCenterPortalUrl: () => ipcRenderer.invoke("controlCenter:portalUrl"),
  openExternalUrl: (url: string) => ipcRenderer.invoke("shell:openExternal", url),
  startSsoLoopback: () => ipcRenderer.invoke("auth:startSsoLoopback"),
  awaitSsoLoopback: (expectedState: string, timeoutMs?: number) =>
    ipcRenderer.invoke("auth:awaitSsoLoopback", expectedState, timeoutMs),
  cancelSsoLoopback: () => ipcRenderer.invoke("auth:cancelSsoLoopback"),
  loadAuthSession: () => ipcRenderer.invoke("auth:loadSession"),
  saveAuthSession: (session: { controlCenterUrl: string; refreshToken: string } | null) =>
    ipcRenderer.invoke("auth:saveSession", session)
});
