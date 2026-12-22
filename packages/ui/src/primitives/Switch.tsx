import React from "react";

export interface SwitchProps
  extends Omit<React.ButtonHTMLAttributes<HTMLButtonElement>, "onChange" | "role" | "type"> {
  checked: boolean;
  onCheckedChange: (next: boolean) => void;
  tone?: "accent" | "warn";
  "aria-label": string;
}

/**
 * 通用开关原语组件，统一交互、无障碍属性与语义色主题样式。
 * @author ding.shichen
 */
export const Switch: React.FC<SwitchProps> = ({
  checked,
  onCheckedChange,
  tone = "accent",
  className = "",
  style,
  onClick,
  ...rest
}) => (
  <button
    type="button"
    role="switch"
    aria-checked={checked}
    onClick={(event) => {
      onClick?.(event);
      if (!event.defaultPrevented) {
        onCheckedChange(!checked);
      }
    }}
    className={`relative inline-flex h-5 w-9 shrink-0 cursor-pointer items-center rounded-full p-0.5 outline-none transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/70 focus-visible:ring-offset-1 focus-visible:ring-offset-elevated disabled:cursor-not-allowed disabled:opacity-50 ${
      checked
        ? tone === "warn"
          ? "bg-warn"
          : "bg-accent"
        : "bg-switch-off ring-1 ring-inset ring-strong"
    } ${className}`.trim()}
    style={style}
    {...rest}
  >
    <span
      aria-hidden
      className={`h-4 w-4 rounded-full bg-on-solid shadow-sm transition-transform ${
        checked ? "translate-x-4" : "translate-x-0"
      }`}
    />
  </button>
);
