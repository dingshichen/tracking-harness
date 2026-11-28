import React from "react";

export type BadgeTone =
  | "neutral"
  | "success"
  | "warn"
  | "danger"
  | "accent"
  | "soft"
  | "elevated";

export type BadgeSize = "xs" | "sm";

export interface BadgeProps extends React.HTMLAttributes<HTMLSpanElement> {
  tone?: BadgeTone;
  size?: BadgeSize;
  pill?: boolean;
  mono?: boolean;
}

const TONE_CLASSES: Record<BadgeTone, string> = {
  neutral: "bg-status-neutral-bg text-status-neutral-fg",
  success: "bg-status-success-bg text-status-success-fg",
  warn: "bg-status-warn-bg text-status-warn-fg",
  danger: "bg-status-danger-bg text-status-danger-fg",
  accent: "bg-status-accent-bg text-status-accent-fg",
  soft: "bg-accent-soft text-accent",
  elevated: "bg-elevated text-fg-secondary border border-subtle"
};

const SIZE_CLASSES: Record<BadgeSize, string> = {
  xs: "px-1.5 py-0.5 text-[10px]",
  sm: "px-2 py-0.5 text-[11px]"
};

/**
 * 通用状态标签 / 徽章原语组件。
 * @author ding.shichen
 */
export const Badge: React.FC<BadgeProps> = ({
  tone = "neutral",
  size = "sm",
  pill = false,
  mono = false,
  className = "",
  children,
  ...rest
}) => (
  <span
    className={`inline-flex shrink-0 items-center gap-1 whitespace-nowrap font-medium ${
      mono ? "font-code " : ""
    }${pill ? "rounded-full" : "rounded-md"} ${SIZE_CLASSES[size]} ${TONE_CLASSES[tone]} ${className}`.trim()}
    {...rest}
  >
    {children}
  </span>
);
