import React, { useEffect, useState } from "react";
import { AlertTriangle, Bell, BatteryCharging, CornerDownLeft, Monitor, Moon, Palette, Sun, Type } from "lucide-react";
import { useHarnessStore } from "../store/useHarnessStore.js";
import {
  FONT_SIZE_PRESET_META,
  getBrowserNotificationPermission,
  requestBrowserNotificationPermission,
  type SendShortcutMode,
  type ThemePreference
} from "../utils/preferences.js";

const THEME_OPTIONS: ReadonlyArray<{
  id: ThemePreference;
  label: string;
  Icon: React.FC<{ className?: string }>;
}> = [
  { id: "light", label: "浅色", Icon: Sun },
  { id: "dark", label: "深色", Icon: Moon },
  { id: "system", label: "跟随系统", Icon: Monitor }
];

const SEND_SHORTCUT_OPTIONS: ReadonlyArray<{
  id: SendShortcutMode;
  label: string;
  hint: string;
}> = [
  { id: "enter", label: "Enter", hint: "Enter 发送 · Shift+Enter 换行" },
  { id: "ctrl_enter", label: "Ctrl+Enter", hint: "Ctrl/Cmd+Enter 发送 · Enter 换行" }
];

/**
 * Settings 弹窗内的「外观与交互偏好」分区：
 * 1) 主题切换（浅色 / 深色 / 跟随系统）；
 * 2) 正文字号缩放（14px / 16px / 18px / 20px）；
 * 3) 发送快捷键（Enter vs Ctrl+Enter，含中文 IME 保护）；
 * 4) 异步任务离屏通知开关；
 * 5) 运行中防休眠开关（仅 Desktop 端显示，Web 云端自动隐藏）。
 *
 * @author ding.shichen
 */
export const AppearancePreferencesSection: React.FC<{
  sectionRef?: React.RefObject<HTMLElement | null>;
}> = ({ sectionRef }) => {
  const {
    themePreference,
    theme,
    fontSizePreset,
    sendShortcut,
    notificationsEnabled,
    preventSleepEnabled,
    preventSleepActive,
    platformBridge,
    setThemePreference,
    setFontSizePreset,
    setSendShortcut,
    setNotificationsEnabled,
    setPreventSleepEnabled
  } = useHarnessStore();

  const isDesktop = Boolean(platformBridge?.isDesktop);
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

  return (
    <section
      ref={sectionRef}
      tabIndex={-1}
      data-testid="settings-appearance-section"
      className="space-y-3 pt-4 outline-none"
      style={{ borderTop: "1px solid var(--border-subtle)" }}
    >
      <div>
        <h3 className="flex items-center gap-1.5 text-sm font-semibold">
          <Palette className="h-3.5 w-3.5" style={{ color: "var(--accent)" }} />
          <span>外观与交互偏好</span>
        </h3>
        <p className="mt-0.5 text-[11px]" style={{ color: "var(--text-secondary)" }}>
          配置主题外观、正文字号缩放、消息发送快捷键与后台任务提醒。
        </p>
      </div>

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        {/* Theme Mode */}
        <div
          className="space-y-2 rounded-xl p-3"
          style={{
            backgroundColor: "var(--bg-sidebar)",
            border: "1px solid var(--border-subtle)"
          }}
        >
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-medium" style={{ color: "var(--text-primary)" }}>
              主题模式
            </span>
            {themePreference === "system" && (
              <span
                data-testid="theme-system-resolved"
                className="font-code text-[10px]"
                style={{ color: "var(--text-muted)" }}
              >
                当前：{theme === "dark" ? "深色" : "浅色"}
              </span>
            )}
          </div>
          <div
            role="radiogroup"
            aria-label="主题模式"
            className="grid grid-cols-3 gap-1 rounded-lg p-1"
            style={{ backgroundColor: "var(--bg-elevated)" }}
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
                  className="flex items-center justify-center gap-1.5 rounded-md px-2 py-1.5 text-[11px] font-medium transition hover:bg-[var(--bg-hover)]"
                  style={{
                    backgroundColor: selected ? "var(--accent-soft)" : "transparent",
                    color: selected ? "var(--accent)" : "var(--text-secondary)",
                    border: selected
                      ? "1px solid var(--accent)"
                      : "1px solid transparent"
                  }}
                >
                  <Icon className="h-3 w-3 shrink-0" />
                  <span>{label}</span>
                </button>
              );
            })}
          </div>
          <p className="text-[10.5px] leading-snug" style={{ color: "var(--text-muted)" }}>
            跟随系统会在操作系统切换浅色/深色模式时自动同步界面主题。
          </p>
        </div>

        {/* Prose Font Scale */}
        <div
          className="space-y-2 rounded-xl p-3"
          style={{
            backgroundColor: "var(--bg-sidebar)",
            border: "1px solid var(--border-subtle)"
          }}
        >
          <div className="flex items-center justify-between gap-2">
            <span className="flex items-center gap-1.5 text-xs font-medium" style={{ color: "var(--text-primary)" }}>
              <Type className="h-3.5 w-3.5" style={{ color: "var(--text-secondary)" }} />
              <span>正文字号大小</span>
            </span>
            <span className="font-code text-[10px]" style={{ color: "var(--text-muted)" }}>
              {FONT_SIZE_PRESET_META.find((item) => item.id === fontSizePreset)?.pxLabel ?? "16px"}
            </span>
          </div>
          <div
            role="radiogroup"
            aria-label="正文字号大小"
            className="grid grid-cols-4 gap-1 rounded-lg p-1"
            style={{ backgroundColor: "var(--bg-elevated)" }}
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
                  className="flex flex-col items-center justify-center rounded-md px-1.5 py-1 text-[11px] font-medium transition hover:bg-[var(--bg-hover)]"
                  style={{
                    backgroundColor: selected ? "var(--accent-soft)" : "transparent",
                    color: selected ? "var(--accent)" : "var(--text-secondary)",
                    border: selected
                      ? "1px solid var(--accent)"
                      : "1px solid transparent"
                  }}
                >
                  <span>{item.label}</span>
                  <span className="font-code text-[9.5px] opacity-80">{item.pxLabel}</span>
                </button>
              );
            })}
          </div>
          <p className="text-[10.5px] leading-snug" style={{ color: "var(--text-muted)" }}>
            同步缩放助手正文、用户气泡、侧边对话与 Markdown 产物字号。
          </p>
        </div>
      </div>

      {/* Send Shortcut */}
      <div
        className="space-y-2 rounded-xl p-3"
        style={{
          backgroundColor: "var(--bg-sidebar)",
          border: "1px solid var(--border-subtle)"
        }}
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="flex items-center gap-1.5 text-xs font-medium" style={{ color: "var(--text-primary)" }}>
            <CornerDownLeft className="h-3.5 w-3.5" style={{ color: "var(--text-secondary)" }} />
            <span>消息发送快捷键</span>
          </span>
          <span className="text-[10.5px]" style={{ color: "var(--text-muted)" }}>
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
                className="flex flex-col items-start gap-0.5 rounded-lg px-3 py-2 text-left transition hover:bg-[var(--bg-hover)]"
                style={{
                  backgroundColor: selected ? "var(--accent-soft)" : "var(--bg-elevated)",
                  color: "var(--text-primary)",
                  border: selected
                    ? "1px solid var(--accent)"
                    : "1px solid var(--border-subtle)"
                }}
              >
                <span
                  className="font-code text-xs font-semibold"
                  style={{ color: selected ? "var(--accent)" : "var(--text-primary)" }}
                >
                  {opt.label}
                </span>
                <span className="text-[10.5px]" style={{ color: "var(--text-secondary)" }}>
                  {opt.hint}
                </span>
              </button>
            );
          })}
        </div>
      </div>

      {/* Notifications & Desktop Prevent Sleep */}
      <div className="space-y-2">
        <div
          className="flex items-start justify-between gap-3 rounded-xl p-3"
          style={{
            backgroundColor: "var(--bg-sidebar)",
            border: "1px solid var(--border-subtle)"
          }}
        >
          <div className="min-w-0 space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <Bell className="h-3.5 w-3.5 shrink-0" style={{ color: "var(--text-secondary)" }} />
              <span className="text-xs font-medium" style={{ color: "var(--text-primary)" }}>
                任务状态通知
              </span>
              {!isDesktop && (
                <span
                  data-testid="browser-notification-permission-badge"
                  data-permission-state={browserPermission}
                  className="font-code rounded px-1.5 py-0.5 text-[10px]"
                  style={{
                    backgroundColor:
                      browserPermission === "granted"
                        ? "var(--accent-soft)"
                        : browserPermission === "denied"
                          ? "var(--status-warn-bg)"
                          : "var(--bg-elevated)",
                    color:
                      browserPermission === "granted"
                        ? "var(--accent)"
                        : browserPermission === "denied"
                          ? "var(--status-warn-fg)"
                          : "var(--text-muted)",
                    ...(browserPermission === "denied"
                      ? {
                          border: "1px solid color-mix(in srgb, var(--status-warn-fg) 24%, transparent)"
                        }
                      : {})
                  }}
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
            <p className="text-[10.5px] leading-snug" style={{ color: "var(--text-muted)" }}>
              当窗口失焦且助手需要审批、澄清、浏览器接管、执行完成或失败时发送提醒。
            </p>
            {!isDesktop && notificationsEnabled && browserPermission === "default" && (
              <button
                type="button"
                data-testid="request-notification-permission-btn"
                onClick={() => void handleRequestBrowserPermission()}
                className="mt-1 rounded-md px-2 py-1 text-[10.5px] font-medium text-white transition hover:opacity-90"
                style={{ backgroundColor: "var(--accent)" }}
              >
                允许浏览器通知
              </button>
            )}
            {!isDesktop && notificationsEnabled && browserPermission === "denied" && (
              <div
                role="status"
                data-testid="browser-notification-denied-hint"
                className="mt-1.5 flex items-start gap-1.5 rounded-lg px-2.5 py-1.5 text-[10.5px] leading-snug"
                style={{
                  backgroundColor: "var(--status-warn-bg)",
                  color: "var(--status-warn-fg)",
                  border: "1px solid color-mix(in srgb, var(--status-warn-fg) 24%, transparent)"
                }}
              >
                <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                <span>
                  当前站点通知权限已被浏览器拦截。请点击地址栏左侧的站点权限图标，将「通知」改为「允许」并刷新页面后即可恢复提醒。
                </span>
              </div>
            )}
          </div>
          <button
            type="button"
            role="switch"
            aria-checked={notificationsEnabled}
            aria-label="开启异步任务状态通知"
            data-testid="setting-notifications-toggle"
            onClick={() => void handleToggleNotifications()}
            className="relative inline-flex h-5 w-9 shrink-0 items-center rounded-full p-0.5 transition"
            style={{
              backgroundColor: notificationsEnabled
                ? !isDesktop && browserPermission === "denied"
                  ? "var(--status-warn-fg)"
                  : "var(--accent)"
                : "var(--border-strong)"
            }}
          >
            <span
              className={`h-4 w-4 rounded-full bg-white shadow-sm transition-transform ${
                notificationsEnabled ? "translate-x-4" : "translate-x-0"
              }`}
            />
          </button>
        </div>

        {isDesktop && (
          <div
            data-testid="desktop-prevent-sleep-row"
            className="flex items-start justify-between gap-3 rounded-xl p-3"
            style={{
              backgroundColor: "var(--bg-sidebar)",
              border: "1px solid var(--border-subtle)"
            }}
          >
            <div className="min-w-0 space-y-1">
              <div className="flex flex-wrap items-center gap-2">
                <BatteryCharging
                  className="h-3.5 w-3.5 shrink-0"
                  style={{ color: preventSleepActive ? "var(--accent)" : "var(--text-secondary)" }}
                />
                <span className="text-xs font-medium" style={{ color: "var(--text-primary)" }}>
                  运行时防止系统休眠
                </span>
                {preventSleepActive && (
                  <span
                    data-testid="prevent-sleep-active-badge"
                    className="font-code rounded px-1.5 py-0.5 text-[10px] font-medium"
                    style={{
                      backgroundColor: "var(--accent-soft)",
                      color: "var(--accent)"
                    }}
                  >
                    已激活
                  </span>
                )}
              </div>
              <p className="text-[10.5px] leading-snug" style={{ color: "var(--text-muted)" }}>
                本地助手执行任务期间保持电脑唤醒；任务空闲、暂停或中止后自动释放。
              </p>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={preventSleepEnabled}
              aria-label="运行任务期间防止系统休眠"
              data-testid="setting-prevent-sleep-toggle"
              onClick={() => setPreventSleepEnabled(!preventSleepEnabled)}
              className="relative inline-flex h-5 w-9 shrink-0 items-center rounded-full p-0.5 transition"
              style={{
                backgroundColor: preventSleepEnabled ? "var(--accent)" : "var(--border-strong)"
              }}
            >
              <span
                className={`h-4 w-4 rounded-full bg-white shadow-sm transition-transform ${
                  preventSleepEnabled ? "translate-x-4" : "translate-x-0"
                }`}
              />
            </button>
          </div>
        )}
      </div>
    </section>
  );
};
