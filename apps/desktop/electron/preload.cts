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
  openExternalUrl: (url: string) => ipcRenderer.invoke("shell:openExternal", url),
  loadAuthSession: () => ipcRenderer.invoke("auth:loadSession"),
  saveAuthSession: (session: { controlCenterUrl: string; refreshToken: string } | null) =>
    ipcRenderer.invoke("auth:saveSession", session)
});
