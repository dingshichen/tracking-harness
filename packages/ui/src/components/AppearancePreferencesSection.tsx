import React, { useEffect, useState } from "react";
import { Bell, BatteryCharging, CornerDownLeft, Monitor, Moon, Palette, Sun, Type } from "lucide-react";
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
  { id: "light", label: "Light", Icon: Sun },
  { id: "dark", label: "Dark", Icon: Moon },
  { id: "system", label: "System", Icon: Monitor }
];

const SEND_SHORTCUT_OPTIONS: ReadonlyArray<{
  id: SendShortcutMode;
  label: string;
  hint: string;
}> = [
  { id: "enter", label: "Enter", hint: "Enter sends · Shift+Enter newline" },
  { id: "ctrl_enter", label: "Ctrl+Enter", hint: "Ctrl/Cmd+Enter sends · Enter newline" }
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
          <span>Appearance &amp; Preferences</span>
        </h3>
        <p className="mt-0.5 text-[11px]" style={{ color: "var(--text-secondary)" }}>
          Configure theme mode, prose reading scale, message send shortcut, and background alerts.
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
              Theme
            </span>
            {themePreference === "system" && (
              <span
                data-testid="theme-system-resolved"
                className="font-code text-[10px]"
                style={{ color: "var(--text-muted)" }}
              >
                Using {theme}
              </span>
            )}
          </div>
          <div
            role="radiogroup"
            aria-label="Theme mode"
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
            Follow system automatically tracks OS light/dark appearance changes.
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
              <span>Prose Font Size</span>
            </span>
            <span className="font-code text-[10px]" style={{ color: "var(--text-muted)" }}>
              {FONT_SIZE_PRESET_META.find((item) => item.id === fontSizePreset)?.pxLabel ?? "16px"}
            </span>
          </div>
          <div
            role="radiogroup"
            aria-label="Prose font size"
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
            Scales assistant prose, user bubbles, side chat, and Markdown artifacts.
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
            <span>Send Message Shortcut</span>
          </span>
          <span className="text-[10.5px]" style={{ color: "var(--text-muted)" }}>
            IME composition Enter protected
          </span>
        </div>
        <div
          role="radiogroup"
          aria-label="Send message shortcut"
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
                Task Status Notifications
              </span>
              {!isDesktop && (
                <span
                  data-testid="browser-notification-permission-badge"
                  className="font-code rounded px-1.5 py-0.5 text-[10px]"
                  style={{
                    backgroundColor:
                      browserPermission === "granted"
                        ? "var(--accent-soft)"
                        : "var(--bg-elevated)",
                    color:
                      browserPermission === "granted"
                        ? "var(--accent)"
                        : "var(--text-muted)"
                  }}
                >
                  {browserPermission === "granted"
                    ? "Browser allowed"
                    : browserPermission === "denied"
                      ? "Blocked in browser"
                      : browserPermission === "default"
                        ? "Permission needed"
                        : "Browser API unavailable"}
                </span>
              )}
            </div>
            <p className="text-[10.5px] leading-snug" style={{ color: "var(--text-muted)" }}>
              Alert when the window is unfocused and an agent needs approval, clarification, browser takeover, completes, or fails.
            </p>
            {!isDesktop && notificationsEnabled && browserPermission === "default" && (
              <button
                type="button"
                data-testid="request-notification-permission-btn"
                onClick={() => void handleRequestBrowserPermission()}
                className="mt-1 rounded-md px-2 py-1 text-[10.5px] font-medium text-white transition hover:opacity-90"
                style={{ backgroundColor: "var(--accent)" }}
              >
                Allow Browser Notifications
              </button>
            )}
          </div>
          <button
            type="button"
            role="switch"
            aria-checked={notificationsEnabled}
            aria-label="Enable async task notifications"
            data-testid="setting-notifications-toggle"
            onClick={() => void handleToggleNotifications()}
            className="relative inline-flex h-5 w-9 shrink-0 items-center rounded-full p-0.5 transition"
            style={{
              backgroundColor: notificationsEnabled ? "var(--accent)" : "var(--border-strong)"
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
                  Prevent System Sleep While Running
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
                    Active now
                  </span>
                )}
              </div>
              <p className="text-[10.5px] leading-snug" style={{ color: "var(--text-muted)" }}>
                Keep this computer awake while a local agent task is running; automatically released once idle, paused, or aborted.
              </p>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={preventSleepEnabled}
              aria-label="Prevent system sleep while tasks run"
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
