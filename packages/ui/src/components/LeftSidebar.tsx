import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  Archive,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Clock,
  Code2,
  ExternalLink,
  Folder,
  GitBranch,
  LogOut,
  MessageSquare,
  Moon,
  MoreHorizontal,
  PanelLeftClose,
  Pin,
  Plus,
  Search,
  Settings,
  SlidersHorizontal,
  Sparkles,
  Sun
} from "lucide-react";
import type { SessionSummary } from "@tracking-harness/protocol";
import { isEnvironmentGitRepo, useHarnessStore } from "../store/useHarnessStore.js";
import { WorktreeCleanupDialog } from "./WorktreeCleanupDialog.js";
import {
  formatPermissionModeLabel,
  formatSandboxStatusLabel,
  formatSessionTitleForDisplay
} from "../utils/labels.js";
import {
  buildEditableContextMenuItems,
  useContextMenu,
  type ContextMenuItem
} from "./ContextMenu.js";
import { ModalBackdrop } from "./Modals.js";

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
      label = "今天";
    } else if (diffDays <= 14) {
      label = dt.toLocaleDateString("zh-CN", { month: "short", day: "numeric" });
    } else {
      label = "更早";
    }
    const list = buckets.get(label) ?? [];
    list.push(s);
    buckets.set(label, list);
  }

  return Array.from(buckets.entries()).map(([label, items]) => ({ label, items }));
}

interface GroupDialogState {
  kind: "create" | "rename";
  groupId?: string;
  assignSessionId?: string;
  initialName?: string;
}

const InlineRenameInput: React.FC<{
  initialValue: string;
  onCommit: (nextTitle: string) => void;
  onCancel: () => void;
}> = ({ initialValue, onCommit, onCancel }) => {
  const [draft, setDraft] = useState(initialValue);
  const inputRef = useRef<HTMLInputElement>(null);
  const { openContextMenu } = useContextMenu();
  const showToast = useHarnessStore((s) => s.showToast);

  useEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    el.focus();
    el.select();
  }, []);

  const commitOnceRef = useRef(false);
  const submit = () => {
    if (commitOnceRef.current) return;
    commitOnceRef.current = true;
    const trimmed = draft.trim();
    if (!trimmed || trimmed === initialValue) {
      onCancel();
    } else {
      onCommit(trimmed);
    }
  };

  return (
    <input
      ref={inputRef}
      type="text"
      aria-label="重命名对话"
      value={draft}
      onChange={(e) => setDraft(e.target.value)}
      onClick={(e) => e.stopPropagation()}
      onContextMenu={(e) => {
        openContextMenu(
          e,
          buildEditableContextMenuItems(e.currentTarget, { onToast: showToast })
        );
      }}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.key === "Enter" && !e.nativeEvent.isComposing) {
          e.preventDefault();
          submit();
        } else if (e.key === "Escape") {
          e.preventDefault();
          commitOnceRef.current = true;
          onCancel();
        }
      }}
      onBlur={submit}
      className="w-full rounded-lg px-2 py-1 text-[13px] outline-none"
      style={{
        backgroundColor: "var(--bg-elevated)",
        border: "1px solid var(--accent)",
        color: "var(--text-primary)"
      }}
    />
  );
};

export const LeftSidebar: React.FC = () => {
  const {
    leftSidebarOpen,
    toggleLeftSidebar,
    workbenchMode,
    setWorkbenchMode,
    sessions,
    sessionGroups,
    activeSessionId,
    selectSession,
    createNewSession,
    toggleSessionUnread,
    toggleSessionPin,
    renameSession,
    moveSessionToGroup,
    toggleSessionArchive,
    deleteSession,
    createSessionGroup,
    renameSessionGroup,
    deleteSessionGroup,
    navCursor,
    navHistory,
    navigateBack,
    navigateForward,
    setModalOpen,
    openSettings,
    settings,
    theme,
    toggleTheme,
    toggleRightInspector,
    setServerUrl,
    currentUser,
    activeOrg,
    workspaces,
    activeWorkspaceId,
    selectWorkspace,
    createWorkspace,
    executionMode,
    platformBridge,
    openControlCenterPortal,
    logoutFromControlCenter,
    presets,
    environment,
    showToast
  } = useHarnessStore();

  const [newWorkspaceName, setNewWorkspaceName] = useState("");

  const { openContextMenu } = useContextMenu();
  const [collapsedGroups, setCollapsedGroups] = useState<Record<string, boolean>>({
    __archived__: true
  });
  const [gatewayOpen, setGatewayOpen] = useState(false);
  const [newPresetMenuOpen, setNewPresetMenuOpen] = useState(false);
  const [renamingSessionId, setRenamingSessionId] = useState<string | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<SessionSummary | null>(null);
  const [deletingSession, setDeletingSession] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [worktreeDialog, setWorktreeDialog] = useState<{
    session: SessionSummary;
    mode: "delete" | "archive";
  } | null>(null);
  const [groupDialog, setGroupDialog] = useState<GroupDialogState | null>(null);
  const [groupNameInput, setGroupNameInput] = useState("");
  const gatewayRef = useRef<HTMLDivElement>(null);
  const newPresetRef = useRef<HTMLDivElement>(null);

  // Switch Gateway 与新建预设菜单：外部点击或 Esc 收起
  useEffect(() => {
    if (!gatewayOpen && !newPresetMenuOpen) return;
    const onMouseDown = (e: MouseEvent) => {
      if (gatewayOpen && !gatewayRef.current?.contains(e.target as Node)) {
        setGatewayOpen(false);
      }
      if (newPresetMenuOpen && !newPresetRef.current?.contains(e.target as Node)) {
        setNewPresetMenuOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setGatewayOpen(false);
        setNewPresetMenuOpen(false);
      }
    };
    document.addEventListener("mousedown", onMouseDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onMouseDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [gatewayOpen, newPresetMenuOpen]);

  const validGroupIds = useMemo(
    () => new Set(sessionGroups.map((g) => g.id)),
    [sessionGroups]
  );

  const archivedSessions = useMemo(
    () => sessions.filter((s) => Boolean(s.isArchived)),
    [sessions]
  );
  const activeSessions = useMemo(
    () => sessions.filter((s) => !s.isArchived),
    [sessions]
  );
  const pinnedSessions = useMemo(
    () => activeSessions.filter((s) => Boolean(s.isPinned)),
    [activeSessions]
  );
  const ungroupedSessions = useMemo(
    () =>
      activeSessions.filter(
        (s) => !s.isPinned && (!s.groupId || !validGroupIds.has(s.groupId))
      ),
    [activeSessions, validGroupIds]
  );
  const grouped = useMemo(
    () => groupSessionsByDate(ungroupedSessions),
    [ungroupedSessions]
  );

  if (!leftSidebarOpen) return null;

  const activeGateway =
    settings?.gateways?.find((g) => g.id === settings.activeGatewayId) ??
    settings?.gateways?.[0];
  const activeWorkspace = workspaces.find((w) => w.id === activeWorkspaceId);
  const accountDisplayName = currentUser
    ? currentUser.displayName
    : (activeGateway?.accountName ?? "forev");
  const environmentSubLabel = currentUser
    ? executionMode === "local-daemon"
      ? "本地守护进程"
      : (activeWorkspace?.name ?? activeOrg?.name ?? "工作区")
    : (activeGateway?.label === "Local Daemon" ? "本地守护进程" : (activeGateway?.label ?? "网关"));
  const accountTriggerTitle = currentUser
    ? `${accountDisplayName} · ${environmentSubLabel}${activeOrg?.name ? ` (${activeOrg.name})` : ""}`
    : `${accountDisplayName} · ${environmentSubLabel}`;
  const accountTriggerAriaLabel = currentUser
    ? `账户与工作区菜单：${accountDisplayName} · ${environmentSubLabel}`
    : `账户与网关菜单：${accountDisplayName} · ${environmentSubLabel}`;

  const canUseWorktree = workbenchMode === "code" && isEnvironmentGitRepo(environment);

  const openGroupPrompt = (state: GroupDialogState) => {
    setGroupNameInput(state.initialName ?? "");
    setGroupDialog(state);
  };

  const requestDeleteSession = (item: SessionSummary) => {
    if (item.worktree) {
      setWorktreeDialog({ session: item, mode: "delete" });
      return;
    }
    setDeleteError(null);
    setDeletingSession(false);
    setDeleteTarget(item);
  };

  const requestArchiveToggle = (item: SessionSummary) => {
    if (!item.isArchived && item.worktree) {
      setWorktreeDialog({ session: item, mode: "archive" });
      return;
    }
    void toggleSessionArchive(item.id);
  };

  /**
   * 为单条对话记录构建 Claude 风格的中文右键菜单（标记未读/已读、置顶、重命名、移动到分组、归档、删除）。
   * @author ding.shichen
   */
  const buildSessionContextMenu = (item: SessionSummary): ContextMenuItem[] => {
    const groupChildren: ContextMenuItem[] = sessionGroups.map((grp) => ({
      id: `move-grp-${grp.id}`,
      label: grp.name,
      checked: item.groupId === grp.id,
      onSelect: () => {
        void moveSessionToGroup(item.id, grp.id);
      }
    }));

    if (item.groupId) {
      if (groupChildren.length > 0) {
        groupChildren.push({ id: "move-grp-div-1", type: "divider" });
      }
      groupChildren.push({
        id: "move-grp-clear",
        label: "移出分组",
        onSelect: () => {
          void moveSessionToGroup(item.id, null);
        }
      });
    }

    if (groupChildren.length > 0) {
      groupChildren.push({ id: "move-grp-div-2", type: "divider" });
    }
    groupChildren.push({
      id: "move-grp-new",
      label: "+ 新建分组...",
      onSelect: () => {
        openGroupPrompt({ kind: "create", assignSessionId: item.id });
      }
    });

    return [
      {
        id: "session-unread",
        label: item.isUnread ? "标记为已读" : "标记为未读",
        shortcut: "U",
        shortcutKey: "u",
        onSelect: () => {
          void toggleSessionUnread(item.id);
        }
      },
      { id: "session-div-1", type: "divider" },
      {
        id: "session-pin",
        label: item.isPinned ? "取消置顶" : "置顶",
        shortcut: "P",
        shortcutKey: "p",
        onSelect: () => {
          void toggleSessionPin(item.id);
        }
      },
      {
        id: "session-rename",
        label: "重命名",
        shortcut: "R",
        shortcutKey: "r",
        onSelect: () => {
          setRenamingSessionId(item.id);
        }
      },
      {
        id: "session-group",
        label: "移动到分组",
        children: groupChildren
      },
      { id: "session-div-2", type: "divider" },
      {
        id: "session-archive",
        label: item.isArchived ? "取消归档" : "归档",
        shortcut: "A",
        shortcutKey: "a",
        onSelect: () => {
          requestArchiveToggle(item);
        }
      },
      {
        id: "session-delete",
        label: "删除",
        shortcut: "D",
        shortcutKey: "d",
        danger: true,
        onSelect: () => {
          requestDeleteSession(item);
        }
      }
    ];
  };

  const renderSessionRow = (item: SessionSummary) => {
    const active = item.id === activeSessionId;
    const isRenaming = renamingSessionId === item.id;
    const displayTitle = formatSessionTitleForDisplay(item.title);

    return (
      <div
        key={item.id}
        data-session-id={item.id}
        onContextMenu={(e) => {
          if (isRenaming) return;
          openContextMenu(e, buildSessionContextMenu(item));
        }}
        className="group relative flex items-center rounded-lg transition"
        style={{
          backgroundColor: active ? "var(--bg-active)" : "transparent"
        }}
      >
        {isRenaming ? (
          <div className="w-full px-1 py-0.5">
            <InlineRenameInput
              initialValue={item.title}
              onCommit={(nextTitle) => {
                setRenamingSessionId(null);
                void renameSession(item.id, nextTitle);
              }}
              onCancel={() => setRenamingSessionId(null)}
            />
          </div>
        ) : (
          <>
            <button
              type="button"
              onClick={() => void selectSession(item.id, true)}
              onKeyDown={(e) => {
                if (e.ctrlKey || e.metaKey || e.altKey || e.nativeEvent.isComposing) return;
                const k = e.key.toLowerCase();
                if (k === "u") {
                  e.preventDefault();
                  void toggleSessionUnread(item.id);
                } else if (k === "p") {
                  e.preventDefault();
                  void toggleSessionPin(item.id);
                } else if (k === "r") {
                  e.preventDefault();
                  setRenamingSessionId(item.id);
                } else if (k === "a") {
                  e.preventDefault();
                  requestArchiveToggle(item);
                } else if (k === "d" || e.key === "Delete") {
                  e.preventDefault();
                  requestDeleteSession(item);
                }
              }}
              className={`flex min-w-0 flex-1 items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[13px] transition hover:bg-[var(--bg-hover)] ${
                item.isUnread ? "font-medium" : ""
              }`}
              style={{
                color:
                  active || item.isUnread
                    ? "var(--text-primary)"
                    : "var(--text-secondary)"
              }}
              title={displayTitle}
            >
              {item.isUnread && (
                <span
                  aria-label="未读"
                  className="h-1.5 w-1.5 shrink-0 rounded-full"
                  style={{ backgroundColor: "var(--accent)" }}
                />
              )}
              {item.worktree && (
                <span
                  className="inline-flex shrink-0"
                  title={`独立 Git Worktree 分支：${item.worktree.branch}`}
                >
                  <GitBranch
                    className="h-3 w-3"
                    style={{ color: "var(--accent)" }}
                    aria-label="独立 Git Worktree"
                  />
                </span>
              )}
              <span className="truncate">{displayTitle}</span>
            </button>

            <button
              type="button"
              aria-label={`对话操作：${displayTitle}`}
              title="对话操作"
              onClick={(e) => {
                e.stopPropagation();
                const rect = e.currentTarget.getBoundingClientRect();
                openContextMenu(
                  {
                    clientX: rect.right - 4,
                    clientY: rect.bottom + 4,
                    currentTarget: e.currentTarget
                  },
                  buildSessionContextMenu(item)
                );
              }}
              className="mr-1 rounded-md p-1 opacity-0 transition group-hover:opacity-100 focus:opacity-100 hover:bg-[var(--bg-hover)]"
              style={{ color: "var(--text-muted)" }}
            >
              <MoreHorizontal className="h-3.5 w-3.5" />
            </button>
          </>
        )}
      </div>
    );
  };

  const startSessionWithPreset = (presetId: string, groupId?: string) => {
    void createNewSession({ presetId, groupId }).catch((err) => {
      showToast(`按预设新建对话失败：${err instanceof Error ? err.message : String(err)}`);
    });
  };

  const handleSidebarBackgroundContextMenu = (e: React.MouseEvent) => {
    openContextMenu(e, [
      {
        id: "sb-new-chat",
        label: "新建对话",
        onSelect: () => {
          void createNewSession();
        }
      },
      ...(presets.length > 0
        ? [
            {
              id: "sb-new-chat-preset",
              label: "使用环境预设新建对话",
              children: presets.map((preset) => ({
                id: `sb-new-preset-${preset.id}`,
                label: preset.name,
                onSelect: () => startSessionWithPreset(preset.id)
              }))
            }
          ]
        : []),
      {
        id: "sb-new-group",
        label: "新建分组",
        onSelect: () => {
          openGroupPrompt({ kind: "create" });
        }
      },
      {
        id: "sb-search",
        label: "搜索对话",
        onSelect: () => {
          setModalOpen("search", true);
        }
      },
      { id: "sb-div-1", type: "divider" },
      {
        id: "sb-collapse",
        label: "收起左侧边栏",
        onSelect: toggleLeftSidebar
      }
    ]);
  };

  return (
    <aside
      aria-label="左侧导航栏"
      onContextMenu={handleSidebarBackgroundContextMenu}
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
            title="收起左侧导航栏"
            onClick={toggleLeftSidebar}
            className="rounded-lg p-1.5 transition hover:bg-[var(--bg-hover)]"
            style={{ color: "var(--text-secondary)" }}
          >
            <PanelLeftClose className="h-4 w-4" />
          </button>
          <button
            type="button"
            title="打开/关闭右侧检查器"
            onClick={toggleRightInspector}
            className="rounded-lg p-1.5 transition hover:bg-[var(--bg-hover)]"
            style={{ color: "var(--text-secondary)" }}
          >
            <SlidersHorizontal className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            title="后退"
            disabled={navCursor <= 0}
            onClick={() => void navigateBack()}
            className="rounded-lg p-1 transition hover:bg-[var(--bg-hover)] disabled:opacity-30"
            style={{ color: "var(--text-secondary)" }}
          >
            <ChevronLeft className="h-4 w-4" />
          </button>
          <button
            type="button"
            title="前进"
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
          aria-label="工作模式"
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
            title="对话协作模式"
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
            title="代码工作台模式 (</>)"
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
        <div ref={newPresetRef} className="relative flex items-center gap-1">
          <button
            type="button"
            onClick={() => {
              setNewPresetMenuOpen(false);
              void createNewSession();
            }}
            className="flex min-w-0 flex-1 items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-sm font-medium transition hover:bg-[var(--bg-hover)]"
            style={{ color: "var(--text-primary)" }}
          >
            <Plus className="h-4 w-4 shrink-0" style={{ color: "var(--accent)" }} />
            <span className="truncate">新建对话</span>
          </button>
          {presets.length > 0 && (
            <button
              type="button"
              aria-label="从环境预设新建对话"
              aria-expanded={newPresetMenuOpen}
              aria-haspopup="menu"
              title="使用环境预设新建对话"
              onClick={() => setNewPresetMenuOpen((v) => !v)}
              className="shrink-0 rounded-lg p-1.5 transition hover:bg-[var(--bg-hover)]"
              style={{ color: "var(--text-secondary)" }}
            >
              <ChevronDown className="h-3.5 w-3.5" />
            </button>
          )}
          {canUseWorktree && (
            <button
              type="button"
              data-testid="sidebar-new-worktree-session-btn"
              aria-label="使用独立 Git Worktree 新建对话"
              title="使用独立 Git Worktree 新建对话"
              onClick={() => {
                setNewPresetMenuOpen(false);
                void createNewSession({ useWorktree: true });
                showToast("已开启独立 Git Worktree 草稿会话");
              }}
              className="shrink-0 rounded-lg p-1.5 transition hover:bg-[var(--bg-hover)]"
              style={{ color: "var(--accent)" }}
            >
              <GitBranch className="h-3.5 w-3.5" />
            </button>
          )}
          {newPresetMenuOpen && presets.length > 0 && (
            <div
              role="menu"
              aria-label="新建对话预设列表"
              className="absolute top-full left-0 right-0 z-30 mt-1 rounded-xl p-1.5"
              style={{
                backgroundColor: "var(--bg-elevated)",
                border: "1px solid var(--border-strong)",
                boxShadow: "var(--shadow-popover)"
              }}
            >
              <div
                className="px-2 py-1 text-[10px] font-semibold uppercase tracking-wider"
                style={{ color: "var(--text-muted)" }}
              >
                选择预设发起对话
              </div>
              <div className="slim-scroll max-h-52 space-y-0.5 overflow-y-auto">
                {presets.map((preset) => (
                  <button
                    key={preset.id}
                    type="button"
                    role="menuitem"
                    aria-label={`使用预设 ${preset.name} 新建对话`}
                    onClick={() => {
                      setNewPresetMenuOpen(false);
                      startSessionWithPreset(preset.id);
                    }}
                    className="flex w-full flex-col rounded-lg px-2 py-1.5 text-left text-xs transition hover:bg-[var(--bg-hover)]"
                  >
                    <span className="truncate font-medium" style={{ color: "var(--text-primary)" }}>
                      {preset.name}
                    </span>
                    <span className="font-code truncate text-[10px]" style={{ color: "var(--text-muted)" }}>
                      {formatPermissionModeLabel(preset.permissionMode)} · {preset.connectorIds.length} MCP
                    </span>
                  </button>
                ))}
              </div>
            </div>
          )}
        </div>
        <button
          type="button"
          title="搜索对话 (Ctrl+K)"
          onClick={() => setModalOpen("search", true)}
          className="flex w-full items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-sm transition hover:bg-[var(--bg-hover)]"
          style={{ color: "var(--text-secondary)" }}
        >
          <Search className="h-4 w-4" />
          <span>搜索</span>
        </button>
        <button
          type="button"
          onClick={() => setModalOpen("customize", true)}
          className="flex w-full items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-sm transition hover:bg-[var(--bg-hover)]"
          style={{ color: "var(--text-secondary)" }}
        >
          <SlidersHorizontal className="h-4 w-4" />
          <span>自定义</span>
        </button>
        <button
          type="button"
          onClick={() => setModalOpen("routines", true)}
          className="flex w-full items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-sm transition hover:bg-[var(--bg-hover)]"
          style={{ color: "var(--text-secondary)" }}
        >
          <Clock className="h-4 w-4" />
          <span>例行任务</span>
        </button>
      </nav>

      {/* 3. Pinned, Custom Groups, Chronological History & Archived */}
      <div className="slim-scroll mt-4 flex-1 overflow-y-auto px-2.5 pb-3">
        {sessions.length === 0 && (
          <div
            className="px-2.5 py-6 text-center text-xs"
            style={{ color: "var(--text-muted)" }}
          >
            暂无对话记录
          </div>
        )}

        {pinnedSessions.length > 0 && (
          <div className="mb-3">
            <button
              type="button"
              onClick={() =>
                setCollapsedGroups((p) => ({
                  ...p,
                  __pinned__: !(p.__pinned__ ?? false)
                }))
              }
              className="mb-1 flex w-full items-center gap-1 px-2 py-1 text-[11px] font-medium tracking-wide"
              style={{ color: "var(--text-muted)" }}
            >
              <Pin className="h-3 w-3" />
              <span>置顶</span>
              <ChevronDown
                className={`h-3 w-3 transition-transform ${
                  collapsedGroups.__pinned__ ? "-rotate-90" : ""
                }`}
              />
            </button>
            {!collapsedGroups.__pinned__ && (
              <div className="space-y-0.5">{pinnedSessions.map(renderSessionRow)}</div>
            )}
          </div>
        )}

        {sessionGroups.map((grp) => {
          const groupKey = `__group_${grp.id}`;
          const isCollapsed = collapsedGroups[groupKey] ?? false;
          const groupItems = activeSessions.filter(
            (s) => !s.isPinned && s.groupId === grp.id
          );
          return (
            <div key={grp.id} className="mb-3">
              <button
                type="button"
                onClick={() =>
                  setCollapsedGroups((p) => ({ ...p, [groupKey]: !isCollapsed }))
                }
                onContextMenu={(e) => {
                  openContextMenu(e, [
                    {
                      id: "grp-new-chat",
                      label: "在此分组中新建对话",
                      onSelect: () => {
                        void createNewSession({ groupId: grp.id });
                      }
                    },
                    ...(presets.length > 0
                      ? [
                          {
                            id: "grp-new-chat-preset",
                            label: "使用环境预设在此分组新建",
                            children: presets.map((preset) => ({
                              id: `grp-new-preset-${preset.id}`,
                              label: preset.name,
                              onSelect: () => startSessionWithPreset(preset.id, grp.id)
                            }))
                          }
                        ]
                      : []),
                    {
                      id: "grp-rename",
                      label: "重命名分组",
                      onSelect: () => {
                        openGroupPrompt({
                          kind: "rename",
                          groupId: grp.id,
                          initialName: grp.name
                        });
                      }
                    },
                    { id: "grp-div-1", type: "divider" },
                    {
                      id: "grp-delete",
                      label: "解散分组",
                      danger: true,
                      onSelect: () => {
                        void deleteSessionGroup(grp.id);
                      }
                    }
                  ]);
                }}
                className="mb-1 flex w-full items-center justify-between gap-1 px-2 py-1 text-[11px] font-medium tracking-wide"
                style={{ color: "var(--text-muted)" }}
              >
                <span className="flex min-w-0 items-center gap-1.5">
                  <Folder className="h-3 w-3 shrink-0" />
                  <span className="truncate">{grp.name}</span>
                  <ChevronDown
                    className={`h-3 w-3 shrink-0 transition-transform ${
                      isCollapsed ? "-rotate-90" : ""
                    }`}
                  />
                </span>
                <span className="font-code text-[10px]">{groupItems.length}</span>
              </button>

              {!isCollapsed && (
                <div className="space-y-0.5">
                  {groupItems.length === 0 ? (
                    <div
                      className="px-2.5 py-1 text-[11px]"
                      style={{ color: "var(--text-muted)" }}
                    >
                      暂无对话
                    </div>
                  ) : (
                    groupItems.map(renderSessionRow)
                  )}
                </div>
              )}
            </div>
          );
        })}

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
                <div className="space-y-0.5">{group.items.map(renderSessionRow)}</div>
              )}
            </div>
          );
        })}

        {archivedSessions.length > 0 && (
          <div className="mt-4 pt-2" style={{ borderTop: "1px solid var(--border-subtle)" }}>
            <button
              type="button"
              onClick={() =>
                setCollapsedGroups((p) => ({
                  ...p,
                  __archived__: !(p.__archived__ ?? true)
                }))
              }
              className="mb-1 flex w-full items-center justify-between gap-1 px-2 py-1 text-[11px] font-medium tracking-wide"
              style={{ color: "var(--text-muted)" }}
            >
              <span className="flex items-center gap-1.5">
                <Archive className="h-3 w-3" />
                <span>已归档</span>
                <ChevronDown
                  className={`h-3 w-3 transition-transform ${
                    collapsedGroups.__archived__ ? "-rotate-90" : ""
                  }`}
                />
              </span>
              <span className="font-code text-[10px]">{archivedSessions.length}</span>
            </button>
            {!collapsedGroups.__archived__ && (
              <div className="space-y-0.5">{archivedSessions.map(renderSessionRow)}</div>
            )}
          </div>
        )}
      </div>

      {/* 4. Sticky Account & Gateway Footer */}
      <div
        ref={gatewayRef}
        className="relative flex items-center justify-between gap-1 px-2.5 py-2"
        style={{ borderTop: "1px solid var(--border-subtle)" }}
      >
        <button
          type="button"
          data-testid="sidebar-account-trigger"
          title={accountTriggerTitle}
          aria-label={accountTriggerAriaLabel}
          aria-expanded={gatewayOpen}
          aria-haspopup="menu"
          onClick={() => setGatewayOpen((v) => !v)}
          className="flex min-w-0 flex-1 items-center gap-2 rounded-lg px-1.5 py-1 text-left transition hover:bg-[var(--bg-hover)]"
        >
          <Sparkles className="h-3.5 w-3.5 shrink-0" style={{ color: "var(--accent)" }} />
          <span className="flex min-w-0 flex-1 flex-col leading-tight">
            <span
              data-testid="sidebar-account-name"
              className="truncate text-xs font-medium"
              style={{ color: "var(--text-primary)" }}
            >
              {accountDisplayName}
            </span>
            <span
              data-testid="sidebar-environment-label"
              className="truncate text-[11px]"
              style={{ color: "var(--text-muted)" }}
            >
              {environmentSubLabel}
            </span>
          </span>
          <ChevronDown className="h-3 w-3 shrink-0" style={{ color: "var(--text-muted)" }} />
        </button>

        <div className="flex shrink-0 items-center gap-0.5">
          <button
            type="button"
            title={theme === "light" ? "切换到深色主题" : "切换到浅色主题"}
            onClick={toggleTheme}
            className="rounded-lg p-1.5 transition hover:bg-[var(--bg-hover)]"
            style={{ color: "var(--text-secondary)" }}
          >
            {theme === "light" ? <Moon className="h-3.5 w-3.5" /> : <Sun className="h-3.5 w-3.5" />}
          </button>
          <button
            type="button"
            title="设置"
            onClick={() => setModalOpen("settings", true)}
            className="rounded-lg p-1.5 transition hover:bg-[var(--bg-hover)]"
            style={{ color: "var(--text-secondary)" }}
          >
            <Settings className="h-3.5 w-3.5" />
          </button>
        </div>

        {gatewayOpen && (
          <div
            className="absolute bottom-full left-2.5 z-30 mb-1.5 w-68 rounded-xl p-2"
            style={{
              backgroundColor: "var(--bg-elevated)",
              border: "1px solid var(--border-strong)",
              boxShadow: "var(--shadow-popover)"
            }}
          >
            {currentUser ? (
              <div className="space-y-2 text-xs">
                <div className="px-2 py-1" style={{ borderBottom: "1px solid var(--border-subtle)" }}>
                  <div className="truncate font-semibold" style={{ color: "var(--text-primary)" }}>
                    {currentUser.displayName}
                  </div>
                  <div className="truncate text-[11px]" style={{ color: "var(--text-muted)" }}>
                    {currentUser.email} · {activeOrg?.name}
                  </div>
                </div>

                {executionMode === "cloud" ? (
                  <div>
                    <div
                      className="px-2 py-0.5 text-[10px] font-medium uppercase"
                      style={{ color: "var(--text-muted)" }}
                    >
                      工作区
                    </div>
                    <div className="slim-scroll max-h-36 space-y-0.5 overflow-y-auto">
                      {workspaces.map((ws) => (
                        <button
                          key={ws.id}
                          type="button"
                          onClick={() => {
                            setGatewayOpen(false);
                            void selectWorkspace(ws.id);
                          }}
                          className="flex w-full items-center justify-between rounded-lg px-2 py-1.5 text-left transition hover:bg-[var(--bg-hover)]"
                          style={{
                            backgroundColor: ws.id === activeWorkspaceId ? "var(--bg-active)" : "transparent"
                          }}
                        >
                          <span className="truncate" style={{ color: "var(--text-primary)" }}>
                            {ws.name}
                          </span>
                          <span className="font-code text-[10px]" style={{ color: "var(--text-muted)" }}>
                            {formatSandboxStatusLabel(ws.sandboxStatus)}
                          </span>
                        </button>
                      ))}
                    </div>
                    <form
                      onSubmit={(e) => {
                        e.preventDefault();
                        if (!newWorkspaceName.trim()) return;
                        const name = newWorkspaceName.trim();
                        setNewWorkspaceName("");
                        setGatewayOpen(false);
                        void createWorkspace(name);
                      }}
                      className="mt-1.5 flex gap-1 px-1"
                    >
                      <input
                        type="text"
                        placeholder="新工作区名称..."
                        value={newWorkspaceName}
                        onChange={(e) => setNewWorkspaceName(e.target.value)}
                        className="min-w-0 flex-1 rounded-lg px-2 py-1 text-[11px] outline-none"
                        style={{
                          backgroundColor: "var(--bg-composer)",
                          border: "1px solid var(--border-subtle)"
                        }}
                      />
                      <button
                        type="submit"
                        className="rounded-lg px-2 py-1 text-[11px] font-medium text-white"
                        style={{ backgroundColor: "var(--accent)" }}
                      >
                        新建
                      </button>
                    </form>
                  </div>
                ) : (
                  <div className="px-2 py-1">
                    <div
                      className="text-[10px] font-medium uppercase"
                      style={{ color: "var(--text-muted)" }}
                    >
                      本地运行时
                    </div>
                    <div className="font-code mt-0.5 truncate text-[11px]" style={{ color: "var(--text-secondary)" }}>
                      {platformBridge?.localDaemonUrl || platformBridge?.defaultServerUrl || "http://127.0.0.1:14310"}
                    </div>
                  </div>
                )}

                <div className="space-y-0.5 pt-1" style={{ borderTop: "1px solid var(--border-subtle)" }}>
                  <button
                    type="button"
                    data-testid="sidebar-account-usage-btn"
                    onClick={() => {
                      setGatewayOpen(false);
                      openSettings("account");
                    }}
                    className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left transition hover:bg-[var(--bg-hover)]"
                    style={{ color: "var(--text-primary)" }}
                  >
                    <SlidersHorizontal className="h-3.5 w-3.5" style={{ color: "var(--accent)" }} />
                    <span>账户与个人用量</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setGatewayOpen(false);
                      void openControlCenterPortal();
                    }}
                    className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left transition hover:bg-[var(--bg-hover)]"
                    style={{ color: "var(--text-primary)" }}
                  >
                    <ExternalLink className="h-3.5 w-3.5" style={{ color: "var(--accent)" }} />
                    <span>账号与用量（中控门户）</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setGatewayOpen(false);
                      void logoutFromControlCenter();
                    }}
                    className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-red-500 transition hover:bg-red-500/10"
                  >
                    <LogOut className="h-3.5 w-3.5" />
                    <span>退出登录</span>
                  </button>
                </div>
              </div>
            ) : (
              <>
                <div
                  className="px-2 py-1 text-[11px] font-medium uppercase"
                  style={{ color: "var(--text-muted)" }}
                >
                  切换网关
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
              </>
            )}
          </div>
        )}
      </div>

      {/* 新建 / 重命名分组弹窗 */}
      {groupDialog && (
        <ModalBackdrop
          title={groupDialog.kind === "create" ? "新建分组" : "重命名分组"}
          maxWidthClass="max-w-sm"
          onClose={() => setGroupDialog(null)}
        >
          <form
            onSubmit={(e) => {
              e.preventDefault();
              const trimmed = groupNameInput.trim();
              if (!trimmed) return;
              const current = groupDialog;
              setGroupDialog(null);
              if (current.kind === "create") {
                void createSessionGroup(trimmed, current.assignSessionId);
              } else if (current.groupId) {
                void renameSessionGroup(current.groupId, trimmed);
              }
            }}
            className="space-y-4"
          >
            <input
              type="text"
              autoFocus
              value={groupNameInput}
              onChange={(e) => setGroupNameInput(e.target.value)}
              placeholder="输入分组名称（如：工作、研发、待跟进）"
              className="w-full rounded-xl px-3 py-2 text-xs outline-none"
              style={{
                backgroundColor: "var(--bg-composer)",
                border: "1px solid var(--border-subtle)"
              }}
            />
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setGroupDialog(null)}
                className="rounded-lg px-3 py-1.5 text-xs hover:bg-[var(--bg-hover)]"
              >
                取消
              </button>
              <button
                type="submit"
                disabled={!groupNameInput.trim()}
                className="rounded-lg px-3 py-1.5 text-xs font-medium text-white disabled:opacity-40"
                style={{ backgroundColor: "var(--accent)" }}
              >
                确定
              </button>
            </div>
          </form>
        </ModalBackdrop>
      )}

      {/* 删除对话二次确认弹窗 */}
      {deleteTarget && (
        <ModalBackdrop
          title="删除对话"
          maxWidthClass="max-w-sm"
          onClose={() => {
            if (deletingSession) return;
            setDeleteTarget(null);
            setDeleteError(null);
          }}
        >
          <div className="space-y-4">
            <p className="leading-relaxed" style={{ color: "var(--text-secondary)" }}>
              确定要永久删除对话「<strong style={{ color: "var(--text-primary)" }}>{deleteTarget.title}</strong>」吗？删除后聊天记录与检查点将无法恢复。
            </p>
            {deleteError && (
              <p role="alert" className="text-xs text-red-500">
                {deleteError}
              </p>
            )}
            <div className="flex justify-end gap-2">
              <button
                type="button"
                disabled={deletingSession}
                onClick={() => {
                  setDeleteTarget(null);
                  setDeleteError(null);
                }}
                className="rounded-lg px-3 py-1.5 text-xs hover:bg-[var(--bg-hover)] disabled:opacity-50"
              >
                取消
              </button>
              <button
                type="button"
                autoFocus
                disabled={deletingSession}
                onClick={() => {
                  if (deletingSession) return;
                  const targetId = deleteTarget.id;
                  setDeletingSession(true);
                  setDeleteError(null);
                  void (async () => {
                    try {
                      const res = await deleteSession(targetId);
                      if (res === false) {
                        setDeleteError(
                          useHarnessStore.getState().toastMessage?.text ??
                            "删除对话失败，请检查服务连接后重试"
                        );
                        return;
                      }
                      setDeleteTarget(null);
                    } catch (err) {
                      setDeleteError(err instanceof Error ? err.message : String(err));
                    } finally {
                      setDeletingSession(false);
                    }
                  })();
                }}
                className="rounded-lg bg-red-600 px-3.5 py-1.5 text-xs font-medium text-white transition hover:bg-red-700 disabled:opacity-50"
              >
                {deletingSession ? "删除中..." : "确认删除"}
              </button>
            </div>
          </div>
        </ModalBackdrop>
      )}
      {worktreeDialog && (
        <WorktreeCleanupDialog
          session={worktreeDialog.session}
          mode={worktreeDialog.mode}
          onClose={() => setWorktreeDialog(null)}
        />
      )}
    </aside>
  );
};
