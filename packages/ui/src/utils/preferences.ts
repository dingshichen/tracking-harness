import type {
  IPlatformBridge,
  PlatformNotificationPayload
} from "../bridge/platform-bridge.js";

export type ThemePreference = "light" | "dark" | "system";
export type ResolvedTheme = "light" | "dark";
export type FontSizePreset = "sm" | "md" | "lg" | "xl";
export type SendShortcutMode = "enter" | "ctrl_enter";

export type TaskNotificationKind =
  | "awaiting_approval"
  | "awaiting_clarification"
  | "awaiting_takeover"
  | "completed"
  | "error";

export const UI_PREFS_KEY = "tracking-harness:ui-prefs";

export const UI_PREF_KEYS = [
  "theme",
  "themePreference",
  "fontSizePreset",
  "sendShortcut",
  "notificationsEnabled",
  "preventSleepEnabled",
  "activeSessionId",
  "viewDensity",
  "leftSidebarOpen",
  "rightInspectorOpen"
] as const;

export const FONT_SCALE_FACTORS: Record<FontSizePreset, number> = {
  sm: 0.875,
  md: 1,
  lg: 1.125,
  xl: 1.25
};

export const FONT_SIZE_PRESET_META: ReadonlyArray<{
  id: FontSizePreset;
  label: string;
  pxLabel: string;
}> = [
  { id: "sm", label: "小", pxLabel: "14px" },
  { id: "md", label: "默认", pxLabel: "16px" },
  { id: "lg", label: "大", pxLabel: "18px" },
  { id: "xl", label: "特大", pxLabel: "20px" }
];

export function readStoredUiPrefs(): Partial<
  Record<(typeof UI_PREF_KEYS)[number], unknown>
> {
  try {
    return JSON.parse(globalThis.localStorage?.getItem(UI_PREFS_KEY) ?? "{}");
  } catch {
    return {};
  }
}

/**
 * 解析当前系统主题偏好（prefers-color-scheme: dark）。
 * @author ding.shichen
 */
export function resolveSystemTheme(): ResolvedTheme {
  if (typeof window !== "undefined" && typeof window.matchMedia === "function") {
    try {
      return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
    } catch {
      return "light";
    }
  }
  return "light";
}

export function resolveEffectiveTheme(pref: ThemePreference): ResolvedTheme {
  return pref === "system" ? resolveSystemTheme() : pref;
}

export function applyThemeToDocument(theme: ResolvedTheme): void {
  if (typeof document !== "undefined") {
    document.documentElement.classList.toggle("dark", theme === "dark");
  }
}

/**
 * 将正文字号缩放系数同步至根节点 CSS 变量，统一驱动对话正文、侧边对话与产物预览字体。
 * @author ding.shichen
 */
export function applyFontScaleToDocument(preset: FontSizePreset): void {
  if (typeof document === "undefined") return;
  const factor = FONT_SCALE_FACTORS[preset] ?? 1;
  document.documentElement.style.setProperty("--prose-font-scale", String(factor));
  document.documentElement.dataset.fontScale = preset;
}

export function parseInitialUiPrefs(
  stored = readStoredUiPrefs()
): {
  themePreference: ThemePreference;
  theme: ResolvedTheme;
  fontSizePreset: FontSizePreset;
  sendShortcut: SendShortcutMode;
  notificationsEnabled: boolean;
  preventSleepEnabled: boolean;
} {
  const themePreference: ThemePreference =
    stored.themePreference === "light" ||
    stored.themePreference === "dark" ||
    stored.themePreference === "system"
      ? stored.themePreference
      : stored.theme === "dark"
        ? "dark"
        : "light";

  const theme = resolveEffectiveTheme(themePreference);

  const fontSizePreset: FontSizePreset =
    stored.fontSizePreset === "sm" ||
    stored.fontSizePreset === "md" ||
    stored.fontSizePreset === "lg" ||
    stored.fontSizePreset === "xl"
      ? stored.fontSizePreset
      : "md";

  const sendShortcut: SendShortcutMode =
    stored.sendShortcut === "ctrl_enter" ? "ctrl_enter" : "enter";

  const notificationsEnabled = stored.notificationsEnabled !== false;
  const preventSleepEnabled = stored.preventSleepEnabled !== false;

  return {
    themePreference,
    theme,
    fontSizePreset,
    sendShortcut,
    notificationsEnabled,
    preventSleepEnabled
  };
}

/**
 * 判断当前工作台窗口是否处于前台聚焦态（用于决定是否触发离屏系统通知）。
 * @author ding.shichen
 */
export function isWorkbenchWindowFocused(): boolean {
  if (typeof document === "undefined") return true;
  if (document.hidden) return false;
  if (typeof document.hasFocus === "function") {
    return document.hasFocus();
  }
  return true;
}

export function getBrowserNotificationPermission():
  | NotificationPermission
  | "unsupported" {
  if (typeof window === "undefined" || typeof Notification === "undefined") {
    return "unsupported";
  }
  return Notification.permission;
}

export async function requestBrowserNotificationPermission(): Promise<
  NotificationPermission | "unsupported"
> {
  if (typeof window === "undefined" || typeof Notification === "undefined") {
    return "unsupported";
  }
  if (Notification.permission === "granted" || Notification.permission === "denied") {
    return Notification.permission;
  }
  if (typeof Notification.requestPermission !== "function") {
    return Notification.permission;
  }
  try {
    return await Notification.requestPermission();
  } catch {
    return Notification.permission;
  }
}

/**
 * 为异步任务挂起、完成或异常事件构建统一标题与正文摘要。
 * @author ding.shichen
 */
export function buildTaskNotificationPayload(input: {
  kind: TaskNotificationKind;
  sessionTitle?: string;
  detail?: string;
  sessionId?: string;
}): PlatformNotificationPayload {
  const rawTitle = input.sessionTitle?.trim();
  const sessionLabel = !rawTitle || rawTitle === "New conversation" ? "当前会话" : rawTitle;
  const cleanDetail = input.detail?.replace(/\s+/g, " ").trim();
  const tag = input.sessionId ? `th-${input.kind}-${input.sessionId}` : `th-${input.kind}`;

  switch (input.kind) {
    case "awaiting_approval":
      return {
        title: "需要工具审批 · Tracking Harness",
        body: cleanDetail ? `${sessionLabel}：${cleanDetail}` : `${sessionLabel} 正在等待你审批工具执行。`,
        tag
      };
    case "awaiting_clarification":
      return {
        title: "需要你补充信息 · Tracking Harness",
        body: cleanDetail ? `${sessionLabel}：${cleanDetail}` : `${sessionLabel} 需要你补充信息后继续。`,
        tag
      };
    case "awaiting_takeover":
      return {
        title: "需要人工接管浏览器 · Tracking Harness",
        body: cleanDetail ? `${sessionLabel}：${cleanDetail}` : `${sessionLabel} 需要人工接管浏览器操作。`,
        tag
      };
    case "error":
      return {
        title: "任务执行失败 · Tracking Harness",
        body: cleanDetail ? `${sessionLabel}：${cleanDetail}` : `${sessionLabel} 执行过程中发生错误。`,
        tag
      };
    case "completed":
      return {
        title: "任务已完成 · Tracking Harness",
        body: `${sessionLabel} 已完成运行。`,
        tag
      };
  }
}

export async function dispatchPlatformNotification(
  platformBridge: IPlatformBridge | null,
  payload: PlatformNotificationPayload
): Promise<void> {
  try {
    if (platformBridge?.sendNotification) {
      await platformBridge.sendNotification(payload);
      return;
    }
    if (
      typeof window !== "undefined" &&
      typeof Notification !== "undefined" &&
      Notification.permission === "granted"
    ) {
      const notification = new Notification(payload.title, {
        body: payload.body,
        tag: payload.tag
      });
      notification.onclick = () => {
        try {
          window.focus();
        } catch {
          // 忽略受限环境聚焦异常
        }
        notification.close();
      };
    }
  } catch {
    // 通知发送失败不得阻断会话主流程
  }
}
