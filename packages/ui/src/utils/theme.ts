export type ThemePreference = "light" | "dark" | "system";
export type ResolvedTheme = "light" | "dark";

export const THEME_PREFERENCE_OPTIONS: ReadonlyArray<{
  id: ThemePreference;
  label: string;
}> = [
  { id: "light", label: "浅色" },
  { id: "dark", label: "深色" },
  { id: "system", label: "跟随系统" }
];

/**
 * 将任意存储值规范化为合法的 ThemePreference，非法值回退至 fallback。
 * @author ding.shichen
 */
export function parseThemePreference(
  value: unknown,
  fallback: ThemePreference = "light"
): ThemePreference {
  if (value === "light" || value === "dark" || value === "system") {
    return value;
  }
  return fallback;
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

/**
 * 根据用户主题偏好解析实际生效的浅色或深色主题。
 * @author ding.shichen
 */
export function resolveEffectiveTheme(pref: ThemePreference): ResolvedTheme {
  return pref === "system" ? resolveSystemTheme() : pref;
}

/**
 * 将已解析的主题同步到文档根节点的 `.dark` 类名。
 * @author ding.shichen
 */
export function applyThemeToDocument(theme: ResolvedTheme): void {
  if (typeof document !== "undefined") {
    document.documentElement.classList.toggle("dark", theme === "dark");
  }
}

/**
 * 订阅系统浅色/深色主题变化事件，返回清理监听的函数。
 * @author ding.shichen
 */
export function subscribeSystemTheme(
  onChange: (theme: ResolvedTheme) => void
): () => void {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return () => {};
  }
  try {
    const query = window.matchMedia("(prefers-color-scheme: dark)");
    const listener = () => {
      onChange(resolveSystemTheme());
    };
    if (typeof query.addEventListener === "function") {
      query.addEventListener("change", listener);
      return () => {
        try {
          query.removeEventListener("change", listener);
        } catch {
          // 忽略受限环境移除监听异常
        }
      };
    }
    if (typeof query.addListener === "function") {
      query.addListener(listener);
      return () => {
        try {
          query.removeListener(listener);
        } catch {
          // 忽略受限环境移除监听异常
        }
      };
    }
    return () => {};
  } catch {
    return () => {};
  }
}
