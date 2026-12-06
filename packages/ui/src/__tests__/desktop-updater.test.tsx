// @vitest-environment happy-dom
import React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createBrowserPlatformBridge, type IPlatformBridge } from "../bridge/platform-bridge.js";
import { AppearancePreferencesSection } from "../components/AppearancePreferencesSection.js";
import { DesktopUpdateBanner } from "../components/DesktopUpdateBanner.js";
import { searchSettings } from "../components/settings/settings-registry.js";
import { useHarnessStore } from "../store/useHarnessStore.js";
import { parseInitialUiPrefs, UI_PREFS_KEY } from "../utils/preferences.js";

function createDesktopUpdateBridge(overrides: Partial<IPlatformBridge> = {}): IPlatformBridge {
  return createBrowserPlatformBridge({
    platform: "windows",
    isDesktop: true,
    runtimeMode: "local-daemon",
    defaultControlCenterUrl: "http://172.31.128.29:17721",
    appVersion: "0.1.0",
    checkForAppUpdate: vi.fn(async () => ({
      available: false,
      currentVersion: "0.1.0"
    })),
    downloadAppUpdate: vi.fn(async (onProgress) => {
      onProgress?.({
        version: "0.1.1",
        downloadedBytes: 512_000,
        totalBytes: 1_024_000,
        percent: 50,
        finished: false
      });
      onProgress?.({
        version: "0.1.1",
        downloadedBytes: 1_024_000,
        totalBytes: 1_024_000,
        percent: 100,
        finished: true
      });
      return { version: "0.1.1", totalBytes: 1_024_000 };
    }),
    installAppUpdate: vi.fn(async () => {}),
    ...overrides
  });
}

function resetUpdaterStore(bridge: IPlatformBridge | null) {
  window.localStorage.removeItem(UI_PREFS_KEY);
  useHarnessStore.setState({
    platformBridge: bridge,
    controlCenterUrl: bridge?.defaultControlCenterUrl ?? "",
    executionMode: "local-daemon",
    activeSessionStatus: "idle",
    sessions: [],
    updateCheckMode: "auto",
    appVersion: bridge?.appVersion ?? null,
    appUpdateStatus: "idle",
    availableAppUpdate: null,
    appUpdateProgress: null,
    appUpdateError: null,
    appUpdateLastCheckedAt: null,
    dismissedAppUpdateVersion: null,
    startupUpdateCheckedForUrl: null
  });
}

afterEach(() => {
  cleanup();
  window.localStorage.removeItem(UI_PREFS_KEY);
});

describe("Desktop Auto Update & Settings Preferences", () => {
  it("defaults updateCheckMode to auto and persists all three modes", () => {
    expect(parseInitialUiPrefs({}).updateCheckMode).toBe("auto");
    expect(parseInitialUiPrefs({ updateCheckMode: "off" }).updateCheckMode).toBe("off");
    expect(parseInitialUiPrefs({ updateCheckMode: "notify" }).updateCheckMode).toBe("notify");
    expect(parseInitialUiPrefs({ updateCheckMode: "invalid" }).updateCheckMode).toBe("auto");
  });

  it("hides app update section on Web and surfaces it in Desktop settings & search", () => {
    const webBridge = createBrowserPlatformBridge({ isDesktop: false });
    resetUpdaterStore(webBridge);
    render(<AppearancePreferencesSection embedded />);
    expect(screen.queryByTestId("desktop-app-update-section")).toBeNull();

    const webHits = searchSettings("自动更新", {
      isControlCenterMode: true,
      isDesktop: false,
      hasSettings: true,
      settings: null,
      effectiveCatalog: null,
      skills: [],
      memories: []
    });
    expect(webHits.hits.some((h) => h.id === "appearance-app-update")).toBe(false);

    cleanup();
    const desktopBridge = createDesktopUpdateBridge();
    resetUpdaterStore(desktopBridge);
    render(<AppearancePreferencesSection embedded />);
    expect(screen.getByTestId("desktop-app-update-section")).toBeTruthy();
    expect(screen.getByTestId("desktop-current-version-badge").textContent).toContain("v0.1.0");
    expect(screen.getByTestId("update-mode-option-off")).toBeTruthy();
    expect(screen.getByTestId("update-mode-option-notify")).toBeTruthy();
    expect(screen.getByTestId("update-mode-option-auto")).toBeTruthy();
    expect(screen.getByTestId("setting-check-update-btn")).toBeTruthy();

    const desktopHits = searchSettings("自动更新", {
      isControlCenterMode: true,
      isDesktop: true,
      hasSettings: true,
      settings: null,
      effectiveCatalog: null,
      skills: [],
      memories: []
    });
    expect(desktopHits.hits.some((h) => h.id === "appearance-app-update")).toBe(true);
  });

  it("respects 'off' mode on startup while still allowing manual update check", async () => {
    const checkMock = vi.fn(async () => ({
      available: true,
      currentVersion: "0.1.0",
      version: "0.1.1",
      notes: "手动检查更新说明"
    }));
    const downloadMock = vi.fn(async () => ({ version: "0.1.1", totalBytes: 2048 }));
    const bridge = createDesktopUpdateBridge({
      checkForAppUpdate: checkMock,
      downloadAppUpdate: downloadMock
    });
    resetUpdaterStore(bridge);
    useHarnessStore.getState().setUpdateCheckMode("off");

    await act(async () => {
      await useHarnessStore.getState().triggerStartupAppUpdateCheck();
    });
    expect(checkMock).not.toHaveBeenCalled();

    render(<AppearancePreferencesSection embedded />);
    fireEvent.click(screen.getByTestId("setting-check-update-btn"));

    await waitFor(() => {
      expect(checkMock).toHaveBeenCalledTimes(1);
      expect(screen.getByTestId("setting-download-update-btn")).toBeTruthy();
    });
    // 关闭自动检查模式下，手动检查发现新版后也不自动下载，等待用户主动点下载
    expect(downloadMock).not.toHaveBeenCalled();
    expect(screen.getByTestId("setting-update-notes").textContent).toContain("手动检查更新说明");
  });

  it("checks without downloading in 'notify' mode and downloads on user action", async () => {
    const checkMock = vi.fn(async () => ({
      available: true,
      currentVersion: "0.1.0",
      version: "0.1.2",
      notes: "仅提醒模式新版本"
    }));
    const downloadMock = vi.fn(async () => ({ version: "0.1.2", totalBytes: 4096 }));
    const installMock = vi.fn(async () => {});
    const bridge = createDesktopUpdateBridge({
      checkForAppUpdate: checkMock,
      downloadAppUpdate: downloadMock,
      installAppUpdate: installMock
    });
    resetUpdaterStore(bridge);
    useHarnessStore.getState().setUpdateCheckMode("notify");

    await act(async () => {
      await useHarnessStore.getState().triggerStartupAppUpdateCheck();
    });

    expect(checkMock).toHaveBeenCalledWith("http://172.31.128.29:17721");
    expect(downloadMock).not.toHaveBeenCalled();
    expect(useHarnessStore.getState().appUpdateStatus).toBe("available");

    render(<DesktopUpdateBanner />);
    expect(screen.getByTestId("desktop-update-banner")).toBeTruthy();
    expect(screen.getByTestId("desktop-update-banner-notes").textContent).toContain("仅提醒模式新版本");

    fireEvent.click(screen.getByTestId("desktop-update-banner-download"));
    await waitFor(() => {
      expect(downloadMock).toHaveBeenCalledTimes(1);
      expect(screen.getByTestId("desktop-update-banner-restart")).toBeTruthy();
    });

    fireEvent.click(screen.getByTestId("desktop-update-banner-restart"));
    await waitFor(() => {
      expect(installMock).toHaveBeenCalledTimes(1);
    });
  });

  it("auto-downloads in 'auto' mode and guards restart when a local task is running", async () => {
    const checkMock = vi.fn(async () => ({
      available: true,
      currentVersion: "0.1.0",
      version: "0.1.3",
      notes: "自动下载就绪测试"
    }));
    const downloadMock = vi.fn(async () => ({ version: "0.1.3", totalBytes: 8192 }));
    const installMock = vi.fn(async () => {});
    const bridge = createDesktopUpdateBridge({
      checkForAppUpdate: checkMock,
      downloadAppUpdate: downloadMock,
      installAppUpdate: installMock
    });
    resetUpdaterStore(bridge);
    useHarnessStore.setState({ activeSessionStatus: "running" });

    await act(async () => {
      await useHarnessStore.getState().triggerStartupAppUpdateCheck();
    });

    // 自动更新模式：启动自动检查 + 自动后台下载至 ready，但不强行重启
    expect(checkMock).toHaveBeenCalledTimes(1);
    expect(downloadMock).toHaveBeenCalledTimes(1);
    expect(installMock).not.toHaveBeenCalled();
    expect(useHarnessStore.getState().appUpdateStatus).toBe("ready");

    render(<DesktopUpdateBanner />);
    fireEvent.click(screen.getByTestId("desktop-update-banner-restart"));

    // 因为当前有本地任务运行，必须先弹出二次确认而不是直接中断重启
    expect(installMock).not.toHaveBeenCalled();
    expect(screen.getByTestId("desktop-update-confirm-restart")).toBeTruthy();

    fireEvent.click(screen.getByTestId("desktop-update-confirm-restart"));
    await waitFor(() => {
      expect(installMock).toHaveBeenCalledTimes(1);
    });
  });

  it("silences startup network failures while surfacing manual check errors", async () => {
    const checkMock = vi.fn(async () => {
      throw new Error("无法连接到更新服务器");
    });
    const bridge = createDesktopUpdateBridge({ checkForAppUpdate: checkMock });
    resetUpdaterStore(bridge);

    await act(async () => {
      await useHarnessStore.getState().triggerStartupAppUpdateCheck();
    });
    expect(useHarnessStore.getState().appUpdateStatus).toBe("idle");
    expect(useHarnessStore.getState().appUpdateError).toBeNull();

    render(<AppearancePreferencesSection embedded />);
    fireEvent.click(screen.getByTestId("setting-check-update-btn"));
    await waitFor(() => {
      expect(screen.getByTestId("setting-update-error").textContent).toContain("无法连接到更新服务器");
    });
  });

  it("keeps app update copy quiet without internal details and places banner safely (#391 #396)", () => {
    const bridge = createDesktopUpdateBridge();
    resetUpdaterStore(bridge);
    const { container } = render(<AppearancePreferencesSection embedded />);
    const text = container.textContent ?? "";
    expect(text).toContain("当前版本");
    expect(text).not.toContain("中控");
    expect(text).not.toContain("验签");
    expect(text).not.toContain("校验签名");
    expect(text).not.toContain("停止本地服务");
    expect(text).not.toContain("打开客户端时按此模式处理版本更新");
    expect(screen.queryByText(/检查并提示但不自动下载/)).toBeNull();

    cleanup();
    useHarnessStore.setState({
      appUpdateStatus: "installing",
      availableAppUpdate: { version: "0.1.3", currentVersion: "0.1.0" }
    });
    render(<DesktopUpdateBanner placement="workbench" />);
    const workbenchBanner = screen.getByTestId("desktop-update-banner");
    expect(workbenchBanner.getAttribute("data-update-placement")).toBe("workbench");
    expect(workbenchBanner.className).not.toContain("fixed");
    expect(workbenchBanner.textContent).toContain("正在安装更新...");
    expect(workbenchBanner.textContent).not.toContain("停止本地服务");

    cleanup();
    useHarnessStore.setState({
      appUpdateStatus: "available",
      availableAppUpdate: { version: "0.1.4", currentVersion: "0.1.0" }
    });
    render(<DesktopUpdateBanner placement="floating" />);
    const floatingBanner = screen.getByTestId("desktop-update-banner");
    expect(floatingBanner.getAttribute("data-update-placement")).toBe("floating");
    expect(floatingBanner.className).toContain("fixed");
    expect(floatingBanner.className).toContain("top-14");
    expect(floatingBanner.className).toContain("z-30");
    expect(floatingBanner.className).not.toContain("bottom-4");
  });
});
