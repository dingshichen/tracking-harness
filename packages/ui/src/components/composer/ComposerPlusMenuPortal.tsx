import React from "react";
import { createPortal } from "react-dom";
import {
  Check,
  ChevronRight,
  FolderPlus,
  ImagePlus,
  Plug,
  Plus,
  Puzzle,
  Settings,
  Slash
} from "lucide-react";
import type { McpServerConfig, PluginConfig } from "@tracking-harness/protocol";
import type { PlusItem, PlusSubMenuItem } from "./composer-command-utils.js";

export interface ComposerPlusMenuPortalProps {
  plusMenuOpen: boolean;
  isCloudImSession: boolean;
  isCloudMode: boolean;
  plusPortalRef: React.RefObject<HTMLDivElement | null>;
  mainMenuRef: React.RefObject<HTMLDivElement | null>;
  subMenuRef: React.RefObject<HTMLDivElement | null>;
  connectorsBtnRef: React.RefObject<HTMLButtonElement | null>;
  pluginsBtnRef: React.RefObject<HTMLButtonElement | null>;
  mainCoords: { left: number; top: number };
  subCoords: { left: number; top: number; maxHeight?: number };
  visiblePlusItems: PlusItem[];
  subMenu: "connectors" | "plugins" | null;
  subMenuFocused: boolean;
  safeSubHl: number;
  cloudVisibleConnectors: McpServerConfig[];
  pluginsList: PluginConfig[] | undefined;
  activeSubMenuItems: PlusSubMenuItem[];
  setHighlight: (idx: number) => void;
  setSubMenu: (sub: "connectors" | "plugins" | null) => void;
  setSubMenuFocused: (focused: boolean) => void;
  setSubHighlight: (idx: number) => void;
  closePlusMenu: () => void;
  openSubMenu: (item: "connectors" | "plugins", enterFocus: boolean) => void;
  handlePickFiles: () => Promise<void>;
  handlePickFolder: () => Promise<void>;
  setComposerText: (next: string) => void;
  focusComposerInput: (moveCaretToEnd?: boolean) => void;
  itemCls: (menu: "plus" | "at" | "slash", i: number, base: string) => string;
}

/**
 * Portal 渲染的 `+` 上下文扩展主菜单与 Connectors / Plugins 级联子菜单。
 * @author ding.shichen
 */
export const ComposerPlusMenuPortal: React.FC<ComposerPlusMenuPortalProps> = ({
  plusMenuOpen,
  isCloudImSession,
  isCloudMode,
  plusPortalRef,
  mainMenuRef,
  subMenuRef,
  connectorsBtnRef,
  pluginsBtnRef,
  mainCoords,
  subCoords,
  visiblePlusItems,
  subMenu,
  subMenuFocused,
  safeSubHl,
  cloudVisibleConnectors,
  pluginsList,
  activeSubMenuItems,
  setHighlight,
  setSubMenu,
  setSubMenuFocused,
  setSubHighlight,
  closePlusMenu,
  openSubMenu,
  handlePickFiles,
  handlePickFolder,
  setComposerText,
  focusComposerInput,
  itemCls
}) => {
  if (isCloudImSession || !plusMenuOpen) return null;

  const portalNode = (
    <div ref={plusPortalRef} data-plus-menu-portal="true">
      <div
        ref={mainMenuRef}
        role="menu"
        aria-label="上下文扩展菜单"
        data-testid="composer-plus-menu"
        className="slim-scroll w-64 rounded-2xl p-1.5 text-xs bg-elevated border border-strong shadow-popover"
        style={{
          position: "fixed",
          left: mainCoords.left,
          top: mainCoords.top,
          zIndex: 45,
          maxWidth: "calc(100vw - 16px)",
          maxHeight: "calc(100vh - 16px)",
          overflowY: "auto"
        }}
      >
        <button
          type="button"
          role="menuitem"
          onMouseEnter={() => {
            setHighlight(0);
            setSubMenu(null);
            setSubMenuFocused(false);
          }}
          onClick={() => void handlePickFiles()}
          className={itemCls("plus", 0, "flex w-full items-center justify-between rounded-xl px-2.5 py-2")}
        >
          <span className="flex items-center gap-2">
            <ImagePlus className="h-3.5 w-3.5" />
            <span>添加文件或图片</span>
          </span>
          <span className="font-code text-[10px] text-fg-muted">
            Ctrl+U
          </span>
        </button>

        {!isCloudMode && (
          <button
            type="button"
            role="menuitem"
            onMouseEnter={() => {
              const idx = visiblePlusItems.indexOf("folder");
              if (idx >= 0) setHighlight(idx);
              setSubMenu(null);
              setSubMenuFocused(false);
            }}
            onClick={() => void handlePickFolder()}
            className={itemCls(
              "plus",
              Math.max(0, visiblePlusItems.indexOf("folder")),
              "flex w-full items-center justify-between rounded-xl px-2.5 py-2"
            )}
          >
            <span className="flex items-center gap-2">
              <FolderPlus className="h-3.5 w-3.5" />
              <span>添加文件夹</span>
            </span>
          </button>
        )}

        <button
          type="button"
          role="menuitem"
          onMouseEnter={() => {
            const idx = visiblePlusItems.indexOf("slash");
            if (idx >= 0) setHighlight(idx);
            setSubMenu(null);
            setSubMenuFocused(false);
          }}
          onClick={() => {
            closePlusMenu();
            setComposerText("/");
            focusComposerInput(true);
          }}
          className={itemCls(
            "plus",
            Math.max(0, visiblePlusItems.indexOf("slash")),
            "flex w-full items-center justify-between rounded-xl px-2.5 py-2"
          )}
        >
          <span className="flex items-center gap-2">
            <Slash className="h-3.5 w-3.5" />
            <span>斜杠命令</span>
          </span>
        </button>

        <div className="my-1 border-t border-subtle" />

        {visiblePlusItems.includes("connectors") && (
          <button
            ref={connectorsBtnRef}
            type="button"
            role="menuitem"
            aria-haspopup="menu"
            aria-expanded={subMenu === "connectors"}
            onMouseEnter={() => openSubMenu("connectors", false)}
            onClick={() => openSubMenu("connectors", true)}
            className={itemCls(
              "plus",
              Math.max(0, visiblePlusItems.indexOf("connectors")),
              "flex w-full items-center justify-between rounded-xl px-2.5 py-2"
            )}
          >
            <span className="flex items-center gap-2">
              <Plug className="h-3.5 w-3.5" />
              <span>{isCloudMode ? "连接" : "连接器"}</span>
            </span>
            <ChevronRight className="h-3.5 w-3.5" />
          </button>
        )}

        <button
          ref={pluginsBtnRef}
          type="button"
          role="menuitem"
          aria-haspopup="menu"
          aria-expanded={subMenu === "plugins"}
          onMouseEnter={() => openSubMenu("plugins", false)}
          onClick={() => openSubMenu("plugins", true)}
          className={itemCls(
            "plus",
            Math.max(0, visiblePlusItems.indexOf("plugins")),
            "flex w-full items-center justify-between rounded-xl px-2.5 py-2"
          )}
        >
          <span className="flex items-center gap-2">
            <Puzzle className="h-3.5 w-3.5" />
            <span>插件</span>
          </span>
          <ChevronRight className="h-3.5 w-3.5" />
        </button>
      </div>

      {subMenu && (
        <div
          ref={subMenuRef}
          role="menu"
          aria-label={
            subMenu === "connectors"
              ? isCloudMode
                ? "连接子菜单"
                : "连接器子菜单"
              : "插件子菜单"
          }
          data-testid={`composer-plus-submenu-${subMenu}`}
          className="slim-scroll w-56 rounded-2xl p-1.5 text-xs bg-elevated border border-strong shadow-popover"
          style={{
            position: "fixed",
            left: subCoords.left,
            top: subCoords.top,
            zIndex: 46,
            maxWidth: "calc(100vw - 16px)",
            maxHeight: subCoords.maxHeight ? `${subCoords.maxHeight}px` : "calc(100vh - 16px)",
            overflowY: "auto"
          }}
        >
          {subMenu === "connectors" && cloudVisibleConnectors.length === 0 ? (
            (() => {
              const addItem = activeSubMenuItems[0];
              const isSubHighlighted = subMenuFocused && safeSubHl === 0;
              const emptyActionLabel = isCloudMode ? "前往设置管理连接" : "添加连接器";
              return (
                <div className="space-y-1.5 p-1">
                  <button
                    type="button"
                    role="menuitem"
                    aria-label={emptyActionLabel}
                    data-highlighted={isSubHighlighted ? "true" : "false"}
                    onMouseEnter={() => {
                      setSubMenuFocused(true);
                      setSubHighlight(0);
                    }}
                    onClick={() => addItem?.onSelect()}
                    className={`flex w-full items-center gap-1.5 rounded-lg px-2 py-1.5 text-left text-xs font-medium transition ${
                      isSubHighlighted ? "bg-hover" : "hover:bg-hover"
                    } text-accent`}
                  >
                    {isCloudMode ? (
                      <Settings className="h-3.5 w-3.5 shrink-0" />
                    ) : (
                      <Plus className="h-3.5 w-3.5 shrink-0" />
                    )}
                    <span>{emptyActionLabel}</span>
                  </button>
                </div>
              );
            })()
          ) : subMenu === "plugins" && (pluginsList ?? []).length === 0 ? (
            (() => {
              const manageItem = activeSubMenuItems[0];
              const isSubHighlighted = subMenuFocused && safeSubHl === 0;
              return (
                <div className="space-y-1.5 p-1">
                  <button
                    type="button"
                    role="menuitem"
                    aria-label="管理插件"
                    data-highlighted={isSubHighlighted ? "true" : "false"}
                    onMouseEnter={() => {
                      setSubMenuFocused(true);
                      setSubHighlight(0);
                    }}
                    onClick={() => manageItem?.onSelect()}
                    className={`flex w-full items-center gap-1.5 rounded-lg px-2 py-1.5 text-left text-xs font-medium transition ${
                      isSubHighlighted ? "bg-hover" : "hover:bg-hover"
                    } text-accent`}
                  >
                    <Settings className="h-3.5 w-3.5 shrink-0" />
                    <span>管理插件</span>
                  </button>
                </div>
              );
            })()
          ) : activeSubMenuItems.length === 0 ? null : (
            <div className="space-y-0.5">
              {activeSubMenuItems.map((item, idx) => {
                const isSubHighlighted = subMenuFocused && safeSubHl === idx;
                if (item.kind === "action") {
                  return (
                    <React.Fragment key={item.id}>
                      <div className="my-1 border-t border-subtle" />
                      <button
                        type="button"
                        role="menuitem"
                        aria-label={item.label}
                        data-highlighted={isSubHighlighted ? "true" : "false"}
                        onMouseEnter={() => {
                          setSubMenuFocused(true);
                          setSubHighlight(idx);
                        }}
                        onClick={() => item.onSelect()}
                        className={`flex w-full items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-left text-[11px] font-medium transition ${
                          isSubHighlighted ? "bg-hover" : "hover:bg-hover"
                        } text-fg-secondary`}
                      >
                        <Settings className="h-3 w-3 shrink-0" />
                        <span>{item.label}</span>
                      </button>
                    </React.Fragment>
                  );
                }
                return (
                  <button
                    key={item.id}
                    type="button"
                    role="menuitemcheckbox"
                    aria-checked={item.enabled}
                    aria-label={
                      subMenu === "connectors"
                        ? `${isCloudMode ? "切换连接" : "切换连接器"} ${item.label}`
                        : `切换插件 ${item.label}`
                    }
                    data-highlighted={isSubHighlighted ? "true" : "false"}
                    onMouseEnter={() => {
                      setSubMenuFocused(true);
                      setSubHighlight(idx);
                    }}
                    onClick={() => item.onSelect()}
                    className={`flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left transition ${
                      isSubHighlighted ? "bg-hover" : "hover:bg-hover"
                    }`}
                  >
                    <span className="flex min-w-0 items-center gap-2">
                      <span
                        aria-hidden="true"
                        className={`inline-flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded border transition ${
                          item.enabled
                            ? "border-accent bg-accent text-on-solid"
                            : "border-strong bg-canvas text-transparent"
                        }`}
                      >
                        <Check className="h-2.5 w-2.5 stroke-[3]" />
                      </span>
                      <span className="min-w-0 truncate text-fg">{item.label}</span>
                    </span>
                    <span
                      className={`shrink-0 text-[11px] ${item.enabled ? "text-accent" : "text-fg-muted"}`}
                    >
                      {item.statusText}
                    </span>
                  </button>
                );
              })}
            </div>
          )}
        </div>
      )}
    </div>
  );

  return typeof document !== "undefined" ? createPortal(portalNode, document.body) : portalNode;
};
