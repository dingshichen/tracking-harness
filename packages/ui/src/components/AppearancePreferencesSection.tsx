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
    preventSleepActive,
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
          <p className="mt-0.5 text-[11px] text-fg-secondary">
            配置主题外观、正文字号缩放、对话视图密度、消息发送快捷键与后台任务提醒。
          </p>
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
                    data-testid={`font-size-option-${item.id}`}
                    onClick={() => setFontSizePreset(item.id)}
                    className={`flex flex-col items-center justify-center rounded-md px-2 py-1 text-[11px] font-medium transition hover:bg-hover border ${
                      selected
                        ? "bg-accent-soft text-accent border-accent"
                        : "bg-transparent text-fg-secondary border-transparent"
                    }`}
                  >
                    <span>{item.label}</span>
                    <span className="font-code text-[9.5px] opacity-80">{item.pxLabel}</span>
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
            <div className="min-w-0 flex-1 space-y-0.5">
              <div className="flex items-center gap-1.5">
                <Eye className="h-3.5 w-3.5 text-fg-secondary" />
                <span className="text-xs font-medium text-fg">对话视图密度</span>
                <span className="font-code text-[10px] text-fg-muted">Ctrl+O</span>
              </div>
              <p className="text-[11px] leading-snug text-fg-muted">
                {VIEW_DENSITY_OPTIONS.find((item) => item.id === viewDensity)?.description ??
                  "按需折叠工具胶囊与思考过程（默认）"}
              </p>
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
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="flex items-center gap-1.5 text-xs font-medium text-fg">
                <CornerDownLeft className="h-3.5 w-3.5 text-fg-secondary" />
                <span>消息发送快捷键</span>
              </span>
              <span className="text-[10.5px] text-fg-muted">
                已启用中文 IME 输入法候选回车保护
              </span>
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
                <span className="text-xs font-medium text-fg">任务状态通知</span>
                {!isDesktop && (
                  <span
                    data-testid="browser-notification-permission-badge"
                    data-permission-state={browserPermission}
                    className={`font-code rounded px-1.5 py-0.5 text-[10px] ${
                      browserPermission === "granted"
                        ? "bg-accent-soft text-accent"
                        : browserPermission === "denied"
                          ? "bg-status-warn-bg text-status-warn-fg border border-warn/25"
                          : "bg-elevated text-fg-muted"
                    }`}
                  >
                    {browserPermission === "granted"
                      ? "浏览器已允许"
                      : browserPermission === "denied"
                        ? "浏览器已拦截"
                        : browserPermission === "default"
                          ? "需要授权"
                          : "浏览器不支持通知 API"}
                  </span>
                )}
              </div>
              <p className="text-[11px] leading-snug text-fg-muted">
                当窗口失焦且助手需要审批、澄清、浏览器接管、执行完成或失败时发送提醒。
              </p>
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
              {!isDesktop && notificationsEnabled && browserPermission === "denied" && (
                <div
                  role="status"
                  data-testid="browser-notification-denied-hint"
                  className="mt-1.5 flex items-start gap-1.5 rounded-lg px-2.5 py-1.5 text-[10.5px] leading-snug bg-status-warn-bg text-status-warn-fg border border-warn/25"
                >
                  <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                  <span>
                    当前站点通知权限已被浏览器拦截。请点击地址栏左侧的站点权限图标，将「通知」改为「允许」并刷新页面后即可恢复提醒。
                  </span>
                </div>
              )}
            </div>
            <Switch
              checked={notificationsEnabled}
              tone={!isDesktop && browserPermission === "denied" ? "warn" : "accent"}
              onCheckedChange={() => void handleToggleNotifications()}
              aria-label="开启异步任务状态通知"
              data-testid="setting-notifications-toggle"
            />
          </div>

          {/* Desktop Prevent Sleep */}
          {isDesktop && (
            <div
              data-testid="desktop-prevent-sleep-row"
              data-setting-anchor="appearance-prevent-sleep"
              className={`flex items-start justify-between gap-3 py-3 ${anchorHighlightClass(highlightedAnchor === "appearance-prevent-sleep")}`}
            >
              <div className="min-w-0 flex-1 space-y-1">
                <div className="flex flex-wrap items-center gap-2">
                  <BatteryCharging
                    className={`h-3.5 w-3.5 shrink-0 ${preventSleepActive ? "text-accent" : "text-fg-secondary"}`}
                  />
                  <span className="text-xs font-medium text-fg">运行时防止系统休眠</span>
                  {preventSleepActive && (
                    <Badge data-testid="prevent-sleep-active-badge" tone="soft" size="xs" mono>
                      已激活
                    </Badge>
                  )}
                </div>
                <p className="text-[11px] leading-snug text-fg-muted">
                  本地助手执行任务期间保持电脑唤醒；任务空闲、暂停或中止后自动释放。
                </p>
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
                    <span className="text-xs font-medium text-fg">客户端版本与手动更新</span>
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
                  <p
                    data-testid="desktop-update-status-text"
                    className="text-[11px] leading-snug text-fg-muted"
                  >
                    {appUpdateStatus === "checking"
                      ? "正在向中控服务检查最新版本..."
                      : appUpdateStatus === "downloading"
                        ? `正在下载 v${availableAppUpdate?.version ?? ""} 更新包并校验签名...`
                        : appUpdateStatus === "ready"
                          ? `新版本 v${availableAppUpdate?.version ?? ""} 已下载完成，重启应用后生效。`
                          : appUpdateStatus === "installing"
                            ? "正在停止本地服务并安装更新，应用即将重启..."
                            : appUpdateStatus === "available"
                              ? `检测到新版本 v${availableAppUpdate?.version ?? ""}，可立即下载并更新。`
                              : appUpdateStatus === "up_to_date"
                                ? `当前已是最新版本（v${displayAppVersion}）。`
                                : appUpdateLastCheckedAt
                                  ? `上次检查时间：${new Date(appUpdateLastCheckedAt).toLocaleString("zh-CN")}`
                                  : "可随时手动检查更新，不受自动检查模式限制。"}
                  </p>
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
                  <Button
                    variant={
                      appUpdateStatus === "available" || appUpdateStatus === "ready"
                        ? "secondary"
                        : "primary"
                    }
                    size="xs"
                    disabled={
                      !canCheckUpdate ||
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
            <div className="space-y-2 py-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-xs font-medium text-fg">启动更新模式</span>
                <span className="text-[10.5px] text-fg-muted">打开客户端时按此模式处理版本更新</span>
              </div>
              <div
                role="radiogroup"
                aria-label="启动更新模式"
                className="grid grid-cols-1 gap-2 sm:grid-cols-3"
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
                      className={`flex flex-col items-start gap-0.5 rounded-lg border px-3 py-2 text-left text-fg transition hover:bg-hover ${
                        selected ? "border-accent bg-accent-soft" : "border-subtle bg-elevated"
                      }`}
                    >
                      <span
                        className={`text-xs font-semibold ${selected ? "text-accent" : "text-fg"}`}
                      >
                        {opt.label}
                      </span>
                      <span className="text-[10.5px] leading-snug text-fg-secondary">
                        {opt.description}
                      </span>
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
