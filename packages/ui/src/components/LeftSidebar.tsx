import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Clock,
  Code2,
  MessageSquare,
  Moon,
  PanelLeftClose,
  Plus,
  Search,
  Settings,
  SlidersHorizontal,
  Sparkles,
  Sun
} from "lucide-react";
import type { SessionSummary } from "@tracking-harness/protocol";
import { useHarnessStore } from "../store/useHarnessStore.js";

function groupSessionsByDate(sessions: SessionSummary[]): Array<{
  label: string;
  items: SessionSummary[];
}> {
  const now = new Date();
  const todayKey = now.toDateString();
  const buckets = new Map<string, SessionSummary[]>();

  for (const s of sessions) {
    const dt = new Date(s.updatedAt || s.createdAt);
    const diffDays = Math.floor((now.getTime() - dt.getTime()) / (1000 * 60 * 60 * 24));
    let label: string;
    if (dt.toDateString() === todayKey) {
      label = "Today";
    } else if (diffDays <= 14) {
      label = dt.toLocaleDateString("en-US", { month: "short", day: "numeric" });
    } else {
      label = "Older";
    }
    const list = buckets.get(label) ?? [];
    list.push(s);
    buckets.set(label, list);
  }

  return Array.from(buckets.entries()).map(([label, items]) => ({ label, items }));
}

export const LeftSidebar: React.FC = () => {
  const {
    leftSidebarOpen,
    toggleLeftSidebar,
    workbenchMode,
    setWorkbenchMode,
    sessions,
    activeSessionId,
    selectSession,
    createNewSession,
    navCursor,
    navHistory,
    navigateBack,
    navigateForward,
    setModalOpen,
    settings,
    theme,
    toggleTheme,
    toggleRightInspector,
    setServerUrl
  } = useHarnessStore();

  const [collapsedGroups, setCollapsedGroups] = useState<Record<string, boolean>>({});
  const [gatewayOpen, setGatewayOpen] = useState(false);
  const gatewayRef = useRef<HTMLDivElement>(null);

  // Switch Gateway 菜单：外部点击或 Esc 收起
  useEffect(() => {
    if (!gatewayOpen) return;
    const onMouseDown = (e: MouseEvent) => {
      if (!gatewayRef.current?.contains(e.target as Node)) setGatewayOpen(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setGatewayOpen(false);
    };
    document.addEventListener("mousedown", onMouseDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onMouseDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [gatewayOpen]);

  const grouped = useMemo(() => groupSessionsByDate(sessions), [sessions]);

  if (!leftSidebarOpen) return null;

  const activeGateway =
    settings?.gateways.find((g) => g.id === settings.activeGatewayId) ??
    settings?.gateways[0];

  return (
    <aside
      aria-label="Left Sidebar"
      className="flex h-full w-[264px] shrink-0 flex-col select-none"
      style={{
        backgroundColor: "var(--bg-sidebar)",
        borderRight: "1px solid var(--border-subtle)"
      }}
    >
      {/* 1. Top global controls & Dual-Mode Segmented Control */}
      <div
        data-tauri-drag-region
        className="flex h-11 items-center justify-between px-3 pt-1"
      >
        <div className="flex items-center gap-0.5">
          <button
            type="button"
            title="Collapse sidebar"
            onClick={toggleLeftSidebar}
            className="rounded-lg p-1.5 transition hover:bg-[var(--bg-hover)]"
            style={{ color: "var(--text-secondary)" }}
          >
            <PanelLeftClose className="h-4 w-4" />
          </button>
          <button
            type="button"
            title="Toggle inspector panel"
            onClick={toggleRightInspector}
            className="rounded-lg p-1.5 transition hover:bg-[var(--bg-hover)]"
            style={{ color: "var(--text-secondary)" }}
          >
            <SlidersHorizontal className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            title="Back"
            disabled={navCursor <= 0}
            onClick={() => void navigateBack()}
            className="rounded-lg p-1 transition hover:bg-[var(--bg-hover)] disabled:opacity-30"
            style={{ color: "var(--text-secondary)" }}
          >
            <ChevronLeft className="h-4 w-4" />
          </button>
          <button
            type="button"
            title="Forward"
            disabled={navCursor >= navHistory.length - 1}
            onClick={() => void navigateForward()}
            className="rounded-lg p-1 transition hover:bg-[var(--bg-hover)] disabled:opacity-30"
            style={{ color: "var(--text-secondary)" }}
          >
            <ChevronRight className="h-4 w-4" />
          </button>
        </div>

        {/* Capsule Segmented Control: Cowork (Chat) vs </> (Code) */}
        <div
          role="tablist"
          aria-label="Workbench Mode"
          className="flex items-center rounded-full p-0.5"
          style={{
            backgroundColor: "var(--bg-hover)",
            border: "1px solid var(--border-subtle)"
          }}
        >
          <button
            type="button"
            role="tab"
            aria-selected={workbenchMode === "cowork"}
            title="Chat & Cowork mode"
            onClick={() => void setWorkbenchMode("cowork")}
            className="flex items-center gap-1 rounded-full px-2.5 py-1 text-xs font-medium transition"
            style={{
              backgroundColor:
                workbenchMode === "cowork" ? "var(--bg-elevated)" : "transparent",
              color:
                workbenchMode === "cowork"
                  ? "var(--text-primary)"
                  : "var(--text-secondary)"
            }}
          >
            <MessageSquare className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={workbenchMode === "code"}
            title="Code workbench mode (</>)"
            onClick={() => void setWorkbenchMode("code")}
            className="flex items-center gap-1 rounded-full px-2.5 py-1 text-xs font-medium transition"
            style={{
              backgroundColor:
                workbenchMode === "code" ? "var(--bg-elevated)" : "transparent",
              color:
                workbenchMode === "code" ? "var(--text-primary)" : "var(--text-secondary)"
            }}
          >
            <Code2 className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>

      {/* 2. Primary Actions */}
      <nav className="mt-2 space-y-0.5 px-2.5">
        <button
          type="button"
          onClick={() => void createNewSession()}
          className="flex w-full items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-sm font-medium transition hover:bg-[var(--bg-hover)]"
          style={{ color: "var(--text-primary)" }}
        >
          <Plus className="h-4 w-4" style={{ color: "var(--accent)" }} />
          <span>New</span>
        </button>
        <button
          type="button"
          onClick={() => setModalOpen("search", true)}
          className="flex w-full items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-sm transition hover:bg-[var(--bg-hover)]"
          style={{ color: "var(--text-secondary)" }}
        >
          <Search className="h-4 w-4" />
          <span>Search</span>
        </button>
        <button
          type="button"
          onClick={() => setModalOpen("customize", true)}
          className="flex w-full items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-sm transition hover:bg-[var(--bg-hover)]"
          style={{ color: "var(--text-secondary)" }}
        >
          <SlidersHorizontal className="h-4 w-4" />
          <span>Customize</span>
        </button>
        <button
          type="button"
          onClick={() => setModalOpen("routines", true)}
          className="flex w-full items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-sm transition hover:bg-[var(--bg-hover)]"
          style={{ color: "var(--text-secondary)" }}
        >
          <Clock className="h-4 w-4" />
          <span>Routines</span>
        </button>
      </nav>

      {/* 3. Chronological Grouped Session History */}
      <div className="slim-scroll mt-4 flex-1 overflow-y-auto px-2.5 pb-3">
        {grouped.map((group) => {
          const isCollapsed = collapsedGroups[group.label] ?? false;
          return (
            <div key={group.label} className="mb-3">
              <button
                type="button"
                onClick={() =>
                  setCollapsedGroups((p) => ({ ...p, [group.label]: !isCollapsed }))
                }
                className="mb-1 flex w-full items-center gap-1 px-2 py-1 text-[11px] font-medium tracking-wide uppercase"
                style={{ color: "var(--text-muted)" }}
              >
                <span>{group.label}</span>
                <ChevronDown
                  className={`h-3 w-3 transition-transform ${
                    isCollapsed ? "-rotate-90" : ""
                  }`}
                />
              </button>

              {!isCollapsed && (
                <div className="space-y-0.5">
                  {group.items.map((item) => {
                    const active = item.id === activeSessionId;
                    return (
                      <button
                        key={item.id}
                        type="button"
                        onClick={() => void selectSession(item.id, true)}
                        className="block w-full truncate rounded-lg px-2.5 py-1.5 text-left text-[13px] transition"
                        style={{
                          backgroundColor: active ? "var(--bg-active)" : "transparent",
                          color: active ? "var(--text-primary)" : "var(--text-secondary)"
                        }}
                        title={item.title}
                      >
                        {item.title}
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          );
        })}
      </div>

      {/* 4. Sticky Account & Gateway Footer */}
      <div
        ref={gatewayRef}
        className="relative flex items-center justify-between px-3 py-2.5"
        style={{ borderTop: "1px solid var(--border-subtle)" }}
      >
        <button
          type="button"
          onClick={() => setGatewayOpen((v) => !v)}
          className="flex min-w-0 items-center gap-2 rounded-lg px-2 py-1 text-xs transition hover:bg-[var(--bg-hover)]"
        >
          <Sparkles className="h-3.5 w-3.5 shrink-0" style={{ color: "var(--accent)" }} />
          <span className="truncate font-medium" style={{ color: "var(--text-primary)" }}>
            {activeGateway?.accountName ?? "forev"}
          </span>
          <span className="truncate" style={{ color: "var(--text-muted)" }}>
            · {activeGateway?.label ?? "Gateway"}
          </span>
          <ChevronDown className="h-3 w-3 shrink-0" style={{ color: "var(--text-muted)" }} />
        </button>

        <div className="flex items-center gap-0.5">
          <button
            type="button"
            title={theme === "light" ? "Switch to dark theme" : "Switch to light theme"}
            onClick={toggleTheme}
            className="rounded-lg p-1.5 transition hover:bg-[var(--bg-hover)]"
            style={{ color: "var(--text-secondary)" }}
          >
            {theme === "light" ? <Moon className="h-3.5 w-3.5" /> : <Sun className="h-3.5 w-3.5" />}
          </button>
          <button
            type="button"
            title="Settings"
            onClick={() => setModalOpen("settings", true)}
            className="rounded-lg p-1.5 transition hover:bg-[var(--bg-hover)]"
            style={{ color: "var(--text-secondary)" }}
          >
            <Settings className="h-3.5 w-3.5" />
          </button>
        </div>

        {gatewayOpen && (
          <div
            className="absolute bottom-12 left-3 z-30 w-60 rounded-xl p-1.5"
            style={{
              backgroundColor: "var(--bg-elevated)",
              border: "1px solid var(--border-strong)",
              boxShadow: "var(--shadow-popover)"
            }}
          >
            <div
              className="px-2 py-1 text-[11px] font-medium uppercase"
              style={{ color: "var(--text-muted)" }}
            >
              Switch Gateway
            </div>
            {(settings?.gateways ?? []).map((gw) => (
              <button
                key={gw.id}
                type="button"
                onClick={() => {
                  setGatewayOpen(false);
                  if (gw.url) void setServerUrl(gw.url);
                }}
                className="flex w-full items-center justify-between rounded-lg px-2 py-1.5 text-left text-xs transition hover:bg-[var(--bg-hover)]"
              >
                <span style={{ color: "var(--text-primary)" }}>{gw.label}</span>
                <span className="font-code text-[11px]" style={{ color: "var(--text-muted)" }}>
                  {gw.type}
                </span>
              </button>
            ))}
          </div>
        )}
      </div>
    </aside>
  );
};
