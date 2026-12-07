import React, { createContext, useContext } from "react";
import { Maximize2, Minimize2, PanelLeftOpen } from "lucide-react";
import type { IPlatformBridge } from "../bridge/platform-bridge.js";
import { Button } from "../primitives/index.js";
import { useHarnessStore, type ExpandedWorkbenchPane } from "../store/useHarnessStore.js";
import { DesktopWindowControls } from "./DesktopWindowControls.js";

export interface ExpandedPaneChromeContextValue {
  activeExpandedPane: ExpandedWorkbenchPane | null;
  platformBridge: IPlatformBridge | null;
  showLeftSidebarExpandButton: boolean;
  onOpenLeftSidebar: (() => void) | null;
}

const DEFAULT_EXPANDED_PANE_CHROME: ExpandedPaneChromeContextValue = {
  activeExpandedPane: null,
  platformBridge: null,
  showLeftSidebarExpandButton: false,
  onOpenLeftSidebar: null
};

export const ExpandedPaneChromeContext = createContext<ExpandedPaneChromeContextValue>(
  DEFAULT_EXPANDED_PANE_CHROME
);

/**
 * 为处于 Workbench 主舞台内的各个查看面下发统一的展开态外框能力（左栏展开按钮、桌面端窗口控制等）。
 * @author ding.shichen
 */
export const ExpandedPaneChromeProvider: React.FC<{
  value: ExpandedPaneChromeContextValue;
  children: React.ReactNode;
}> = ({ value, children }) => (
  <ExpandedPaneChromeContext.Provider value={value}>
    {children}
  </ExpandedPaneChromeContext.Provider>
);

/**
 * 统一读取并切换当前查看面的展开态与顶栏配套控件状态。
 * @author ding.shichen
 */
export function useExpandedPane(pane: ExpandedWorkbenchPane) {
  const chrome = useContext(ExpandedPaneChromeContext);
  const storeExpandedPane = useHarnessStore((s) => s.expandedWorkbenchPane);
  const toggleExpandedWorkbenchPane = useHarnessStore((s) => s.toggleExpandedWorkbenchPane);
  const storePlatformBridge = useHarnessStore((s) => s.platformBridge);

  const isExpanded =
    chrome.activeExpandedPane !== null
      ? chrome.activeExpandedPane === pane
      : storeExpandedPane === pane;

  const resolvedBridge = chrome.platformBridge ?? storePlatformBridge;
  const desktopPlatformBridge = resolvedBridge?.isDesktop ? resolvedBridge : null;

  return {
    isExpanded,
    toggleExpanded: () => toggleExpandedWorkbenchPane(pane),
    showLeftSidebarExpandButton: isExpanded && chrome.showLeftSidebarExpandButton,
    onOpenLeftSidebar: chrome.onOpenLeftSidebar,
    desktopPlatformBridge
  };
}

/**
 * 统一的面板顶栏展开 / 退出展开图标按钮（不写「全屏」字样与教学文案）。
 * @author ding.shichen
 */
export const PaneExpandToggleButton: React.FC<{
  pane: ExpandedWorkbenchPane;
  size?: "xs" | "sm";
  className?: string;
}> = ({ pane, size = "xs", className = "" }) => {
  const { isExpanded, toggleExpanded } = useExpandedPane(pane);
  const iconClass = size === "sm" ? "h-3.5 w-3.5" : "h-3.5 w-3.5";

  return (
    <Button
      variant="ghost"
      size={size === "sm" ? "icon" : "iconXs"}
      data-testid={`pane-expand-toggle-${pane}`}
      data-pane-expand-toggle={pane}
      aria-pressed={isExpanded}
      aria-label={isExpanded ? "退出展开" : "展开查看"}
      title={isExpanded ? "退出展开" : "展开"}
      onClick={toggleExpanded}
      className={`shrink-0 text-fg-secondary hover:text-fg ${className}`.trim()}
    >
      {isExpanded ? (
        <Minimize2 className={iconClass} aria-hidden="true" />
      ) : (
        <Maximize2 className={iconClass} aria-hidden="true" />
      )}
    </Button>
  );
};

/**
 * 展开态下当左侧边栏已收起时，在当前查看面顶栏左侧提供与工作台主顶栏一致的呼出按钮。
 * @author ding.shichen
 */
export const ExpandedPaneLeftSidebarButton: React.FC<{
  pane: ExpandedWorkbenchPane;
}> = ({ pane }) => {
  const { showLeftSidebarExpandButton, onOpenLeftSidebar } = useExpandedPane(pane);
  if (!showLeftSidebarExpandButton || !onOpenLeftSidebar) return null;

  return (
    <Button
      variant="ghost"
      size="iconXs"
      data-testid="expanded-pane-open-left-sidebar-btn"
      title="展开左侧导航栏"
      aria-label="展开左侧导航栏"
      onClick={onOpenLeftSidebar}
      className="shrink-0 text-fg-secondary hover:text-fg"
    >
      <PanelLeftOpen className="h-4 w-4" aria-hidden="true" />
    </Button>
  );
};

/**
 * 桌面端展开态下在查看面顶栏最右侧承接唯一窗口控制按钮组。
 * @author ding.shichen
 */
export const ExpandedPaneWindowControls: React.FC<{
  pane: ExpandedWorkbenchPane;
}> = ({ pane }) => {
  const { isExpanded, desktopPlatformBridge } = useExpandedPane(pane);
  if (!isExpanded || !desktopPlatformBridge) return null;

  return (
    <>
      <span aria-hidden="true" className="mx-0.5 h-3.5 w-px shrink-0 bg-subtle" />
      <DesktopWindowControls platformBridge={desktopPlatformBridge} />
    </>
  );
};
