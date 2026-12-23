import React from "react";
import { Search, X } from "lucide-react";
import type {
  SettingsGroupMeta,
  SettingsMenuId,
  SettingsMenuMeta
} from "./settings-registry.js";

export interface SettingsSidebarProps {
  groups: readonly SettingsGroupMeta[];
  menus: readonly SettingsMenuMeta[];
  activeMenu: SettingsMenuId;
  searchQuery: string;
  countByMenu: Partial<Record<SettingsMenuId, number>>;
  searchInputRef: React.RefObject<HTMLInputElement | null>;
  onSearchQueryChange: (next: string) => void;
  onSearchKeyDown: (e: React.KeyboardEvent<HTMLInputElement>) => void;
  onSelectMenu: (menuId: SettingsMenuId) => void;
}

/**
 * 设置弹窗左侧导航栏：包含顶部搜索框与按类型分组的菜单项。
 * 搜索态下实时过滤仅展示有命中项的分组与菜单，并标注命中数；窄屏自动折叠为顶部横向导航条。
 *
 * @author ding.shichen
 */
export const SettingsSidebar: React.FC<SettingsSidebarProps> = ({
  groups,
  menus,
  activeMenu,
  searchQuery,
  countByMenu,
  searchInputRef,
  onSearchQueryChange,
  onSearchKeyDown,
  onSelectMenu
}) => {
  const isSearching = searchQuery.trim().length > 0;
  // 搜索 0 命中时保留完整分类列表，允许直接点击分类清空搜索并跳转，避免左右双空态（Issue #699）
  const hasAnySearchHit = isSearching && menus.some((m) => (countByMenu[m.id] ?? 0) > 0);

  const visibleGroups = groups
    .map((group) => {
      const groupMenus = menus.filter((m) => {
        if (m.groupId !== group.id) return false;
        if (!hasAnySearchHit) return true;
        return (countByMenu[m.id] ?? 0) > 0;
      });
      return { group, menus: groupMenus };
    })
    .filter((entry) => entry.menus.length > 0);

  return (
    <aside
      aria-label="设置分类导航"
      className="flex shrink-0 flex-col border-b border-subtle bg-sidebar sm:w-56 sm:border-b-0 sm:border-r"
    >
      {/* 顶部实时搜索框 */}
      <div className="p-3 pb-2">
        <div className="relative">
          <Search
            className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-fg-muted"
            aria-hidden="true"
          />
          <input
            ref={searchInputRef}
            data-testid="settings-search-input"
            type="text"
            aria-label="搜索设置"
            placeholder="搜索设置..."
            value={searchQuery}
            onChange={(e) => onSearchQueryChange(e.target.value)}
            onKeyDown={(e) => {
              if (!e.nativeEvent.isComposing && e.key === "Escape" && searchQuery.trim().length > 0) {
                e.preventDefault();
                e.stopPropagation();
                if (typeof e.nativeEvent.stopImmediatePropagation === "function") {
                  e.nativeEvent.stopImmediatePropagation();
                }
                onSearchQueryChange("");
                return;
              }
              onSearchKeyDown(e);
            }}
            className="w-full rounded-lg border border-subtle bg-elevated py-1.5 pl-8 pr-7 text-xs text-fg outline-none transition placeholder:text-fg-muted focus:border-accent"
          />
          {searchQuery.length > 0 && (
            <button
              type="button"
              data-testid="settings-search-clear"
              aria-label="清空设置搜索"
              title="清空搜索"
              onClick={() => {
                onSearchQueryChange("");
                searchInputRef.current?.focus();
              }}
              className="absolute right-1.5 top-1/2 -translate-y-1/2 rounded p-0.5 text-fg-muted transition hover:bg-hover hover:text-fg"
            >
              <X className="h-3.5 w-3.5" aria-hidden="true" />
            </button>
          )}
        </div>
      </div>

      {/* 分组导航菜单（桌面侧栏垂直滚动；窄屏横向滚动） */}
      <nav
        aria-label="设置菜单"
        className="slim-scroll flex-1 overflow-x-auto overflow-y-auto px-2.5 pb-3 pt-1"
      >
        {visibleGroups.length === 0 ? (
          <div
            data-testid="settings-sidebar-empty"
            className="px-2 py-3 text-[11px] text-fg-muted"
          >
            无匹配分类
          </div>
        ) : (
          <div className="flex gap-3 sm:flex-col sm:gap-4">
            {visibleGroups.map(({ group, menus: groupMenus }) => (
              <div key={group.id} className="flex shrink-0 items-center gap-1 sm:block sm:space-y-0.5">
                <div className="hidden px-2.5 pb-1 text-[10.5px] font-medium text-fg-muted sm:block">
                  {group.label}
                </div>
                {groupMenus.map((menu) => {
                  const Icon = menu.Icon;
                  const isActive = !isSearching && activeMenu === menu.id;
                  const hitCount = countByMenu[menu.id] ?? 0;
                  return (
                    <button
                      key={menu.id}
                      type="button"
                      data-testid={`settings-nav-${menu.id}`}
                      aria-current={isActive ? "page" : undefined}
                      onClick={() => onSelectMenu(menu.id)}
                      className={`flex shrink-0 items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs transition sm:w-full ${
                        isActive
                          ? "bg-active font-medium text-fg"
                          : "bg-transparent text-fg-secondary hover:bg-hover hover:text-fg"
                      }`}
                    >
                      <span className="flex min-w-0 items-center gap-2">
                        <Icon
                          className={`h-3.5 w-3.5 shrink-0 ${
                            isActive ? "text-fg" : "text-fg-secondary"
                          }`}
                          aria-hidden="true"
                        />
                        <span className="truncate whitespace-nowrap">{menu.label}</span>
                      </span>
                      {isSearching && hitCount > 0 && (
                        <span
                          data-testid={`settings-nav-count-${menu.id}`}
                          className="font-code shrink-0 rounded-full bg-elevated px-1.5 py-0.5 text-[10px] text-fg-secondary border border-subtle"
                        >
                          {hitCount}
                        </span>
                      )}
                    </button>
                  );
                })}
              </div>
            ))}
          </div>
        )}
      </nav>
    </aside>
  );
};
