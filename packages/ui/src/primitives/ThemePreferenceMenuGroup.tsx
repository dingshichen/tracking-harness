import React from "react";
import { Monitor, Moon, Sun } from "lucide-react";
import { THEME_PREFERENCE_OPTIONS, type ThemePreference } from "../utils/theme.js";

const THEME_ICONS: Record<ThemePreference, React.FC<{ className?: string }>> = {
  light: Sun,
  dark: Moon,
  system: Monitor
};

/**
 * 账户弹出菜单内的三档主题切换控件（浅色 / 深色 / 跟随系统），
 * 供工作台侧栏与中控管理台左侧栏共同复用。
 * @author ding.shichen
 */
export const ThemePreferenceMenuGroup: React.FC<{
  value: ThemePreference;
  onChange: (next: ThemePreference) => void;
}> = ({ value, onChange }) => (
  <div
    role="group"
    aria-label="主题"
    data-testid="sidebar-theme-selector"
    className="grid grid-cols-3 gap-1 rounded-lg border border-subtle bg-sidebar p-1"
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
          data-testid={`sidebar-theme-option-${id}`}
          onClick={() => onChange(id)}
          className={`inline-flex items-center justify-center gap-1 whitespace-nowrap rounded-md px-1.5 py-1 text-[11px] font-medium transition ${
            selected
              ? "bg-active text-fg shadow-xs"
              : "text-fg-secondary hover:bg-hover hover:text-fg"
          }`}
        >
          <Icon className="h-3 w-3 shrink-0" aria-hidden="true" />
          <span>{label}</span>
        </button>
      );
    })}
  </div>
);
