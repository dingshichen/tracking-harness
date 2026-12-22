import React from "react";

export type SidebarListRowSize = "nav" | "session" | "compact";
export type SidebarListRowTone = "primary" | "secondary" | "muted";
export type SidebarListRowAlign = "center" | "start";

export interface SidebarListRowProps {
  /** 行尺寸预设：nav（顶部主入口）、session（会话列表）、compact（分组与分段标题）。 */
  size?: SidebarListRowSize;
  /** 是否处于当前激活选中态（由最外层整行渲染 bg-active）。 */
  active?: boolean;
  /** 非选中态下是否强制保持高亮底色（如行内弹出菜单展开时）。 */
  highlighted?: boolean;
  /** 是否启用整行 hover 背景高亮。 */
  hoverable?: boolean;
  /** 主区域文字层级。 */
  tone?: SidebarListRowTone;
  /** 主区域内部对齐方式（含多行预览/头像的会话行可用 start）。 */
  mainAlign?: SidebarListRowAlign;
  onClick?: React.MouseEventHandler<HTMLButtonElement>;
  onKeyDown?: React.KeyboardEventHandler<HTMLButtonElement>;
  onContextMenu?: React.MouseEventHandler<HTMLDivElement>;
  ariaLabel?: string;
  ariaExpanded?: boolean;
  title?: string;
  mainTestId?: string;
  mainGapClassName?: string;
  mainClassName?: string;
  leading?: React.ReactNode;
  children?: React.ReactNode;
  /** 主点击区末尾的只读附属元素（如状态徽标、IM 未读点），随主点击区一起响应点击。 */
  mainTrailing?: React.ReactNode;
  /** 右侧独立操作区（如「…」、新建临时会话、预设、Worktree、分组设置、「+」），统一落在整行圆角容器内。 */
  actions?: React.ReactNode;
  /** 行内重命名编辑态内容；传入时替代主按钮与操作区渲染。 */
  editingContent?: React.ReactNode;
  "data-session-id"?: string;
  "data-testid"?: string;
  className?: string;
}

const MAIN_PADDING_WITH_ACTIONS: Record<SidebarListRowSize, string> = {
  nav: "pl-2.5 pr-1 py-1.5",
  session: "pl-2.5 pr-1 py-1.5",
  compact: "pl-2 pr-1 py-1"
};

const MAIN_PADDING_NO_ACTIONS: Record<SidebarListRowSize, string> = {
  nav: "px-2.5 py-1.5",
  session: "px-2.5 py-1.5",
  compact: "px-2 py-1"
};

const MAIN_TEXT_CLASSES: Record<SidebarListRowSize, string> = {
  nav: "text-sm font-medium",
  session: "text-[13px]",
  compact: "text-[11px] font-medium tracking-wide"
};

const MAIN_DEFAULT_GAP_CLASSES: Record<SidebarListRowSize, string> = {
  nav: "gap-2.5",
  session: "gap-2",
  compact: "gap-1.5"
};

const TONE_CLASSES: Record<SidebarListRowTone, string> = {
  primary: "text-fg",
  secondary: "text-fg-secondary group-hover/row:text-fg",
  muted: "text-fg-muted"
};

const ACTIONS_CONTAINER_CLASSES: Record<SidebarListRowSize, string> = {
  nav: "flex shrink-0 items-center gap-0.5 pr-1.5",
  session: "flex shrink-0 items-center gap-0.5 pr-1.5",
  compact: "flex shrink-0 items-center gap-0.5 pr-1"
};

const ROW_HEIGHT_CLASSES: Record<SidebarListRowSize, string> = {
  nav: "",
  session: "",
  compact: "min-h-6.5"
};

/**
 * 侧栏统一列表行组件：由最外层圆角容器独占 hover 与 active 背景，
 * 确保主点击区与右侧所有操作按钮始终处在同一块高亮背景内部，避免背景错位或出现缝隙。
 *
 * @author ding.shichen
 */
export const SidebarListRow: React.FC<SidebarListRowProps> = ({
  size = "session",
  active = false,
  highlighted = false,
  hoverable = true,
  tone = "secondary",
  mainAlign = "center",
  onClick,
  onKeyDown,
  onContextMenu,
  ariaLabel,
  ariaExpanded,
  title,
  mainTestId,
  mainGapClassName,
  mainClassName = "",
  leading,
  children,
  mainTrailing,
  actions,
  editingContent,
  "data-session-id": dataSessionId,
  "data-testid": dataTestId,
  className = ""
}) => {
  const hasActions = Boolean(actions);
  const isEditing = Boolean(editingContent);
  const surfaceClass = active
    ? "bg-active"
    : highlighted
      ? "bg-hover"
      : hoverable && !isEditing
        ? "bg-transparent hover:bg-hover"
        : "bg-transparent";
  const mainPaddingClass = hasActions
    ? MAIN_PADDING_WITH_ACTIONS[size]
    : MAIN_PADDING_NO_ACTIONS[size];
  const alignClass = mainAlign === "start" ? "items-start" : "items-center";
  const gapClass = mainGapClassName ?? MAIN_DEFAULT_GAP_CLASSES[size];

  return (
    <div
      data-session-id={dataSessionId}
      data-testid={dataTestId}
      onContextMenu={onContextMenu}
      className={`group/row relative flex items-center rounded-lg transition ${ROW_HEIGHT_CLASSES[size]} ${surfaceClass} ${className}`.trim()}
    >
      {active && !isEditing && (
        <span
          aria-hidden="true"
          data-testid="sidebar-row-active-indicator"
          className="pointer-events-none absolute left-0 top-1/2 h-4 w-[2.5px] -translate-y-1/2 rounded-r-full bg-accent"
        />
      )}
      {isEditing ? (
        <div className="w-full px-1 py-0.5">{editingContent}</div>
      ) : (
        <>
          <button
            type="button"
            data-testid={mainTestId}
            aria-label={ariaLabel}
            aria-expanded={ariaExpanded}
            title={title}
            onClick={onClick}
            onKeyDown={onKeyDown}
            className={`flex min-w-0 flex-1 ${alignClass} ${gapClass} rounded-lg ${mainPaddingClass} text-left transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent ${MAIN_TEXT_CLASSES[size]} ${active ? "font-medium text-fg" : TONE_CLASSES[tone]} ${mainClassName}`.trim()}
          >
            {leading}
            {children}
            {mainTrailing}
          </button>
          {hasActions && (
            <div className={ACTIONS_CONTAINER_CLASSES[size]}>{actions}</div>
          )}
        </>
      )}
    </div>
  );
};

export interface SidebarRowActionButtonProps
  extends React.ButtonHTMLAttributes<HTMLButtonElement> {
  size?: "sm" | "xs";
  tone?: "muted" | "secondary" | "accent";
  /** 是否仅在整行悬停或聚焦时显现。 */
  revealOnHover?: boolean;
}

const ACTION_SIZE_CLASSES: Record<NonNullable<SidebarRowActionButtonProps["size"]>, string> = {
  sm: "rounded-md p-1",
  xs: "rounded p-0.5"
};

const ACTION_TONE_CLASSES: Record<NonNullable<SidebarRowActionButtonProps["tone"]>, string> = {
  muted: "text-fg-muted hover:text-fg",
  secondary: "text-fg-secondary hover:text-fg",
  accent: "text-accent hover:text-accent"
};

/**
 * 侧栏行内右侧操作按钮：自身仅提供轻量的行内反馈（bg-status-neutral-bg），
 * 不使用 hover:bg-hover，以免在行外画出第二块背景。
 *
 * @author ding.shichen
 */
export const SidebarRowActionButton = React.forwardRef<
  HTMLButtonElement,
  SidebarRowActionButtonProps
>(
  (
    {
      size = "sm",
      tone = "muted",
      revealOnHover = false,
      type = "button",
      className = "",
      children,
      ...rest
    },
    ref
  ) => {
    const revealCls = revealOnHover
      ? "opacity-0 group-hover/row:opacity-100 group-focus-within/row:opacity-100 focus:opacity-100"
      : "";
    return (
      <button
        ref={ref}
        type={type}
        className={`inline-flex shrink-0 items-center justify-center cursor-pointer transition hover:bg-status-neutral-bg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent disabled:cursor-not-allowed disabled:opacity-50 ${ACTION_SIZE_CLASSES[size]} ${ACTION_TONE_CLASSES[tone]} ${revealCls} ${className}`.trim()}
        {...rest}
      >
        {children}
      </button>
    );
  }
);

SidebarRowActionButton.displayName = "SidebarRowActionButton";
