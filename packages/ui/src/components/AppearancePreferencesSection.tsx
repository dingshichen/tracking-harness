import React, { useEffect, useState } from "react";
import {
  AlertTriangle,
  ArrowDownToLine,
  BatteryCharging,
  Bell,
  CheckCircle2,
  CornerDownLeft,
  Download,
  Eye,
  Loader2,
  Monitor,
  Moon,
  Palette,
  RefreshCw,
  Sun,
  Type
} from "lucide-react";
import { useHarnessStore } from "../store/useHarnessStore.js";
import { Badge, Button, Switch } from "../primitives/index.js";
import {
  FONT_SIZE_PRESET_META,
  getBrowserNotificationPermission,
  requestBrowserNotificationPermission,
  THEME_PREFERENCE_OPTIONS,
  UPDATE_CHECK_MODE_OPTIONS,
  VIEW_DENSITY_OPTIONS,
  type SendShortcutMode,
  type ThemePreference
} from "../utils/preferences.js";
import {
  DesktopUpdateRestartConfirmDialog,
  formatUpdateBytes,
  hasRunningLocalTasks
} from "./DesktopUpdateBanner.js";

const THEME_ICONS: Record<ThemePreference, React.FC<{ className?: string }>> = {
  light: Sun,
  dark: Moon,
  system: Monitor
};

const THEME_OPTIONS = THEME_PREFERENCE_OPTIONS.map((opt) => ({
  ...opt,
  Icon: THEME_ICONS[opt.id]
}));

const SEND_SHORTCUT_OPTIONS: ReadonlyArray<{
  id: SendShortcutMode;
  label: string;
  hint: string;
}> = [
  { id: "enter", label: "Enter", hint: "Enter 发送 · Shift+Enter 换行" },
  { id: "ctrl_enter", label: "Ctrl+Enter", hint: "Ctrl/Cmd+Enter 发送 · Enter 换行" }
];

function anchorHighlightClass(active: boolean): string {
  return active
    ? "rounded-xl px-2.5 -mx-2.5 ring-2 ring-accent/50 bg-accent-soft/30 transition"
    : "transition";
}

/**
 * Settings 弹窗内的「外观与交互偏好」分区：
 * 1) 主题切换（浅色 / 深色 / 跟随系统）；
 * 2) 正文字号缩放（12px 小 / 14px 标准 / 16px 大 / 18px 特大，默认 14px 标准）；
 * 3) 对话视图密度（摘要 / 标准 / 详细，默认标准）；
 * 4) 发送快捷键（Enter vs Ctrl+Enter，含中文 IME 保护）；
 * 5) 异步任务离屏通知开关；
 * 6) 运行中防休眠开关（仅 Desktop 端显示，Web 云端自动隐藏）。
 *
 * @author ding.shichen
 */
export const AppearancePreferencesSection: React.FC<{
  sectionRef?: React.RefObject<HTMLElement | null>;
  embedded?: boolean;
  highlightedAnchor?: string | null;
}> = ({ sectionRef, embedded = false, highlightedAnchor = null }) => {
  const {
    themePreference,
    theme,
    fontSizePreset,
    viewDensity,
    sendShortcut,
    notificationsEnabled,
    preventSleepEnabled,
    updateCheckMode,
    appVersion,
    appUpdateStatus,
    availableAppUpdate,
    appUpdateProgress,
    appUpdateError,
    appUpdateLastCheckedAt,
    executionMode,
    activeSessionStatus,
    sessions,
    platformBridge,
    setThemePreference,
    setFontSizePreset,
    setViewDensity,
    setSendShortcut,
    setNotificationsEnabled,
    setPreventSleepEnabled,
    setUpdateCheckMode,
    checkForAppUpdate,
    downloadAppUpdate,
    installAppUpdate
  } = useHarnessStore();

  const isDesktop = Boolean(platformBridge?.isDesktop);
  const canCheckUpdate = Boolean(isDesktop && platformBridge?.checkForAppUpdate);
  const [confirmingUpdateRestart, setConfirmingUpdateRestart] = useState(false);
  const [browserPermission, setBrowserPermission] = useState<
    NotificationPermission | "unsupported"
  >(() => getBrowserNotificationPermission());

  useEffect(() => {
    setBrowserPermission(getBrowserNotificationPermission());
  }, [notificationsEnabled, isDesktop]);

  useEffect(() => {
    if (isDesktop || typeof window === "undefined") return;
    const refreshPermission = () => setBrowserPermission(getBrowserNotificationPermission());
    const onVisibilityChange = () => {
      if (document.visibilityState === "visible") refreshPermission();
    };
    window.addEventListener("focus", refreshPermission);
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      window.removeEventListener("focus", refreshPermission);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [isDesktop]);

  const handleToggleNotifications = async () => {
    const next = !notificationsEnabled;
    setNotificationsEnabled(next);
    if (next && !isDesktop && getBrowserNotificationPermission() === "default") {
      const result = await requestBrowserNotificationPermission();
      setBrowserPermission(result);
    }
  };

  const handleRequestBrowserPermission = async () => {
    const result = await requestBrowserNotificationPermission();
    setBrowserPermission(result);
  };

  const handleRequestUpdateRestart = () => {
    if (hasRunningLocalTasks({ executionMode, activeSessionStatus, sessions })) {
      setConfirmingUpdateRestart(true);
      return;
    }
    void installAppUpdate();
  };

  const displayAppVersion = appVersion || platformBridge?.appVersion || "0.1.0";
  const updatePercent =
    typeof appUpdateProgress?.percent === "number"
      ? Math.max(0, Math.min(100, appUpdateProgress.percent))
      : null;

  return (
    <section
      ref={sectionRef}
      tabIndex={-1}
      data-testid="settings-appearance-section"
      className={
        embedded
          ? "space-y-4 outline-none"
          : "space-y-3 pt-4 outline-none border-t border-subtle"
      }
    >
      {!embedded && (
        <div>
          <h3 className="flex items-center gap-1.5 text-sm font-semibold">
            <Palette className="h-3.5 w-3.5 text-accent" />
            <span>外观与交互偏好</span>
          </h3>
        </div>
      )}

      {/* 外观设置分组 */}
      <div className="space-y-1">
        <div className="pb-1 text-[11px] font-semibold text-fg-secondary">外观</div>
        <div className="divide-y divide-subtle rounded-xl border border-subtle bg-sidebar/50 px-3.5">
          {/* Theme Mode */}
          <div
            data-setting-anchor="appearance-theme"
            className={`flex flex-wrap items-center justify-between gap-3 py-3 ${anchorHighlightClass(highlightedAnchor === "appearance-theme")}`}
          >
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-2">
                <span className="text-xs font-medium text-fg">主题模式</span>
                {themePreference === "system" && (
                  <span
                    data-testid="theme-system-resolved"
                    className="font-code text-[10px] text-fg-muted"
                  >
                    当前：{theme === "dark" ? "深色" : "浅色"}
                  </span>
                )}
              </div>
            </div>
            <div
              role="radiogroup"
              aria-label="主题模式"
              className="inline-grid shrink-0 grid-cols-3 gap-1 rounded-lg bg-elevated p-1 border border-subtle"
            >
              {THEME_OPTIONS.map(({ id, label, Icon }) => {
                const selected = themePreference === id;
                return (
                  <button
                    key={id}
                    type="button"
                    role="radio"
                    aria-checked={selected}
                    data-testid={`theme-option-${id}`}
                    onClick={() => setThemePreference(id)}
                    className={`flex items-center justify-center gap-1.5 rounded-md px-2.5 py-1 text-[11px] font-medium transition hover:bg-hover border ${
                      selected
                        ? "bg-accent-soft text-accent border-accent"
                        : "bg-transparent text-fg-secondary border-transparent"
                    }`}
                  >
                    <Icon className="h-3 w-3 shrink-0" />
                    <span>{label}</span>
                  </button>
                );
              })}
            </div>
          </div>

          {/* Prose Font Scale */}
          <div
            data-setting-anchor="appearance-font-size"
            className={`flex flex-wrap items-center justify-between gap-3 py-3 ${anchorHighlightClass(highlightedAnchor === "appearance-font-size")}`}
          >
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-1.5">
                <Type className="h-3.5 w-3.5 text-fg-secondary" />
                <span className="text-xs font-medium text-fg">正文字号大小</span>
                <span className="font-code text-[10px] text-fg-muted">
                  {FONT_SIZE_PRESET_META.find((item) => item.id === fontSizePreset)?.pxLabel ?? "14px"}
                </span>
              </div>
            </div>
            <div
              role="radiogroup"
              aria-label="正文字号大小"
              className="inline-grid shrink-0 grid-cols-4 gap-1 rounded-lg bg-elevated p-1 border border-subtle"
            >
              {FONT_SIZE_PRESET_META.map((item) => {
                const selected = fontSizePreset === item.id;
                return (
                  <button
                    key={item.id}
                    type="button"
                    role="radio"
                    aria-checked={selected}
                    aria-label={`${item.label}（${item.pxLabel}）`}
                    title={`${item.label}（${item.pxLabel}）`}
                    data-testid={`font-size-option-${item.id}`}
                    onClick={() => setFontSizePreset(item.id)}
                    className={`flex items-center justify-center rounded-md px-2.5 py-1 text-[11px] font-medium transition hover:bg-hover border ${
                      selected
                        ? "bg-accent-soft text-accent border-accent"
                        : "bg-transparent text-fg-secondary border-transparent"
                    }`}
                  >
                    <span>{item.label}</span>
                  </button>
                );
              })}
            </div>
          </div>

          {/* Chat View Density */}
          <div
            data-setting-anchor="appearance-view-density"
            className={`flex flex-wrap items-center justify-between gap-3 py-3 ${anchorHighlightClass(highlightedAnchor === "appearance-view-density")}`}
          >
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-1.5">
                <Eye className="h-3.5 w-3.5 text-fg-secondary" />
                <span className="text-xs font-medium text-fg">对话视图密度</span>
                <span className="font-code text-[10px] text-fg-muted">Ctrl+O</span>
              </div>
            </div>
            <div
              role="radiogroup"
              aria-label="对话视图密度"
              className="inline-grid shrink-0 grid-cols-3 gap-1 rounded-lg bg-elevated p-1 border border-subtle"
            >
              {VIEW_DENSITY_OPTIONS.map((item) => {
                const selected = viewDensity === item.id;
                return (
                  <button
                    key={item.id}
                    type="button"
                    role="radio"
                    aria-checked={selected}
                    data-testid={`view-density-option-${item.id}`}
                    onClick={() => setViewDensity(item.id)}
                    className={`flex items-center justify-center rounded-md px-2.5 py-1 text-[11px] font-medium transition hover:bg-hover border ${
                      selected
                        ? "bg-accent-soft text-accent border-accent"
                        : "bg-transparent text-fg-secondary border-transparent"
                    }`}
                  >
                    <span>{item.label}</span>
                  </button>
                );
              })}
            </div>
          </div>
        </div>
      </div>

      {/* 交互与通知分组 */}
      <div className="space-y-1">
        <div className="pb-1 text-[11px] font-semibold text-fg-secondary">交互与通知</div>
        <div className="divide-y divide-subtle rounded-xl border border-subtle bg-sidebar/50 px-3.5">
          {/* Send Shortcut */}
          <div
            data-setting-anchor="appearance-send-shortcut"
            className={`space-y-2 py-3 ${anchorHighlightClass(highlightedAnchor === "appearance-send-shortcut")}`}
          >
            <div className="flex items-center gap-1.5 text-xs font-medium text-fg">
              <CornerDownLeft className="h-3.5 w-3.5 text-fg-secondary" />
              <span>消息发送快捷键</span>
            </div>
            <div
              role="radiogroup"
              aria-label="消息发送快捷键"
              className="grid grid-cols-1 gap-2 sm:grid-cols-2"
            >
              {SEND_SHORTCUT_OPTIONS.map((opt) => {
                const selected = sendShortcut === opt.id;
                return (
                  <button
                    key={opt.id}
                    type="button"
                    role="radio"
                    aria-checked={selected}
                    data-testid={`send-shortcut-option-${opt.id}`}
                    onClick={() => setSendShortcut(opt.id)}
                    className={`flex flex-col items-start gap-0.5 rounded-lg px-3 py-2 text-left transition hover:bg-hover text-fg border ${
                      selected ? "bg-accent-soft border-accent" : "bg-elevated border-subtle"
                    }`}
                  >
                    <span
                      className={`font-code text-xs font-semibold ${selected ? "text-accent" : "text-fg"}`}
                    >
                      {opt.label}
                    </span>
                    <span className="text-[10.5px] text-fg-secondary">{opt.hint}</span>
                  </button>
                );
              })}
            </div>
          </div>

          {/* Notifications */}
          <div
            data-setting-anchor="appearance-notifications"
            className={`flex items-start justify-between gap-3 py-3 ${anchorHighlightClass(highlightedAnchor === "appearance-notifications")}`}
          >
            <div className="min-w-0 flex-1 space-y-1">
              <div className="flex flex-wrap items-center gap-2">
                <Bell className="h-3.5 w-3.5 shrink-0 text-fg-secondary" />
                <span className="text-xs font-medium text-fg">系统通知</span>
              </div>
              {!isDesktop && browserPermission === "unsupported" && (
                <p className="text-[11px] text-fg-muted">浏览器不支持通知 API</p>
              )}
              {!isDesktop && notificationsEnabled && browserPermission === "default" && (
                <Button
                  variant="primary"
                  size="xs"
                  data-testid="request-notification-permission-btn"
                  onClick={() => void handleRequestBrowserPermission()}
                  className="mt-1 rounded-md text-[10.5px] hover:bg-accent hover:opacity-90"
                >
                  允许浏览器通知
                </Button>
              )}
              {!isDesktop && browserPermission === "denied" && (
                <div
                  role="status"
                  data-testid="browser-notification-denied-hint"
                  className="mt-1.5 flex w-full flex-wrap items-center justify-between gap-2 rounded-lg border border-warn/25 bg-status-warn-bg px-2.5 py-1.5 text-[10.5px] leading-snug text-status-warn-fg"
                >
                  <span className="flex min-w-0 items-center gap-1.5">
                    <AlertTriangle className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                    <span>浏览器已拦截通知，请在浏览器站点设置中允许后重新检测</span>
                  </span>
                  <button
                    type="button"
                    data-testid="recheck-notification-permission-btn"
                    onClick={() => setBrowserPermission(getBrowserNotificationPermission())}
                    className="shrink-0 font-medium underline hover:opacity-80"
                  >
                    重新检测
                  </button>
                </div>
              )}
            </div>
            <Switch
              checked={
                isDesktop || (browserPermission !== "denied" && browserPermission !== "unsupported")
                  ? notificationsEnabled
                  : false
              }
              disabled={!isDesktop && (browserPermission === "unsupported" || browserPermission === "denied")}
              tone={!isDesktop && browserPermission === "denied" ? "warn" : "accent"}
              onCheckedChange={() => void handleToggleNotifications()}
              aria-label="开启系统通知"
              data-testid="setting-notifications-toggle"
            />
          </div>

          {/* Desktop Prevent Sleep */}
          {isDesktop && (
            <div
              data-testid="desktop-prevent-sleep-row"
              data-setting-anchor="appearance-prevent-sleep"
              className={`flex items-center justify-between gap-3 py-3 ${anchorHighlightClass(highlightedAnchor === "appearance-prevent-sleep")}`}
            >
              <div className="flex min-w-0 flex-1 items-center gap-2">
                <BatteryCharging className="h-3.5 w-3.5 shrink-0 text-fg-secondary" />
                <span className="text-xs font-medium text-fg">运行时防止系统休眠</span>
              </div>
              <Switch
                checked={preventSleepEnabled}
                onCheckedChange={(next) => setPreventSleepEnabled(next)}
                aria-label="运行任务期间防止系统休眠"
                data-testid="setting-prevent-sleep-toggle"
              />
            </div>
          )}
        </div>
      </div>

      {/* 应用更新分组（仅桌面端显示） */}
      {isDesktop && (
        <div className="space-y-1" data-testid="desktop-app-update-section">
          <div className="pb-1 text-[11px] font-semibold text-fg-secondary">应用更新</div>
          <div className="divide-y divide-subtle rounded-xl border border-subtle bg-sidebar/50 px-3.5">
            {/* 当前版本与手动更新操作 */}
            <div
              data-setting-anchor="appearance-app-update"
              className={`space-y-2.5 py-3 ${anchorHighlightClass(highlightedAnchor === "appearance-app-update")}`}
            >
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="min-w-0 flex-1 space-y-0.5">
                  <div className="flex flex-wrap items-center gap-2">
                    <Download className="h-3.5 w-3.5 shrink-0 text-fg-secondary" />
                    <span className="text-xs font-medium text-fg">当前版本</span>
                    <Badge data-testid="desktop-current-version-badge" tone="soft" size="xs" mono>
                      v{displayAppVersion}
                    </Badge>
                    {appUpdateStatus === "ready" && availableAppUpdate && (
                      <Badge tone="accent" size="xs" mono>
                        v{availableAppUpdate.version} 已就绪
                      </Badge>
                    )}
                    {appUpdateStatus === "available" && availableAppUpdate && (
                      <Badge tone="accent" size="xs" mono>
                        发现 v{availableAppUpdate.version}
                      </Badge>
                    )}
                  </div>
                  {(appUpdateStatus === "checking" ||
                    appUpdateStatus === "downloading" ||
                    appUpdateStatus === "ready" ||
                    appUpdateStatus === "installing" ||
                    appUpdateStatus === "available" ||
                    appUpdateStatus === "up_to_date" ||
                    Boolean(appUpdateLastCheckedAt)) && (
                    <p
                      data-testid="desktop-update-status-text"
                      className="text-[11px] leading-snug text-fg-muted"
                    >
                      {appUpdateStatus === "checking"
                        ? "正在检查更新..."
                        : appUpdateStatus === "downloading"
                          ? `正在下载 v${availableAppUpdate?.version ?? ""}...`
                          : appUpdateStatus === "ready"
                            ? `新版本 v${availableAppUpdate?.version ?? ""} 已就绪，重启后生效。`
                            : appUpdateStatus === "installing"
                              ? "正在安装更新..."
                              : appUpdateStatus === "available"
                                ? `发现新版本 v${availableAppUpdate?.version ?? ""}。`
                                : appUpdateStatus === "up_to_date"
                                  ? `已是最新版本（v${displayAppVersion}）。`
                                  : `上次检查：${new Date(appUpdateLastCheckedAt!).toLocaleString("zh-CN")}`}
                    </p>
                  )}
                </div>

                <div className="flex shrink-0 items-center gap-1.5">
                  {appUpdateStatus === "available" && availableAppUpdate && (
                    <Button
                      variant="primary"
                      size="xs"
                      data-testid="setting-download-update-btn"
                      onClick={() => void downloadAppUpdate()}
                    >
                      <ArrowDownToLine className="mr-1 h-3 w-3" />
                      下载更新
                    </Button>
                  )}
                  {appUpdateStatus === "ready" && availableAppUpdate && (
                    <Button
                      variant="primary"
                      size="xs"
                      data-testid="setting-install-update-btn"
                      onClick={handleRequestUpdateRestart}
                    >
                      <RefreshCw className="mr-1 h-3 w-3" />
                      立即重启更新
                    </Button>
                  )}
                  {canCheckUpdate ? (
                    <Button
                      variant={
                        appUpdateStatus === "available" ||
                        appUpdateStatus === "ready" ||
                        appUpdateStatus === "checking" ||
                        appUpdateStatus === "downloading" ||
                        appUpdateStatus === "installing"
                          ? "secondary"
                          : "primary"
                      }
                      size="xs"
                      disabled={
                        appUpdateStatus === "checking" ||
                        appUpdateStatus === "downloading" ||
                        appUpdateStatus === "installing"
                      }
                      data-testid="setting-check-update-btn"
                      onClick={() => void checkForAppUpdate({ trigger: "manual" })}
                    >
                      {appUpdateStatus === "checking" ||
                      appUpdateStatus === "downloading" ||
                      appUpdateStatus === "installing" ? (
                        <Loader2 className="mr-1 h-3 w-3 animate-spin" />
                      ) : appUpdateStatus === "up_to_date" ? (
                        <CheckCircle2 className="mr-1 h-3 w-3" />
                      ) : (
                        <RefreshCw className="mr-1 h-3 w-3" />
                      )}
                      {appUpdateStatus === "checking"
                        ? "检查中..."
                        : appUpdateStatus === "downloading"
                          ? "下载中..."
                          : appUpdateStatus === "installing"
                            ? "安装中..."
                            : "检查更新"}
                    </Button>
                  ) : (
                    <span
                      data-testid="desktop-update-unavailable-hint"
                      className="inline-flex items-center rounded-md border border-subtle bg-elevated px-2.5 py-1 text-[11px] font-medium text-fg-secondary"
                    >
                      当前环境暂不支持在线更新
                    </span>
                  )}
                </div>
              </div>

              {appUpdateStatus === "downloading" && (
                <div className="space-y-1" data-testid="setting-update-progress">
                  <div className="h-1.5 w-full overflow-hidden rounded-full bg-hover">
                    <div
                      className="h-full rounded-full bg-accent transition-all duration-150"
                      style={{ width: `${updatePercent ?? 15}%` }}
                    />
                  </div>
                  <div className="flex items-center justify-between font-code text-[10.5px] text-fg-muted">
                    <span>
                      {appUpdateProgress?.totalBytes
                        ? `${formatUpdateBytes(appUpdateProgress.downloadedBytes)} / ${formatUpdateBytes(appUpdateProgress.totalBytes)}`
                        : appUpdateProgress?.downloadedBytes
                          ? formatUpdateBytes(appUpdateProgress.downloadedBytes)
                          : "准备下载..."}
                    </span>
                    <span>{updatePercent !== null ? `${updatePercent}%` : "下载中"}</span>
                  </div>
                </div>
              )}

              {availableAppUpdate?.notes &&
                (appUpdateStatus === "available" ||
                  appUpdateStatus === "downloading" ||
                  appUpdateStatus === "ready") && (
                  <div
                    data-testid="setting-update-notes"
                    className="rounded-lg border border-subtle bg-elevated px-2.5 py-2 text-[11px] leading-relaxed text-fg-secondary whitespace-pre-line"
                  >
                    <div className="mb-0.5 font-medium text-fg">
                      v{availableAppUpdate.version} 更新说明
                    </div>
                    {availableAppUpdate.notes}
                  </div>
                )}

              {appUpdateError && (
                <div
                  role="alert"
                  data-testid="setting-update-error"
                  className="flex items-start gap-1.5 rounded-lg border border-warn/25 bg-status-warn-bg px-2.5 py-1.5 text-[11px] leading-snug text-status-warn-fg"
                >
                  <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                  <span>{appUpdateError}</span>
                </div>
              )}
            </div>

            {/* 更新策略三选一 */}
            <div className="flex flex-wrap items-center justify-between gap-3 py-3">
              <div className="min-w-0 flex-1">
                <span className="text-xs font-medium text-fg">启动更新模式</span>
              </div>
              <div
                role="radiogroup"
                aria-label="启动更新模式"
                className="inline-grid shrink-0 grid-cols-3 gap-1 rounded-lg border border-subtle bg-elevated p-1"
              >
                {UPDATE_CHECK_MODE_OPTIONS.map((opt) => {
                  const selected = updateCheckMode === opt.id;
                  return (
                    <button
                      key={opt.id}
                      type="button"
                      role="radio"
                      aria-checked={selected}
                      data-testid={`update-mode-option-${opt.id}`}
                      onClick={() => setUpdateCheckMode(opt.id)}
                      className={`flex items-center justify-center rounded-md border px-2.5 py-1 text-[11px] font-medium transition hover:bg-hover ${
                        selected
                          ? "border-accent bg-accent-soft text-accent"
                          : "border-transparent bg-transparent text-fg-secondary"
                      }`}
                    >
                      <span>{opt.label}</span>
                    </button>
                  );
                })}
              </div>
            </div>
          </div>
        </div>
      )}

      {confirmingUpdateRestart && availableAppUpdate && (
        <DesktopUpdateRestartConfirmDialog
          version={availableAppUpdate.version}
          installing={appUpdateStatus === "installing"}
          onCancel={() => setConfirmingUpdateRestart(false)}
          onConfirm={() => {
            setConfirmingUpdateRestart(false);
            void installAppUpdate();
          }}
        />
      )}
    </section>
  );
};
