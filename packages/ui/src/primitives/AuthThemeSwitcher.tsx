import React from "react";
import { Monitor, Moon, Sun } from "lucide-react";
import { THEME_PREFERENCE_OPTIONS, type ThemePreference } from "../utils/theme.js";

const THEME_ICONS: Record<ThemePreference, React.FC<{ className?: string }>> = {
  light: Sun,
  dark: Moon,
  system: Monitor
};

export interface AuthThemeSwitcherProps {
  value: ThemePreference;
  onChange: (next: ThemePreference) => void;
  compact?: boolean;
  className?: string;
}

/**
 * 登录与认证页浮动三档主题切换控件（浅色 / 深色 / 跟随系统）。
 * 采用轻雾磨砂胶囊表面，供 Web/桌面端登录页与中控门户认证页共享复用。
 * @author ding.shichen
 */
export const AuthThemeSwitcher: React.FC<AuthThemeSwitcherProps> = ({
  value,
  onChange,
  compact = false,
  className = ""
}) => (
  <div
    role="group"
    aria-label="主题"
    data-testid="auth-theme-switcher"
    data-no-drag=""
    className={`auth-glass-pill inline-flex items-center gap-0.5 rounded-xl border border-subtle ${
      compact ? "p-0.5" : "p-1"
    } ${className}`.trim()}
  >
    {THEME_PREFERENCE_OPTIONS.map(({ id, label }) => {
      const Icon = THEME_ICONS[id];
      const selected = value === id;
      return (
        <button
          key={id}
          type="button"
          aria-label={label}
          aria-pressed={selected}
          data-testid={`auth-theme-option-${id}`}
          onClick={() => onChange(id)}
          className={`inline-flex cursor-pointer items-center justify-center gap-1 whitespace-nowrap rounded-lg font-medium transition ${
            compact ? "px-2 py-1 text-[11px]" : "px-2.5 py-1 text-xs"
          } ${
            selected
              ? "bg-active text-fg shadow-xs"
              : "text-fg-secondary hover:bg-hover hover:text-fg"
          }`}
        >
          <Icon className={compact ? "h-3 w-3 shrink-0" : "h-3.5 w-3.5 shrink-0"} aria-hidden="true" />
          <span>{label}</span>
        </button>
      );
    })}
  </div>
);
