import React, { useEffect, useState } from "react";
import {
  ChevronRight,
  Folder,
  Globe,
  MoreHorizontal,
  PanelRightClose,
  Plus,
  Settings,
  Terminal
} from "lucide-react";
import type { ContextAssetItem } from "@tracking-harness/protocol";
import type { IPlatformBridge } from "../bridge/platform-bridge.js";
import { resolveRightPaneVisibility, useHarnessStore } from "../store/useHarnessStore.js";
import {
  deriveContextMetrics,
  formatCompactTokens,
  formatContextPercent
} from "../utils/context-metrics.js";
import { useOptionalContextMenu } from "./ContextMenu.js";
import { DesktopWindowControls } from "./DesktopWindowControls.js";

interface CollapsibleAssetListProps {
  id: string;
  label: string;
  items: ContextAssetItem[];
  expanded: boolean;
  onToggle: () => void;
  emptyHint: React.ReactNode;
}

const CollapsibleAssetList: React.FC<CollapsibleAssetListProps> = ({
  id,
  label,
  items,
  expanded,
  onToggle,
  emptyHint
}) => (
  <div>
    <button
      type="button"
      aria-expanded={expanded}
      aria-controls={id}
      onClick={onToggle}
      className="flex w-full items-center justify-between rounded px-1 py-1 hover:bg-[var(--bg-hover)]"
    >
      <span className="flex items-center gap-1" style={{ color: "var(--text-secondary)" }}>
        <ChevronRight
          className={`h-3 w-3 transition-transform ${expanded ? "rotate-90" : ""}`}
        />
        <span>{label}</span>
      </span>
      <span
        className="font-code rounded px-1.5 py-0.5 text-[10px]"
        style={{ backgroundColor: "var(--bg-hover)", color: "var(--text-primary)" }}
      >
        {items.length}
      </span>
    </button>
    {expanded && (
      <div
        id={id}
        className="space-y-1 py-1 pl-4 text-[11px] leading-relaxed"
        style={{ color: "var(--text-muted)" }}
      >
        {items.length === 0 ? (
          <div>{emptyHint}</div>
        ) : (
          items.map((item) => (
            <div key={item.id} className="flex justify-between gap-2" title={item.source}>
              <span className="truncate">{item.name}</span>
              <span className="font-code shrink-0">{formatCompactTokens(item.tokens)}</span>
            </div>
          ))
        )}
      </div>
    )}
  </div>
);

export const RightInspector: React.FC<{
  platformBridge: IPlatformBridge;
  compact?: boolean;
}> = ({
  platformBridge,
  compact = false
}) => {
  const {
    rightInspectorOpen,
    toggleRightInspector,
    setRightInspectorOpen,
    openPanels,
    activeArtifactId,
    togglePanel,
    environment,
    contextSnapshot,
    settings,
    savePreset,
    toggleMcpServer,
    setModalOpen,
    openSettings,
    refreshWorkspaceTree,
    showToast
  } = useHarnessStore();

  const ctxMenu = useOptionalContextMenu();
  const [mcpExpanded, setMcpExpanded] = useState(false);
  const [memoryExpanded, setMemoryExpanded] = useState(false);
  const [skillsExpanded, setSkillsExpanded] = useState(false);
  const [presetSavedNotice, setPresetSavedNotice] = useState(false);

  // 紧凑屏覆盖抽屉态支持 Esc 收起；模态弹窗打开或浮层已消费 Esc 时跳过
  useEffect(() => {
    if (!compact || !rightInspectorOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || document.querySelector('[data-modal-backdrop="true"]')) return;
      if (e.key === "Escape") {
        setRightInspectorOpen(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [compact, rightInspectorOpen, setRightInspectorOpen]);

  if (!rightInspectorOpen) return null;

  const rootSegments = (environment?.activeRoot ?? "")
    .replaceAll("\\", "/")
    .split("/")
    .filter(Boolean)
    .slice(-2)
    .join(" · ");

  const categories = contextSnapshot?.categories ?? [];
  const metrics = deriveContextMetrics(contextSnapshot);
  const activeCategories = categories.filter(
    (c) => c.key !== "free_space" && c.key !== "autocompact_buffer" && c.tokens > 0
  );
  const bufferCategory = categories.find(
    (c) => c.key === "autocompact_buffer" && c.tokens > 0
  );
  const allocatedWidthPct =
    metrics.totalTokens > 0
      ? Math.min(
          100,
          Math.max(
            metrics.allocatedTokens > 0 ? 1 : 0,
            (metrics.allocatedTokens / metrics.totalTokens) * 100
          )
        )
      : 0;
  const activeShareInAllocated =
    metrics.allocatedTokens > 0
      ? Math.min(100, (metrics.usedTokens / metrics.allocatedTokens) * 100)
      : 0;

  const {
    showTerminal: terminalActive,
    showDiff: diffActive,
    showBrowser: browserActive,
    showFiles: filesActive
  } = resolveRightPaneVisibility(openPanels, activeArtifactId);

  return (
    <aside
      aria-label="Right Inspector Sidebar"
      onContextMenu={(e) => {
        if (!ctxMenu) return;
        ctxMenu.openContextMenu(e, [
          {
            id: "ri-save-preset",
            label: "保存当前环境预设",
            onSelect: () => {
              void savePreset(rootSegments || "Default Workspace");
              showToast("已保存环境预设");
            }
          },
          {
            id: "ri-refresh-tree",
            label: "刷新工作区文件树",
            onSelect: () => {
              void refreshWorkspaceTree();
              showToast("已刷新工作区文件树");
            }
          },
          {
            id: "ri-open-settings",
            label: "打开全局设置",
            onSelect: () => setModalOpen("settings", true)
          },
          { id: "ri-div-1", type: "divider" },
          {
            id: "ri-collapse",
            label: "收起右侧检查器",
            onSelect: toggleRightInspector
          }
        ]);
      }}
      className="flex h-full w-[308px] shrink-0 flex-col select-none"
      style={{
        backgroundColor: "var(--bg-sidebar)",
        borderLeft: "1px solid var(--border-subtle)"
      }}
    >
      {/* 1. Top Panel Quick-Toggles & OS Window Controls */}
      <div
        data-tauri-drag-region
        className="flex h-11 shrink-0 items-center justify-between px-2.5"
      >
        <button
          type="button"
          title="Collapse inspector"
          onClick={toggleRightInspector}
          className="rounded-lg p-1.5 transition hover:bg-[var(--bg-hover)]"
          style={{ color: "var(--text-secondary)" }}
        >
          <PanelRightClose className="h-4 w-4" />
        </button>

        {/* 5 Auxiliary Panel Icons: Terminal, Diff, Browser, Files, More */}
        <div className="flex items-center gap-0.5">
          <button
            type="button"
            title="Toggle Terminal (Ctrl+`)"
            aria-pressed={terminalActive}
            onClick={() => togglePanel("terminal")}
            className="rounded-lg p-1.5 transition hover:bg-[var(--bg-hover)]"
            style={{
              backgroundColor: terminalActive ? "var(--bg-active)" : "transparent",
              color: terminalActive ? "var(--text-primary)" : "var(--text-secondary)"
            }}
          >
            <Terminal className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            title="Toggle Diff Reviewer"
            aria-pressed={diffActive}
            onClick={() => togglePanel("diff")}
            className="rounded-lg px-1.5 py-1 font-code text-xs font-medium transition hover:bg-[var(--bg-hover)]"
            style={{
              backgroundColor: diffActive ? "var(--bg-active)" : "transparent",
              color: diffActive ? "var(--text-primary)" : "var(--text-secondary)"
            }}
          >
            ±
          </button>
          <button
            type="button"
            title="Toggle Built-in Browser / noVNC"
            aria-pressed={browserActive}
            onClick={() => togglePanel("browser")}
            className="rounded-lg p-1.5 transition hover:bg-[var(--bg-hover)]"
            style={{
              backgroundColor: browserActive ? "var(--bg-active)" : "transparent",
              color: browserActive ? "var(--text-primary)" : "var(--text-secondary)"
            }}
          >
            <Globe className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            title="Toggle File Explorer"
            aria-pressed={filesActive}
            onClick={() => togglePanel("files")}
            className="rounded-lg p-1.5 transition hover:bg-[var(--bg-hover)]"
            style={{
              backgroundColor: filesActive ? "var(--bg-active)" : "transparent",
              color: filesActive ? "var(--text-primary)" : "var(--text-secondary)"
            }}
          >
            <Folder className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            title="More options / Settings"
            onClick={() => setModalOpen("settings", true)}
            className="rounded-lg p-1.5 transition hover:bg-[var(--bg-hover)]"
            style={{ color: "var(--text-secondary)" }}
          >
            <MoreHorizontal className="h-3.5 w-3.5" />
          </button>
        </div>

        {/* Native frameless window controls for Tauri / Electron */}
        {platformBridge.isDesktop ? (
          <DesktopWindowControls platformBridge={platformBridge} />
        ) : (
          <div className="w-4" />
        )}
      </div>

      <div className="slim-scroll flex-1 space-y-5 overflow-y-auto px-4 py-3 text-xs">
        {/* 2. Environment Section */}
        <section>
          <h3 className="mb-2 text-[11px] font-semibold uppercase tracking-wider" style={{ color: "var(--text-muted)" }}>
            Environment
          </h3>
          <div className="flex items-center justify-between">
            <span className="font-medium" style={{ color: "var(--text-primary)" }}>
              {environment?.hostLabel ?? "This computer"}
            </span>
            <button
              type="button"
              onClick={() => {
                void savePreset(rootSegments || "Default Workspace");
                setPresetSavedNotice(true);
                setTimeout(() => setPresetSavedNotice(false), 1800);
              }}
              className="underline decoration-dotted underline-offset-2 transition hover:opacity-80"
              style={{ color: "var(--text-secondary)" }}
            >
              {presetSavedNotice ? "Saved" : "Save"}
            </button>
          </div>
          <div className="mt-1.5 truncate" style={{ color: "var(--text-secondary)" }} title={environment?.activeRoot}>
            {rootSegments || "No workspace mounted"}
          </div>
          {environment?.gitBranch && (
            <div className="mt-1 flex items-center gap-2 font-code text-[11px]" style={{ color: "var(--text-muted)" }}>
              <span>git:{environment.gitBranch}</span>
              {typeof environment.gitDirtyCount === "number" && environment.gitDirtyCount > 0 && (
                <span style={{ color: "var(--accent)" }}>
                  ({environment.gitDirtyCount} changed)
                </span>
              )}
            </div>
          )}
        </section>

        {/* 3. Whitebox Context Window Monitor */}
        <section aria-label="Context Budget Monitor">
          <div className="mb-1 flex items-baseline justify-between gap-2">
            <h3 className="text-[11px] font-semibold uppercase tracking-wider" style={{ color: "var(--text-muted)" }}>
              Context
            </h3>
            <div className="font-code text-[11px]" style={{ color: "var(--text-secondary)" }}>
              <span
                data-testid="context-allocated-summary"
                className="font-semibold"
                style={{ color: "var(--text-primary)" }}
              >
                {formatContextPercent(metrics.allocatedPercent, metrics.allocatedTokens)} allocated
              </span>{" "}
              · {formatCompactTokens(metrics.allocatedTokens)} / {formatCompactTokens(metrics.totalTokens)}
            </div>
          </div>

          <div
            data-testid="context-sub-summary"
            className="font-code mb-2 flex items-center justify-between text-[10.5px]"
            style={{ color: "var(--text-secondary)" }}
          >
            <span>
              Active {formatCompactTokens(metrics.usedTokens)} (
              {formatContextPercent(metrics.usedPercent, metrics.usedTokens)})
            </span>
            <span>
              Buffer {formatCompactTokens(metrics.reservedTokens)} (
              {formatContextPercent(metrics.reservedPercent, metrics.reservedTokens)})
            </span>
          </div>

          {/* Multi-color horizontal stacked progress bar (solid active + hatched reserved buffer) */}
          <div
            className="mb-3 flex h-2 w-full overflow-hidden rounded-full"
            style={{ backgroundColor: "var(--bg-hover)" }}
          >
            {allocatedWidthPct > 0 && (
              <div
                data-context-bar="allocated"
                className="flex h-full overflow-hidden"
                style={{ width: `${allocatedWidthPct}%` }}
              >
                {activeCategories.length > 0 && (
                  <div
                    className="flex h-full shrink-0 overflow-hidden"
                    style={{
                      width: `${activeShareInAllocated}%`,
                      minWidth: "4px",
                      maxWidth: "100%"
                    }}
                  >
                    {activeCategories.map((cat) => (
                      <div
                        key={cat.key}
                        data-context-segment={cat.key}
                        title={`${cat.label}: ${formatCompactTokens(cat.tokens)} (${formatContextPercent(cat.percent, cat.tokens)})`}
                        style={{
                          flexGrow: cat.tokens,
                          minWidth: "1px",
                          backgroundColor: cat.color
                        }}
                      />
                    ))}
                  </div>
                )}
                {bufferCategory && (
                  <div
                    key={bufferCategory.key}
                    data-context-segment="autocompact_buffer"
                    title={`Autocompact buffer (reserved): ${formatCompactTokens(bufferCategory.tokens)} (${formatContextPercent(bufferCategory.percent, bufferCategory.tokens)})`}
                    className="h-full min-w-0 flex-1"
                    style={{
                      backgroundColor: "rgba(168, 159, 145, 0.22)",
                      backgroundImage:
                        "repeating-linear-gradient(-45deg, rgba(168, 159, 145, 0.58) 0 3px, rgba(168, 159, 145, 0.14) 3px 6px)",
                      borderLeft:
                        activeCategories.length > 0
                          ? "1px dashed rgba(168, 159, 145, 0.85)"
                          : undefined
                    }}
                  />
                )}
              </div>
            )}
          </div>

          {/* 4-column structured breakdown table */}
          {categories.length === 0 ? (
            <div className="py-1 text-[11px]" style={{ color: "var(--text-muted)" }}>
              Waiting for session context snapshot...
            </div>
          ) : (
            <div className="space-y-1.5" data-testid="context-breakdown-table">
              {categories.map((cat) => (
                <div
                  key={cat.key}
                  data-context-row={cat.key}
                  title={cat.detail}
                  className="grid grid-cols-[12px_1fr_auto_auto] items-center gap-2 text-[12px]"
                >
                  <span
                    className="inline-block h-2 w-2 rounded-full"
                    style={
                      cat.key === "autocompact_buffer"
                        ? {
                            backgroundColor: "rgba(168, 159, 145, 0.28)",
                            backgroundImage:
                              "repeating-linear-gradient(-45deg, rgba(168, 159, 145, 0.75) 0 2px, transparent 2px 4px)",
                            border: "1px solid rgba(168, 159, 145, 0.7)"
                          }
                        : { backgroundColor: cat.color }
                    }
                  />
                  <span
                    className={
                      cat.detail
                        ? "truncate underline decoration-dotted decoration-[var(--border-strong)] underline-offset-2"
                        : "truncate"
                    }
                    style={{ color: "var(--text-secondary)" }}
                  >
                    {cat.label}
                  </span>
                  <span className="font-code text-right text-[11px]" style={{ color: "var(--text-primary)" }}>
                    {formatCompactTokens(cat.tokens)}
                  </span>
                  <span className="font-code w-12 text-right text-[11px]" style={{ color: "var(--text-muted)" }}>
                    {formatContextPercent(cat.percent, cat.tokens)}
                  </span>
                </div>
              ))}
            </div>
          )}

          {/* Collapsible Asset Inventories */}
          <div className="mt-3 space-y-1 pt-2" style={{ borderTop: "1px solid var(--border-subtle)" }}>
            <CollapsibleAssetList
              id="context-assets-mcp"
              label="MCP tools"
              items={contextSnapshot?.mcpToolsList ?? []}
              expanded={mcpExpanded}
              onToggle={() => setMcpExpanded((v) => !v)}
              emptyHint={
                <div className="space-y-1">
                  <div>No active MCP tools. Enable connectors in Settings or +.</div>
                  <button
                    type="button"
                    onClick={() => openSettings("mcp")}
                    className="inline-flex items-center gap-1 font-medium underline decoration-dotted underline-offset-2 hover:opacity-80"
                    style={{ color: "var(--accent)" }}
                  >
                    <span>Configure MCP in Settings</span>
                  </button>
                </div>
              }
            />
            <CollapsibleAssetList
              id="context-assets-memory"
              label="Memory files"
              items={contextSnapshot?.memoryFilesList ?? []}
              expanded={memoryExpanded}
              onToggle={() => setMemoryExpanded((v) => !v)}
              emptyHint={
                <>
                  No memory files loaded. Add <code className="font-code">AGENTS.md</code> or{" "}
                  <code className="font-code">.tracking-harness/MEMORY.md</code> in workspace.
                </>
              }
            />
            <CollapsibleAssetList
              id="context-assets-skills"
              label="Skills"
              items={contextSnapshot?.skillsList ?? []}
              expanded={skillsExpanded}
              onToggle={() => setSkillsExpanded((v) => !v)}
              emptyHint={
                <>
                  No skills loaded. Place <code className="font-code">SKILL.md</code> folders under{" "}
                  <code className="font-code">.tracking-harness/skills/</code>,{" "}
                  <code className="font-code">.agents/skills/</code>, or{" "}
                  <code className="font-code">~/.agents/skills/</code>.
                </>
              }
            />
          </div>
        </section>

        {/* 4. Connectors Section */}
        <section className="pt-3" style={{ borderTop: "1px solid var(--border-subtle)" }}>
          <div className="mb-2 flex items-center justify-between gap-2">
            <h3 className="text-[11px] font-semibold uppercase tracking-wider" style={{ color: "var(--text-muted)" }}>
              Connectors
            </h3>
            <button
              type="button"
              title="Manage MCP Connectors in Settings"
              aria-label="Manage MCP Connectors in Settings"
              onClick={() => openSettings("mcp")}
              className="rounded p-1 transition hover:bg-[var(--bg-hover)]"
              style={{ color: "var(--text-muted)" }}
            >
              <Settings className="h-3 w-3" />
            </button>
          </div>
          {(settings?.mcpServers ?? []).length === 0 ? (
            <div
              className="space-y-2 rounded-xl p-2.5 text-[11px]"
              style={{
                backgroundColor: "var(--bg-elevated)",
                border: "1px dashed var(--border-strong)",
                color: "var(--text-muted)"
              }}
            >
              <div>No connectors configured. Add MCP servers in Settings or +.</div>
              <button
                type="button"
                aria-label="Add MCP connector in Settings"
                onClick={() => openSettings("mcp")}
                className="inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1 text-[11px] font-medium transition hover:bg-[var(--bg-hover)]"
                style={{
                  color: "var(--accent)",
                  border: "1px solid var(--border-subtle)",
                  backgroundColor: "var(--bg-sidebar)"
                }}
              >
                <Plus className="h-3 w-3" />
                <span>Add MCP connector</span>
              </button>
            </div>
          ) : (
            <div className="space-y-1.5">
              {settings!.mcpServers.map((srv) => (
                <button
                  key={srv.id}
                  type="button"
                  aria-label={`Toggle connector ${srv.name}`}
                  title={srv.description || srv.name}
                  onClick={() => void toggleMcpServer(srv.id, !srv.enabled)}
                  className="flex w-full items-center justify-between gap-2 rounded-lg px-2 py-1.5 transition hover:bg-[var(--bg-hover)]"
                >
                  <div className="flex min-w-0 items-center gap-2">
                    <span
                      className="flex h-5 w-5 shrink-0 items-center justify-center rounded-md text-[10px] font-semibold"
                      style={{
                        backgroundColor: srv.enabled ? "var(--accent-soft)" : "var(--bg-hover)",
                        color: srv.enabled ? "var(--accent)" : "var(--text-muted)"
                      }}
                    >
                      {srv.name.slice(0, 1).toUpperCase()}
                    </span>
                    <span className="truncate" style={{ color: "var(--text-primary)" }}>
                      {srv.name}
                    </span>
                  </div>
                  <span
                    className="shrink-0 text-[10px]"
                    style={{ color: srv.enabled ? "var(--accent)" : "var(--text-muted)" }}
                  >
                    {srv.enabled ? "Active" : "Off"}
                  </span>
                </button>
              ))}
            </div>
          )}
        </section>
      </div>
    </aside>
  );
};
