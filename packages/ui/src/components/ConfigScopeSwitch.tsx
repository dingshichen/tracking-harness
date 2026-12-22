import React, { useRef } from "react";
import { Cloud, Laptop } from "lucide-react";
import {
  isUnifiedDesktopMode,
  useHarnessStore
} from "../store/useHarnessStore.js";

/**
 * 为配置弹窗（自定义 / 例行任务 / 设置）提供按当前弹窗目标环境隔离的配置数据视图。
 * 桌面统一模式下默认面向本机，并支持在弹窗内自由切换本机/云端，不受主画布当前会话影响。
 * @author ding.shichen
 */
export function useScopedConfigData() {
  const {
    platformBridge,
    currentUser,
    authStatus,
    executionMode,
    configTargetMode,
    setConfigTargetMode,
    settings,
    localSettings,
    cloudSettings,
    skills,
    localSkills,
    cloudSkills,
    memories,
    localMemories,
    cloudMemories,
    routines,
    localRoutines,
    cloudRoutines
  } = useHarnessStore();

  const isUnifiedDesktop = isUnifiedDesktopMode({
    platformBridge,
    currentUser,
    authStatus
  });
  const effectiveMode = isUnifiedDesktop ? configTargetMode : executionMode;
  const isCloudConfigMode = effectiveMode === "cloud";

  return {
    isUnifiedDesktop,
    effectiveMode,
    configTargetMode,
    setConfigTargetMode,
    isCloudConfigMode,
    settings: isUnifiedDesktop
      ? (isCloudConfigMode ? cloudSettings : localSettings) ?? settings
      : settings,
    localSettings: isUnifiedDesktop ? (localSettings ?? settings) : settings,
    skills: isUnifiedDesktop ? (isCloudConfigMode ? cloudSkills : localSkills) : skills,
    memories: isUnifiedDesktop ? (isCloudConfigMode ? cloudMemories : localMemories) : memories,
    routines: isUnifiedDesktop ? (isCloudConfigMode ? cloudRoutines : localRoutines) : routines
  };
}

/**
 * 桌面统一模式下配置弹窗内的轻量「本机 / 云端」环境切换控件。
 * @author ding.shichen
 */
export const ConfigScopeSwitch: React.FC<{
  className?: string;
  onChange?: (mode: "local-daemon" | "cloud") => void;
}> = ({ className = "", onChange }) => {
  const { isUnifiedDesktop, configTargetMode, setConfigTargetMode } = useScopedConfigData();
  const localBtnRef = useRef<HTMLButtonElement | null>(null);
  const cloudBtnRef = useRef<HTMLButtonElement | null>(null);

  if (!isUnifiedDesktop) return null;

  const handleSelect = (mode: "local-daemon" | "cloud") => {
    if (configTargetMode === mode) return;
    void setConfigTargetMode(mode);
    onChange?.(mode);
  };

  const handleKeyDown = (
    e: React.KeyboardEvent<HTMLButtonElement>,
    currentMode: "local-daemon" | "cloud"
  ) => {
    let nextMode: "local-daemon" | "cloud" | null = null;
    if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
      nextMode = currentMode === "local-daemon" ? "cloud" : "local-daemon";
    } else if (e.key === "Home") {
      nextMode = "local-daemon";
    } else if (e.key === "End") {
      nextMode = "cloud";
    }
    if (!nextMode) return;
    e.preventDefault();
    handleSelect(nextMode);
    (nextMode === "local-daemon" ? localBtnRef : cloudBtnRef).current?.focus();
  };

  return (
    <div
      role="tablist"
      aria-label="配置作用环境"
      data-testid="config-scope-switch"
      className={`inline-flex items-center gap-0.5 rounded-lg border border-subtle bg-composer p-0.5 text-[11px] ${className}`}
    >
      <button
        ref={localBtnRef}
        type="button"
        role="tab"
        tabIndex={configTargetMode === "local-daemon" ? 0 : -1}
        data-testid="config-scope-local-btn"
        aria-selected={configTargetMode === "local-daemon"}
        onClick={() => handleSelect("local-daemon")}
        onKeyDown={(e) => handleKeyDown(e, "local-daemon")}
        className={`inline-flex items-center gap-1 rounded-md px-2 py-0.5 font-medium transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-offset-1 focus-visible:ring-offset-composer ${
          configTargetMode === "local-daemon"
            ? "bg-elevated text-fg shadow-sm"
            : "text-fg-secondary hover:text-fg"
        }`}
      >
        <Laptop className="h-3 w-3 shrink-0" aria-hidden="true" />
        <span>本机</span>
      </button>
      <button
        ref={cloudBtnRef}
        type="button"
        role="tab"
        tabIndex={configTargetMode === "cloud" ? 0 : -1}
        data-testid="config-scope-cloud-btn"
        aria-selected={configTargetMode === "cloud"}
        onClick={() => handleSelect("cloud")}
        onKeyDown={(e) => handleKeyDown(e, "cloud")}
        className={`inline-flex items-center gap-1 rounded-md px-2 py-0.5 font-medium transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-offset-1 focus-visible:ring-offset-composer ${
          configTargetMode === "cloud"
            ? "bg-elevated text-accent shadow-sm"
            : "text-fg-secondary hover:text-fg"
        }`}
      >
        <Cloud className="h-3 w-3 shrink-0" aria-hidden="true" />
        <span>云端</span>
      </button>
    </div>
  );
};
