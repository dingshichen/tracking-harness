import React from "react";

export type ControlSurface = "elevated" | "composer" | "sidebar";
export type ControlSize = "xs" | "sm" | "md";

export const SURFACE_CLASSES: Record<ControlSurface, string> = {
  elevated: "bg-elevated",
  composer: "bg-composer",
  sidebar: "bg-sidebar"
};

export const CONTROL_SIZE_CLASSES: Record<ControlSize, string> = {
  xs: "rounded-lg px-2 py-1 text-[11px]",
  sm: "rounded-lg px-2.5 py-1.5 text-xs",
  md: "rounded-xl px-3 py-2 text-xs"
};

export const BASE_CONTROL_CLASSES =
  "border border-strong text-fg outline-none transition focus:border-accent focus-visible:ring-2 focus-visible:ring-accent/30 disabled:cursor-not-allowed disabled:opacity-60";

export interface InputProps extends React.InputHTMLAttributes<HTMLInputElement> {
  surface?: ControlSurface;
  controlSize?: ControlSize;
  fullWidth?: boolean;
}

/**
 * 通用文本输入框原语组件。
 * @author ding.shichen
 */
export const Input = React.forwardRef<HTMLInputElement, InputProps>(
  (
    {
      surface = "elevated",
      controlSize = "sm",
      fullWidth = false,
      className = "",
      ...rest
    },
    ref
  ) => (
    <input
      ref={ref}
      className={`${fullWidth ? "w-full " : ""}${BASE_CONTROL_CLASSES} placeholder:text-fg-muted ${SURFACE_CLASSES[surface]} ${CONTROL_SIZE_CLASSES[controlSize]} ${className}`.trim()}
      {...rest}
    />
  )
);

Input.displayName = "Input";

export interface TextareaProps extends React.TextareaHTMLAttributes<HTMLTextAreaElement> {
  surface?: ControlSurface;
  controlSize?: ControlSize;
  fullWidth?: boolean;
}

/**
 * 通用多行文本输入框原语组件。
 * @author ding.shichen
 */
export const Textarea = React.forwardRef<HTMLTextAreaElement, TextareaProps>(
  (
    {
      surface = "elevated",
      controlSize = "sm",
      fullWidth = false,
      className = "",
      ...rest
    },
    ref
  ) => (
    <textarea
      ref={ref}
      className={`${fullWidth ? "w-full " : ""}${BASE_CONTROL_CLASSES} placeholder:text-fg-muted ${SURFACE_CLASSES[surface]} ${CONTROL_SIZE_CLASSES[controlSize]} ${className}`.trim()}
      {...rest}
    />
  )
);

Textarea.displayName = "Textarea";
