import React from "react";

export type CardVariant = "elevated" | "sidebar" | "composer" | "dashed" | "glass";
export type CardPadding = "none" | "sm" | "md";

export interface CardProps extends React.HTMLAttributes<HTMLElement> {
  as?: "div" | "section" | "article";
  variant?: CardVariant;
  padding?: CardPadding;
}

const VARIANT_CLASSES: Record<CardVariant, string> = {
  elevated: "bg-elevated border border-subtle",
  sidebar: "bg-sidebar border border-subtle",
  composer: "bg-composer border border-subtle",
  dashed: "bg-sidebar border border-dashed border-strong",
  glass: "auth-glass-card border border-strong"
};

const PADDING_CLASSES: Record<CardPadding, string> = {
  none: "",
  sm: "rounded-xl p-3",
  md: "rounded-2xl p-4"
};

/**
 * 通用表面容器卡片原语组件。
 * @author ding.shichen
 */
export const Card: React.FC<CardProps> = ({
  as: Component = "div",
  variant = "elevated",
  padding = "md",
  className = "",
  children,
  ...rest
}) => (
  <Component
    className={`${VARIANT_CLASSES[variant]} ${PADDING_CLASSES[padding]} ${className}`.trim()}
    {...rest}
  >
    {children}
  </Component>
);
