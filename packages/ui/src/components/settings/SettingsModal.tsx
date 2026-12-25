import React, { useEffect, useMemo, useRef, useState } from "react";
import { useHarnessStore } from "../../store/useHarnessStore.js";
import { AccountUsageSection } from "../AccountUsageSection.js";
import { AppearancePreferencesSection } from "../AppearancePreferencesSection.js";
import { AutoArchiveSettingsSection } from "../AutoArchiveSettingsSection.js";
import { ConfigScopeSwitch, useScopedConfigData } from "../ConfigScopeSwitch.js";
import { ControlCenterProvidersSection } from "../ControlCenterSettingsSection.js";
import { ModalBackdrop } from "../Modals.js";
import { PermissionSettingsSection } from "../PermissionSettingsSection.js";
import { ProjectSettingsSection } from "../ProjectSettingsSection.js";
import { SettingsMcpSection, SettingsPluginsSection } from "../SettingsMcpPluginsSections.js";
import { TraceSettingsSection } from "../TraceSettingsSection.js";
import { WorktreePreferencesSection } from "../WorktreePreferencesSection.js";
import {
  CompactionSettingsPanel,
  GatewayConnectionPanel,
  InstructionsAndMemoryPanel,
  SettingsPanelHeader,
  SkillsSettingsPanel,
  StandaloneProvidersPanel
} from "./SettingsPanels.js";
import { SettingsSearchResults } from "./SettingsSearchResults.js";
import { SettingsSidebar } from "./SettingsSidebar.js";
import {
  SETTINGS_GROUPS,
  getDefaultSettingsMenu,
  getSettingsMenuMeta,
  getVisibleSettingsMenus,
  mapFocusSectionToMenu,
  searchSettings,
  type SettingsMenuId,
  type SettingsSearchHit
} from "./settings-registry.js";

/**
 * 重构后的用户设置弹窗：采用左侧分组菜单 + 顶部实时搜索，右侧按类别展示对应设置项。
 * 兼容全部既有 `openSettings(section)` 跳转入口与自动聚焦逻辑。
 *
 * @author ding.shichen
 */
export const SettingsModal: React.FC = () => {
  const {
    settingsModalOpen,
    settingsFocusSection,
    setModalOpen,
    clearSettingsFocusSection,
    effectiveCatalog,
    authStatus,
    currentUser,
    executionMode,
    platformBridge,
    loadAccountUsageData,
    refreshCustomizeAssets
  } = useHarnessStore();
  const {
    isUnifiedDesktop,
    isCloudConfigMode,
    effectiveMode,
    settings,
    skills,
    memories
  } = useScopedConfigData();

  const isControlCenterMode = authStatus === "authenticated" && Boolean(currentUser);
  const isPureCloudMode = !isUnifiedDesktop && executionMode === "cloud";
  const isCloudMode = isUnifiedDesktop ? isCloudConfigMode : executionMode === "cloud";
  const isDesktop = Boolean(platformBridge?.isDesktop);
  const hasSettings = Boolean(settings);

  const [activeMenu, setActiveMenu] = useState<SettingsMenuId>(() =>
    getDefaultSettingsMenu({ isControlCenterMode, hasSettings })
  );
  const [searchQuery, setSearchQuery] = useState("");
  const [activeSearchIndex, setActiveSearchIndex] = useState(0);
  const [pendingAnchorId, setPendingAnchorId] = useState<string | null>(null);
  const [highlightedAnchor, setHighlightedAnchor] = useState<string | null>(null);
  // 「对话与上下文」低频/专家分区折叠状态：同一会话内重开设置弹窗时记忆 (#556)
  const [autoArchiveExpanded, setAutoArchiveExpanded] = useState(false);
  const [traceExpanded, setTraceExpanded] = useState(false);

  const searchInputRef = useRef<HTMLInputElement>(null);
  const contentScrollRef = useRef<HTMLDivElement>(null);
  const highlightTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const permissionsSectionRef = useRef<HTMLElement>(null);
  const permissionModeSelectRef = useRef<HTMLButtonElement>(null);
  const compactionSectionRef = useRef<HTMLElement>(null);
  const thresholdSliderRef = useRef<HTMLInputElement>(null);
  const worktreeSectionRef = useRef<HTMLElement>(null);
  const worktreePrefixInputRef = useRef<HTMLInputElement>(null);
  const autoArchiveSectionRef = useRef<HTMLElement>(null);
  const autoArchiveDaysInputRef = useRef<HTMLInputElement>(null);
  const traceSectionRef = useRef<HTMLElement>(null);
  const appearanceSectionRef = useRef<HTMLElement>(null);

  const triggerAnchorHighlight = (anchorId?: string | null) => {
    if (!anchorId) return;
    setHighlightedAnchor(anchorId);
    if (highlightTimerRef.current) clearTimeout(highlightTimerRef.current);
    highlightTimerRef.current = setTimeout(() => {
      setHighlightedAnchor((cur) => (cur === anchorId ? null : cur));
    }, 1600);
  };

  useEffect(() => {
    return () => {
      if (highlightTimerRef.current) clearTimeout(highlightTimerRef.current);
    };
  }, []);

  // 弹窗关闭时重置搜索与默认分类；外部传入 settingsFocusSection 时精确切换并聚焦
  useEffect(() => {
    if (!settingsModalOpen) {
      setSearchQuery("");
      setActiveSearchIndex(0);
      setPendingAnchorId(null);
      setHighlightedAnchor(null);
      setActiveMenu(getDefaultSettingsMenu({ isControlCenterMode, hasSettings }));
      return;
    }

    if (!settingsFocusSection) return;
    const mapped = mapFocusSectionToMenu(settingsFocusSection, { isControlCenterMode });
    if (!mapped) {
      clearSettingsFocusSection();
      return;
    }

    if (activeMenu !== mapped.menuId) {
      setSearchQuery("");
      setActiveMenu(mapped.menuId);
      return;
    }

    // mcp 与 plugins 的空态自动展开表单逻辑由对应组件自身消费 settingsFocusSection 并清理
    if (settingsFocusSection === "mcp" || settingsFocusSection === "plugins") {
      return;
    }

    if (settingsFocusSection === "permissions") {
      clearSettingsFocusSection();
      permissionsSectionRef.current?.scrollIntoView?.({ block: "nearest" });
      permissionModeSelectRef.current?.focus();
    } else if (settingsFocusSection === "compaction") {
      clearSettingsFocusSection();
      compactionSectionRef.current?.scrollIntoView?.({ block: "nearest" });
      thresholdSliderRef.current?.focus();
    } else if (settingsFocusSection === "autoArchive") {
      if (!autoArchiveExpanded) {
        setAutoArchiveExpanded(true);
        return;
      }
      clearSettingsFocusSection();
      autoArchiveSectionRef.current?.scrollIntoView?.({ block: "nearest" });
      autoArchiveDaysInputRef.current?.focus();
    } else if (settingsFocusSection === "trace") {
      if (!traceExpanded) {
        setTraceExpanded(true);
        return;
      }
      clearSettingsFocusSection();
      traceSectionRef.current?.scrollIntoView?.({ block: "center" });
      traceSectionRef.current?.focus();
    } else if (settingsFocusSection === "worktree") {
      clearSettingsFocusSection();
      worktreeSectionRef.current?.scrollIntoView?.({ block: "nearest" });
      worktreePrefixInputRef.current?.focus();
    } else if (settingsFocusSection === "appearance") {
      clearSettingsFocusSection();
      appearanceSectionRef.current?.scrollIntoView?.({ block: "nearest" });
      appearanceSectionRef.current?.focus();
    } else if (settingsFocusSection === "usageHeatmap") {
      clearSettingsFocusSection();
      contentScrollRef.current
        ?.querySelector<HTMLElement>('[data-setting-anchor="usage-heatmap"]')
        ?.scrollIntoView?.({ block: "nearest" });
    } else {
      clearSettingsFocusSection();
    }

    if (mapped.anchorId) {
      triggerAnchorHighlight(mapped.anchorId);
    }
  }, [
    settingsModalOpen,
    settingsFocusSection,
    activeMenu,
    isControlCenterMode,
    hasSettings,
    autoArchiveExpanded,
    traceExpanded,
    clearSettingsFocusSection
  ]);

  // 切换至「账户与安全」或「用量与配额」时懒加载中控账户与用量数据
  useEffect(() => {
    if (!settingsModalOpen || !isControlCenterMode) return;
    if (activeMenu === "account" || activeMenu === "usage") {
      void loadAccountUsageData();
    }
  }, [settingsModalOpen, isControlCenterMode, activeMenu, loadAccountUsageData]);

  // 切换至「指令与记忆」「Skills」「插件」或切换配置目标环境时同步刷新 Skills 与记忆文件列表
  useEffect(() => {
    if (!settingsModalOpen) return;
    if (activeMenu === "instructions" || activeMenu === "skills" || activeMenu === "plugins") {
      void refreshCustomizeAssets();
    }
  }, [settingsModalOpen, activeMenu, effectiveMode, refreshCustomizeAssets]);

  // 非中控模式下若停留在中控专属菜单，自动回退到常规与外观
  useEffect(() => {
    if (!isControlCenterMode && (activeMenu === "account" || activeMenu === "usage")) {
      setActiveMenu(getDefaultSettingsMenu({ isControlCenterMode, hasSettings }));
    }
  }, [isControlCenterMode, activeMenu, hasSettings]);

  // 切换分类后重置右侧滚动区位置；若来自搜索跳转，则滚动定位并高亮对应锚点
  useEffect(() => {
    if (!settingsModalOpen) return;
    if (pendingAnchorId) {
      const targetAnchor = pendingAnchorId;
      setPendingAnchorId(null);
      const container = contentScrollRef.current;
      const anchorEl = container?.querySelector<HTMLElement>(
        `[data-setting-anchor="${targetAnchor}"]`
      );
      anchorEl?.scrollIntoView?.({ block: "center" });
      triggerAnchorHighlight(targetAnchor);
      return;
    }
    if (contentScrollRef.current) {
      contentScrollRef.current.scrollTop = 0;
    }
  }, [settingsModalOpen, activeMenu, pendingAnchorId]);

  const visibleMenus = useMemo(
    () => getVisibleSettingsMenus({ isControlCenterMode, isCloudMode }),
    [isControlCenterMode, isCloudMode]
  );

  const searchResult = useMemo(
    () =>
      searchSettings(searchQuery, {
        isControlCenterMode,
        isDesktop,
        hasSettings,
        isCloudMode,
        settings,
        effectiveCatalog,
        skills,
        memories
      }),
    [
      searchQuery,
      isControlCenterMode,
      isDesktop,
      hasSettings,
      isCloudMode,
      settings,
      effectiveCatalog,
      skills,
      memories
    ]
  );

  useEffect(() => {
    setActiveSearchIndex(0);
  }, [searchQuery]);

  if (!settingsModalOpen) return null;

  const isSearching = searchQuery.trim().length > 0;
  const activeMenuMeta = getSettingsMenuMeta(activeMenu, { isCloudMode });

  const handleSelectMenu = (menuId: SettingsMenuId) => {
    setSearchQuery("");
    setPendingAnchorId(null);
    setActiveMenu(menuId);
  };

  const handleSelectSearchHit = (hit: SettingsSearchHit) => {
    setSearchQuery("");
    if (hit.anchorId === "session-auto-archive") {
      setAutoArchiveExpanded(true);
    } else if (hit.anchorId === "session-trace") {
      setTraceExpanded(true);
    }
    setActiveMenu(hit.menuId);
    setPendingAnchorId(hit.anchorId ?? null);
  };

  const handleSearchKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.nativeEvent.isComposing) return;
    if (!isSearching || searchResult.hits.length === 0) return;

    if (e.key === "ArrowDown") {
      e.preventDefault();
      setActiveSearchIndex((prev) => (prev + 1) % searchResult.hits.length);
      return;
    }
    if (e.key === "ArrowUp") {
      e.preventDefault();
      setActiveSearchIndex(
        (prev) => (prev - 1 + searchResult.hits.length) % searchResult.hits.length
      );
      return;
    }
    if (e.key === "Enter") {
      e.preventDefault();
      const picked = searchResult.hits[activeSearchIndex] ?? searchResult.hits[0];
      if (picked) {
        handleSelectSearchHit(picked);
      }
    }
  };

  const renderActivePanel = () => {
    switch (activeMenu) {
      case "appearance":
        return (
          <AppearancePreferencesSection
            sectionRef={appearanceSectionRef}
            embedded
            highlightedAnchor={highlightedAnchor}
          />
        );
      case "account":
        return isControlCenterMode ? (
          <AccountUsageSection mode="account" highlightedAnchor={highlightedAnchor} />
        ) : null;
      case "usage":
        return isControlCenterMode ? (
          <AccountUsageSection mode="usage" highlightedAnchor={highlightedAnchor} />
        ) : null;
      case "projects":
        return (
          <ProjectSettingsSection
            modalOpen={settingsModalOpen}
            highlightedAnchor={highlightedAnchor}
          />
        );
      case "providers":
        return isControlCenterMode ? (
          <ControlCenterProvidersSection highlightedAnchor={highlightedAnchor} />
        ) : (
          <StandaloneProvidersPanel
            modalOpen={settingsModalOpen}
            onOpenGateway={() => handleSelectMenu("gateway")}
            highlightedAnchor={highlightedAnchor}
          />
        );
      case "permissions":
        return (
          <PermissionSettingsSection
            sectionRef={permissionsSectionRef}
            permissionModeSelectRef={permissionModeSelectRef}
            embedded
            highlightedAnchor={highlightedAnchor}
          />
        );
      case "session":
        return (
          <div className="space-y-6">
            <CompactionSettingsPanel
              modalOpen={settingsModalOpen}
              sectionRef={compactionSectionRef}
              thresholdSliderRef={thresholdSliderRef}
              highlightedAnchor={highlightedAnchor}
            />
            <AutoArchiveSettingsSection
              sectionRef={autoArchiveSectionRef}
              daysInputRef={autoArchiveDaysInputRef}
              embedded
              collapsible
              expanded={autoArchiveExpanded}
              onExpandedChange={setAutoArchiveExpanded}
              highlightedAnchor={highlightedAnchor}
            />
            <TraceSettingsSection
              sectionRef={traceSectionRef}
              embedded
              collapsible
              expanded={traceExpanded}
              onExpandedChange={setTraceExpanded}
              highlightedAnchor={highlightedAnchor}
            />
          </div>
        );
      case "worktree":
        return (
          <WorktreePreferencesSection
            sectionRef={worktreeSectionRef}
            prefixInputRef={worktreePrefixInputRef}
            embedded
            highlightedAnchor={highlightedAnchor}
          />
        );
      case "gateway":
        return (
          <GatewayConnectionPanel
            modalOpen={settingsModalOpen}
            highlightedAnchor={highlightedAnchor}
          />
        );
      case "instructions":
        return (
          <InstructionsAndMemoryPanel
            modalOpen={settingsModalOpen}
            highlightedAnchor={highlightedAnchor}
          />
        );
      case "skills":
        return (
          <SkillsSettingsPanel
            modalOpen={settingsModalOpen}
            highlightedAnchor={highlightedAnchor}
          />
        );
      case "mcp":
        return (
          <SettingsMcpSection
            modalOpen={settingsModalOpen}
            embedded
            highlightedAnchor={highlightedAnchor}
          />
        );
      case "plugins":
        return (
          <SettingsPluginsSection
            modalOpen={settingsModalOpen}
            embedded
            highlightedAnchor={highlightedAnchor}
          />
        );
      default:
        return null;
    }
  };

  const showScopeSwitchForActiveMenu =
    isUnifiedDesktop &&
    (activeMenu === "permissions" ||
      activeMenu === "session" ||
      activeMenu === "instructions" ||
      activeMenu === "skills" ||
      activeMenu === "mcp" ||
      activeMenu === "plugins");

  return (
    <ModalBackdrop
      title="设置"
      maxWidthClass="max-w-5xl"
      dialogClassName="h-[min(84vh,720px)]"
      bodyClassName="flex min-h-0 flex-1 flex-col overflow-hidden p-0 text-xs sm:flex-row"
      onClose={() => setModalOpen("settings", false)}
    >
      <SettingsSidebar
        groups={SETTINGS_GROUPS}
        menus={visibleMenus}
        activeMenu={activeMenu}
        searchQuery={searchQuery}
        countByMenu={searchResult.countByMenu}
        searchInputRef={searchInputRef}
        onSearchQueryChange={setSearchQuery}
        onSearchKeyDown={handleSearchKeyDown}
        onSelectMenu={handleSelectMenu}
      />

      <div
        ref={contentScrollRef}
        data-testid="settings-content-pane"
        className="slim-scroll min-w-0 flex-1 overflow-y-auto p-5"
      >
        {isSearching ? (
          <SettingsSearchResults
            query={searchQuery}
            hits={searchResult.hits}
            activeIndex={activeSearchIndex}
            isCloudMode={isCloudMode}
            onHoverIndex={setActiveSearchIndex}
            onSelectHit={handleSelectSearchHit}
            onClearSearch={() => {
              setSearchQuery("");
              searchInputRef.current?.focus();
            }}
          />
        ) : (
          <div>
            <SettingsPanelHeader
              title={activeMenuMeta.title}
              actions={showScopeSwitchForActiveMenu ? <ConfigScopeSwitch /> : undefined}
            />
            {renderActivePanel()}
          </div>
        )}
      </div>
    </ModalBackdrop>
  );
};
