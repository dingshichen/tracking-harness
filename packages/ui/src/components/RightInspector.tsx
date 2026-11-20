import React, { useState } from "react";
import {
  ChevronRight,
  Folder,
  Globe,
  Maximize2,
  Minus,
  MoreHorizontal,
  PanelRightClose,
  Terminal,
  X
} from "lucide-react";
import type { IPlatformBridge } from "../bridge/platform-bridge.js";
import { useHarnessStore } from "../store/useHarnessStore.js";
import { useOptionalContextMenu } from "./ContextMenu.js";

function formatCompactTokens(tokens: number): string {
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`;
  if (tokens >= 1_000) return `${(tokens / 1_000).toFixed(1).replace(/\.0$/, "")}k`;
  return String(tokens);
}

export const RightInspector: React.FC<{ platformBridge: IPlatformBridge }> = ({
  platformBridge
}) => {
  const {
    rightInspectorOpen,
    toggleRightInspector,
    openPanels,
    togglePanel,
    environment,
    contextSnapshot,
    settings,
    savePreset,
    toggleMcpServer,
    setModalOpen,
    refreshWorkspaceTree,
    showToast
  } = useHarnessStore();

  const ctxMenu = useOptionalContextMenu();
  const [mcpExpanded, setMcpExpanded] = useState(false);
  const [memoryExpanded, setMemoryExpanded] = useState(false);
  const [skillsExpanded, setSkillsExpanded] = useState(false);
  const [presetSavedNotice, setPresetSavedNotice] = useState(false);

  if (!rightInspectorOpen) return null;

  const rootSegments = (environment?.activeRoot ?? "")
    .replaceAll("\\", "/")
    .split("/")
    .filter(Boolean)
    .slice(-2)
    .join(" · ");

  const categories = contextSnapshot?.categories ?? [];
  const totalTokens = contextSnapshot?.totalTokens ?? 1_000_000;
  const usedTokens = contextSnapshot?.usedTokens ?? 0;
  const usedPercent = contextSnapshot?.usedPercent ?? 0;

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
        className="flex h-11 items-center justify-between px-2.5 pt-1"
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
            onClick={() => togglePanel("terminal")}
            className="rounded-lg p-1.5 transition hover:bg-[var(--bg-hover)]"
            style={{
              backgroundColor: openPanels.includes("terminal") ? "var(--bg-active)" : "transparent",
              color: openPanels.includes("terminal") ? "var(--text-primary)" : "var(--text-secondary)"
            }}
          >
            <Terminal className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            title="Toggle Diff Reviewer"
            onClick={() => togglePanel("diff")}
            className="rounded-lg px-1.5 py-1 font-code text-xs font-medium transition hover:bg-[var(--bg-hover)]"
            style={{
              backgroundColor: openPanels.includes("diff") ? "var(--bg-active)" : "transparent",
              color: openPanels.includes("diff") ? "var(--text-primary)" : "var(--text-secondary)"
            }}
          >
            ±
          </button>
          <button
            type="button"
            title="Toggle Built-in Browser / noVNC"
            onClick={() => togglePanel("browser")}
            className="rounded-lg p-1.5 transition hover:bg-[var(--bg-hover)]"
            style={{
              backgroundColor: openPanels.includes("browser") ? "var(--bg-active)" : "transparent",
              color: openPanels.includes("browser") ? "var(--text-primary)" : "var(--text-secondary)"
            }}
          >
            <Globe className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            title="Toggle File Explorer"
            onClick={() => togglePanel("files")}
            className="rounded-lg p-1.5 transition hover:bg-[var(--bg-hover)]"
            style={{
              backgroundColor: openPanels.includes("files") ? "var(--bg-active)" : "transparent",
              color: openPanels.includes("files") ? "var(--text-primary)" : "var(--text-secondary)"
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
          <div className="flex items-center gap-0.5">
            <button
              type="button"
              aria-label="Minimize"
              onClick={() => void platformBridge.minimizeWindow?.()}
              className="rounded p-1 transition hover:bg-[var(--bg-hover)]"
              style={{ color: "var(--text-secondary)" }}
            >
              <Minus className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              aria-label="Maximize"
              onClick={() => void platformBridge.toggleMaximizeWindow?.()}
              className="rounded p-1 transition hover:bg-[var(--bg-hover)]"
              style={{ color: "var(--text-secondary)" }}
            >
              <Maximize2 className="h-3 w-3" />
            </button>
            <button
              type="button"
              aria-label="Close"
              onClick={() => void platformBridge.closeWindow?.()}
              className="rounded p-1 transition hover:bg-red-500/20 hover:text-red-500"
              style={{ color: "var(--text-secondary)" }}
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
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
        <section>
          <div className="mb-2 flex items-baseline justify-between">
            <h3 className="text-[11px] font-semibold uppercase tracking-wider" style={{ color: "var(--text-muted)" }}>
              Context
            </h3>
            <div className="font-code text-[11px]" style={{ color: "var(--text-secondary)" }}>
              <span className="font-semibold" style={{ color: "var(--text-primary)" }}>
                {usedPercent}% used
              </span>{" "}
              · {formatCompactTokens(usedTokens)} / {formatCompactTokens(totalTokens)}
            </div>
          </div>

          {/* Multi-color horizontal stacked progress bar */}
          <div
            className="mb-3 flex h-2 w-full overflow-hidden rounded-full"
            style={{ backgroundColor: "var(--bg-hover)" }}
          >
            {categories
              .filter((c) => c.key !== "free_space" && c.percent > 0)
              .map((cat) => (
                <div
                  key={cat.key}
                  title={`${cat.label}: ${formatCompactTokens(cat.tokens)} (${cat.percent}%)`}
                  style={{
                    width: `${Math.max(0.8, cat.percent)}%`,
                    backgroundColor: cat.color
                  }}
                />
              ))}
          </div>

          {/* 4-column structured breakdown table */}
          <div className="space-y-1.5">
            {categories.map((cat) => (
              <div
                key={cat.key}
                title={cat.detail}
                className="grid grid-cols-[12px_1fr_auto_auto] items-center gap-2 text-[12px]"
              >
                <span
                  className="inline-block h-2 w-2 rounded-full"
                  style={{ backgroundColor: cat.color }}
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
                <span className="font-code w-10 text-right text-[11px]" style={{ color: "var(--text-muted)" }}>
                  {cat.percent}%
                </span>
              </div>
            ))}
          </div>

          {/* Collapsible Asset Inventories */}
          <div className="mt-3 space-y-1 pt-2" style={{ borderTop: "1px solid var(--border-subtle)" }}>
            <button
              type="button"
              onClick={() => setMcpExpanded((v) => !v)}
              className="flex w-full items-center justify-between rounded px-1 py-1 hover:bg-[var(--bg-hover)]"
            >
              <span className="flex items-center gap-1" style={{ color: "var(--text-secondary)" }}>
                <ChevronRight
                  className={`h-3 w-3 transition-transform ${mcpExpanded ? "rotate-90" : ""}`}
                />
                <span>MCP tools</span>
              </span>
              <span className="font-code rounded px-1.5 py-0.5 text-[10px]" style={{ backgroundColor: "var(--bg-hover)", color: "var(--text-primary)" }}>
                {contextSnapshot?.mcpToolsList.length ?? 0}
              </span>
            </button>
            {mcpExpanded && (
              <div className="space-y-1 pl-4 text-[11px]" style={{ color: "var(--text-muted)" }}>
                {(contextSnapshot?.mcpToolsList ?? []).length === 0 ? (
                  <div>No active MCP tools</div>
                ) : (
                  contextSnapshot!.mcpToolsList.map((t) => (
                    <div key={t.id} className="flex justify-between gap-2">
                      <span className="truncate">{t.name}</span>
                      <span className="font-code">{t.tokens}</span>
                    </div>
                  ))
                )}
              </div>
            )}

            <button
              type="button"
              onClick={() => setMemoryExpanded((v) => !v)}
              className="flex w-full items-center justify-between rounded px-1 py-1 hover:bg-[var(--bg-hover)]"
            >
              <span className="flex items-center gap-1" style={{ color: "var(--text-secondary)" }}>
                <ChevronRight
                  className={`h-3 w-3 transition-transform ${memoryExpanded ? "rotate-90" : ""}`}
                />
                <span>Memory files</span>
              </span>
              <span className="font-code rounded px-1.5 py-0.5 text-[10px]" style={{ backgroundColor: "var(--bg-hover)", color: "var(--text-primary)" }}>
                {contextSnapshot?.memoryFilesList.length ?? 0}
              </span>
            </button>
            {memoryExpanded && (
              <div className="space-y-1 pl-4 text-[11px]" style={{ color: "var(--text-muted)" }}>
                {(contextSnapshot?.memoryFilesList ?? []).map((m) => (
                  <div key={m.id} className="flex justify-between gap-2">
                    <span className="truncate">{m.name}</span>
                    <span className="font-code">{m.tokens}</span>
                  </div>
                ))}
              </div>
            )}

            <button
              type="button"
              onClick={() => setSkillsExpanded((v) => !v)}
              className="flex w-full items-center justify-between rounded px-1 py-1 hover:bg-[var(--bg-hover)]"
            >
              <span className="flex items-center gap-1" style={{ color: "var(--text-secondary)" }}>
                <ChevronRight
                  className={`h-3 w-3 transition-transform ${skillsExpanded ? "rotate-90" : ""}`}
                />
                <span>Skills</span>
              </span>
              <span className="font-code rounded px-1.5 py-0.5 text-[10px]" style={{ backgroundColor: "var(--bg-hover)", color: "var(--text-primary)" }}>
                {contextSnapshot?.skillsList.length ?? 0}
              </span>
            </button>
            {skillsExpanded && (
              <div className="space-y-1 pl-4 text-[11px]" style={{ color: "var(--text-muted)" }}>
                {(contextSnapshot?.skillsList ?? []).map((sk) => (
                  <div key={sk.id} className="flex justify-between gap-2">
                    <span className="truncate">{sk.name}</span>
                    <span className="font-code">{sk.tokens}</span>
                  </div>
                ))}
              </div>
            )}
          </div>
        </section>

        {/* 4. Connectors Section */}
        <section className="pt-3" style={{ borderTop: "1px solid var(--border-subtle)" }}>
          <h3 className="mb-2 text-[11px] font-semibold uppercase tracking-wider" style={{ color: "var(--text-muted)" }}>
            Connectors
          </h3>
          {(settings?.mcpServers ?? []).length === 0 ? (
            <div className="text-[11px]" style={{ color: "var(--text-muted)" }}>
              No connectors configured. Add MCP servers in Settings or +.
            </div>
          ) : (
            <div className="space-y-1.5">
              {settings!.mcpServers.map((srv) => (
                <button
                  key={srv.id}
                  type="button"
                  onClick={() => void toggleMcpServer(srv.id, !srv.enabled)}
                  className="flex w-full items-center justify-between rounded-lg px-2 py-1.5 transition hover:bg-[var(--bg-hover)]"
                >
                  <div className="flex items-center gap-2">
                    <span
                      className="flex h-5 w-5 items-center justify-center rounded-md text-[10px] font-semibold"
                      style={{
                        backgroundColor: srv.enabled ? "var(--accent-soft)" : "var(--bg-hover)",
                        color: srv.enabled ? "var(--accent)" : "var(--text-muted)"
                      }}
                    >
                      {srv.name.slice(0, 1).toUpperCase()}
                    </span>
                    <span style={{ color: "var(--text-primary)" }}>{srv.name}</span>
                  </div>
                  <span
                    className="text-[10px]"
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
