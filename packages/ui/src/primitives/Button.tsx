import React from "react";

export type ButtonVariant =
  | "primary"
  | "secondary"
  | "ghost"
  | "soft"
  | "danger"
  | "dangerSolid"
  | "rowAction";

export type ButtonSize = "xs" | "sm" | "md" | "icon" | "iconXs";

export interface ButtonProps extends React.ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant;
  size?: ButtonSize;
  active?: boolean;
  pill?: boolean;
  fullWidth?: boolean;
  loading?: boolean;
  disableTransition?: boolean;
}

const VARIANT_CLASSES: Record<ButtonVariant, string> = {
  primary: "bg-accent text-on-solid hover:bg-accent-hover",
  secondary: "bg-elevated text-fg border border-subtle hover:bg-hover",
  ghost: "bg-transparent text-fg-secondary hover:bg-hover hover:text-fg",
  soft: "bg-accent-soft text-accent hover:opacity-90",
  danger: "bg-danger/10 text-danger hover:bg-danger/20",
  dangerSolid: "bg-danger-solid text-on-solid hover:bg-danger-solid-hover",
  rowAction: "bg-transparent text-fg-secondary hover:bg-status-neutral-bg hover:text-fg"
};

const ACTIVE_VARIANT_CLASSES: Record<ButtonVariant, string> = {
  primary: "bg-accent-hover text-on-solid",
  secondary: "bg-active text-fg border border-strong",
  ghost: "bg-hover text-fg",
  soft: "bg-accent-soft text-accent",
  danger: "bg-danger/20 text-danger",
  dangerSolid: "bg-danger-solid-hover text-on-solid",
  rowAction: "bg-status-neutral-bg text-fg"
};

const SIZE_PADDING_CLASSES: Record<ButtonSize, string> = {
  xs: "px-2 py-1 text-[11px]",
  sm: "px-2.5 py-1.5 text-xs",
  md: "px-3.5 py-2 text-xs",
  icon: "p-1.5",
  iconXs: "p-1"
};

const SIZE_RADIUS_CLASSES: Record<ButtonSize, string> = {
  xs: "rounded-lg",
  sm: "rounded-lg",
  md: "rounded-xl",
  icon: "rounded-lg",
  iconXs: "rounded-lg"
};

/**
 * 通用按钮原语组件，统一交互态、激活态、禁用态与语义色主题样式。
 * @author ding.shichen
 */
export const Button = React.forwardRef<HTMLButtonElement, ButtonProps>(
  (
    {
      variant = "secondary",
      size = "sm",
      active = false,
      pill = false,
      fullWidth = false,
      loading = false,
      disableTransition = false,
      disabled = false,
      type = "button",
      className = "",
      children,
      ...rest
    },
    ref
  ) => {
    const variantCls = active ? ACTIVE_VARIANT_CLASSES[variant] : VARIANT_CLASSES[variant];
    const radiusCls = pill
      ? "rounded-full"
      : variant === "rowAction"
        ? "rounded-md"
        : SIZE_RADIUS_CLASSES[size];
    return (
      <button
        ref={ref}
        type={type}
        disabled={disabled || loading}
        aria-busy={loading || undefined}
        className={`inline-flex items-center justify-center gap-1.5 font-medium outline-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/70 ${disableTransition ? "" : "transition "}cursor-pointer disabled:cursor-not-allowed disabled:opacity-50 ${fullWidth ? "w-full " : ""}${variantCls} ${radiusCls} ${SIZE_PADDING_CLASSES[size]} ${className}`.trim()}
        {...rest}
      >
        {children}
      </button>
    );
  }
);

Button.displayName = "Button";
