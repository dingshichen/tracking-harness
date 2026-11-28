import React from "react";

export type ButtonVariant =
  | "primary"
  | "secondary"
  | "ghost"
  | "soft"
  | "danger"
  | "dangerSolid";

export type ButtonSize = "xs" | "sm" | "md" | "icon";

export interface ButtonProps extends React.ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant;
  size?: ButtonSize;
  loading?: boolean;
}

const VARIANT_CLASSES: Record<ButtonVariant, string> = {
  primary: "bg-accent text-on-solid hover:bg-accent-hover",
  secondary: "bg-elevated text-fg border border-subtle hover:bg-hover",
  ghost: "bg-transparent text-fg-secondary hover:bg-hover hover:text-fg",
  soft: "bg-accent-soft text-accent hover:opacity-90",
  danger: "bg-danger/10 text-danger hover:bg-danger/20",
  dangerSolid: "bg-danger-solid text-on-solid hover:bg-danger-solid-hover"
};

const SIZE_CLASSES: Record<ButtonSize, string> = {
  xs: "rounded-lg px-2 py-1 text-[11px]",
  sm: "rounded-lg px-2.5 py-1.5 text-xs",
  md: "rounded-xl px-3.5 py-2 text-xs",
  icon: "rounded-lg p-1.5"
};

/**
 * 通用按钮原语组件，统一交互态、禁用态与语义色主题样式。
 * @author ding.shichen
 */
export const Button = React.forwardRef<HTMLButtonElement, ButtonProps>(
  (
    {
      variant = "secondary",
      size = "sm",
      loading = false,
      disabled = false,
      type = "button",
      className = "",
      children,
      ...rest
    },
    ref
  ) => (
    <button
      ref={ref}
      type={type}
      disabled={disabled || loading}
      aria-busy={loading || undefined}
      className={`inline-flex items-center justify-center gap-1.5 font-medium transition cursor-pointer disabled:cursor-not-allowed disabled:opacity-50 ${VARIANT_CLASSES[variant]} ${SIZE_CLASSES[size]} ${className}`.trim()}
      {...rest}
    >
      {children}
    </button>
  )
);

Button.displayName = "Button";
