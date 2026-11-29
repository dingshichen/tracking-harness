import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  Archive,
  BookOpen,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Clock,
  Cloud,
  ExternalLink,
  EyeOff,
  FileText,
  Folder,
  GitBranch,
  Laptop,
  LogOut,
  Moon,
  MoreHorizontal,
  PanelLeftClose,
  Pin,
  Plus,
  RefreshCw,
  Search,
  Settings,
  SlidersHorizontal,
  Sparkles,
  Sun,
  Trash2,
  WifiOff
} from "lucide-react";
import type {
  SessionGroup,
  SessionGroupReference,
  SessionSummary,
  WorkspaceTreeNode
} from "@tracking-harness/protocol";
import { canSwitchCloudExecutionMode } from "../bridge/platform-bridge.js";
import {
  isEnvironmentGitRepo,
  isSessionActiveOrAwaiting,
  useHarnessStore
} from "../store/useHarnessStore.js";
import {
  formatPermissionModeLabel,
  formatSandboxStatusLabel,
  formatSessionStatusLabel,
  formatSessionTitleForDisplay
} from "../utils/labels.js";
import {
  buildSessionRowTooltip,
  formatRelativeSyncTime,
  formatSessionOriginLabel,
  formatSessionSyncStatusLabel,
  resolveSessionSyncMeta
} from "../utils/cloud-session-sync.js";
import {
  buildEditableContextMenuItems,
  copyTextToClipboard,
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
  kind: "create" | "rename" | "settings";
  groupId?: string;
  assignSessionId?: string;
  initialName?: string;
  group?: SessionGroup;
}

function flattenWorkspaceFilePaths(nodes: readonly WorkspaceTreeNode[], out: string[] = []): string[] {
  for (const node of nodes) {
    if (node.kind === "file") {
      const normalized = node.path.replaceAll("\\", "/").replace(/^\/+/, "");
      if (normalized) out.push(normalized);
    } else if (node.children && node.children.length > 0) {
      flattenWorkspaceFilePaths(node.children, out);
    }
  }
  return out;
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
      className="w-full rounded-lg px-2 py-1 text-[13px] outline-none bg-elevated border border-accent text-fg"
    />
  );
};

export const LeftSidebar: React.FC = () => {
  const {
    leftSidebarOpen,
    toggleLeftSidebar,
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
    exportSession,
    createSessionGroup,
    renameSessionGroup,
    updateSessionGroup,
    deleteSessionGroup,
    navCursor,
    navHistory,
    navigateBack,
    navigateForward,
    setModalOpen,
    openSettings,
    openWorktreeCleanupModal,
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
    switchToCloudWorkspace,
    switchToLocalDaemon,
    activeCloudSessions,
    clientId,
    executionMode,
    switchingExecutionMode,
    switchExecutionMode,
    platformBridge,
    openControlCenterPortal,
    logoutFromControlCenter,
    presets,
    environment,
    workspaceTree,
    showToast,
    cloudSyncStatus,
    cloudSyncError,
    lastCloudSyncedAt,
    sessionSyncById,
    sessionSyncConflict,
    localContinueSessionIds,
    refreshCloudSessions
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
  const [groupDialog, setGroupDialog] = useState<GroupDialogState | null>(null);
  const [groupNameInput, setGroupNameInput] = useState("");
  const [groupDescInput, setGroupDescInput] = useState("");
  const [groupInstructionsInput, setGroupInstructionsInput] = useState("");
  const [groupRefsInput, setGroupRefsInput] = useState<SessionGroupReference[]>([]);
  const [groupRefPathDraft, setGroupRefPathDraft] = useState("");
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
  const workspaceFilePaths = useMemo(
    () => flattenWorkspaceFilePaths(workspaceTree ?? []),
    [workspaceTree]
  );

  const archivedSessions = useMemo(
    () => sessions.filter((s) => !s.isEphemeral && Boolean(s.isArchived)),
    [sessions]
  );
  const activeSessions = useMemo(
    () => sessions.filter((s) => !s.isEphemeral && !s.isArchived),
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

  const canUseWorktree = isEnvironmentGitRepo(environment);
  const canSwitchCloudMode =
    canSwitchCloudExecutionMode(platformBridge) && Boolean(currentUser);

  const openGroupPrompt = (state: GroupDialogState) => {
    setGroupNameInput(state.group?.name ?? state.initialName ?? "");
    setGroupDescInput(state.group?.description ?? "");
    setGroupInstructionsInput(state.group?.systemInstructions ?? "");
    setGroupRefsInput(state.group?.references ? [...state.group.references] : []);
    setGroupRefPathDraft("");
    setGroupDialog(state);
  };

  const addGroupReferencePath = (rawPath: string) => {
    const cleanPath = rawPath.replaceAll("\\", "/").trim().replace(/^\/+/, "");
    if (!cleanPath) return;
    setGroupRefsInput((prev) => {
      if (prev.some((r) => r.path === cleanPath)) return prev;
      const baseName = cleanPath.split("/").pop() || cleanPath;
      return [
        ...prev,
        {
          id: `ref_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
          path: cleanPath,
          label: baseName
        }
      ];
    });
    setGroupRefPathDraft("");
  };

  const requestDeleteSession = (item: SessionSummary) => {
    if (item.worktree) {
      openWorktreeCleanupModal(item, "delete");
      return;
    }
    setDeleteError(null);
    setDeletingSession(false);
    setDeleteTarget(item);
  };

  const requestArchiveToggle = (item: SessionSummary) => {
    if (!item.isArchived && item.worktree) {
      openWorktreeCleanupModal(item, "archive");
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
      {
        id: "session-export",
        label: "导出对话",
        children: [
          {
            id: "session-export-markdown",
            label: "导出为 Markdown",
            onSelect: () => {
              void exportSession(item.id, "markdown");
            }
          },
          {
            id: "session-export-json",
            label: "导出为 JSON",
            onSelect: () => {
              void exportSession(item.id, "json");
            }
          }
        ]
      },
      ...(executionMode === "cloud" && !item.isEphemeral && typeof window !== "undefined"
        ? [
            {
              id: "session-copy-link",
              label: "复制会话链接",
              onSelect: () => {
                const linkUrl = new URL(window.location.origin);
                linkUrl.searchParams.set("session", item.id);
                if (activeWorkspaceId) {
                  linkUrl.searchParams.set("workspace", activeWorkspaceId);
                }
                void copyTextToClipboard(linkUrl.toString(), showToast);
              }
            }
          ]
        : []),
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
    const shouldShowSyncMeta =
      !item.isEphemeral &&
      (executionMode === "cloud" ||
        Boolean(sessionSyncById[item.id]) ||
        sessionSyncConflict?.sessionId === item.id ||
        Boolean(localContinueSessionIds[item.id]));
    const syncMeta = shouldShowSyncMeta
      ? resolveSessionSyncMeta(item, {
          executionMode,
          cloudSyncStatus,
          cloudSyncError,
          lastCloudSyncedAt,
          sessionSyncById,
          sessionSyncConflict,
          localContinueSessionIds
        })
      : null;
    const fullRowTitle = buildSessionRowTooltip(
      item.title.trim() || displayTitle,
      syncMeta
    );
    const syncMetaToneClass =
      syncMeta?.syncStatus === "error"
        ? "text-status-danger-fg"
        : syncMeta?.syncStatus === "conflict" || syncMeta?.syncStatus === "offline"
          ? "text-status-warn-fg"
          : "text-fg-muted";

    return (
      <div
        key={item.id}
        data-session-id={item.id}
        onContextMenu={(e) => {
          if (isRenaming) return;
          openContextMenu(e, buildSessionContextMenu(item));
        }}
        className={`group relative flex items-center rounded-lg transition ${active ? "bg-active" : "bg-transparent"}`}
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
              aria-label={displayTitle}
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
              className={`flex min-w-0 flex-1 items-start gap-2 rounded-lg px-2.5 py-1.5 text-left text-[13px] transition hover:bg-hover ${
                item.isUnread ? "font-medium" : ""
              } ${active || item.isUnread ? "text-fg" : "text-fg-secondary"}`}
              title={fullRowTitle}
            >
              {item.isUnread && (
                <span
                  aria-label="未读"
                  className="mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full bg-accent"
                />
              )}
              {item.worktree && (
                <span
                  className="mt-1 inline-flex shrink-0"
                  title={item.worktree.branch}
                >
                  <GitBranch
                    className="h-3 w-3 text-accent"
                    aria-label="独立 Git Worktree"
                  />
                </span>
              )}
              <span className="min-w-0 flex-1 flex flex-col">
                <span className="truncate">{displayTitle}</span>
                {syncMeta && (
                  <span
                    data-testid="session-sync-meta"
                    className={`mt-0.5 flex items-center gap-1 truncate text-[10.5px] leading-tight font-normal ${syncMetaToneClass}`}
                  >
                    {syncMeta.syncStatus === "error" ? (
                      <AlertTriangle className="h-2.5 w-2.5 shrink-0" aria-hidden="true" />
                    ) : syncMeta.syncStatus === "offline" || syncMeta.syncStatus === "conflict" ? (
                      <WifiOff className="h-2.5 w-2.5 shrink-0" aria-hidden="true" />
                    ) : syncMeta.origin === "local" ? (
                      <Laptop className="h-2.5 w-2.5 shrink-0" aria-hidden="true" />
                    ) : (
                      <Cloud className="h-2.5 w-2.5 shrink-0" aria-hidden="true" />
                    )}
                    <span className="truncate">
                      {formatSessionOriginLabel(syncMeta.origin)} · {formatSessionSyncStatusLabel(syncMeta.syncStatus)}
                    </span>
                  </span>
                )}
              </span>
              {isSessionActiveOrAwaiting(item.status) && (() => {
                const isRemoteControlled = Boolean(
                  item.control?.controllerClientId && item.control.controllerClientId !== clientId
                );
                const statusLabel =
                  item.control?.allowRemoteControl === false
                    ? `${formatSessionStatusLabel(item.status)} · 未开放接管`
                    : isRemoteControlled
                      ? `${formatSessionStatusLabel(item.status)} · 可接管`
                      : formatSessionStatusLabel(item.status);
                return (
                  <span
                    data-testid={`session-status-badge-${item.id}`}
                    title={statusLabel}
                    className="ml-auto max-w-[96px] shrink-0 truncate rounded px-1.5 py-0.5 text-[10px] font-medium bg-status-accent-bg text-status-accent-fg"
                  >
                    {statusLabel}
                  </span>
                );
              })()}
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
              className="mr-1 rounded-md p-1 opacity-0 transition group-hover:opacity-100 focus:opacity-100 hover:bg-hover text-fg-muted"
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
      {
        id: "sb-new-ephemeral-chat",
        label: "新建临时会话",
        onSelect: () => {
          void createNewSession({ isEphemeral: true });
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
      className="flex h-full w-[264px] shrink-0 flex-col select-none bg-sidebar border-r border-subtle"
    >
      {/* 1. Top global controls */}
      <div
        data-tauri-drag-region
        className="flex h-11 items-center justify-between px-3 pt-1"
      >
        <div className="flex items-center gap-0.5">
          <button
            type="button"
            title="收起左侧导航栏"
            onClick={toggleLeftSidebar}
            className="rounded-lg p-1.5 transition hover:bg-hover text-fg-secondary"
          >
            <PanelLeftClose className="h-4 w-4" />
          </button>
          <button
            type="button"
            title="打开/关闭右侧检查器"
            onClick={toggleRightInspector}
            className="rounded-lg p-1.5 transition hover:bg-hover text-fg-secondary"
          >
            <SlidersHorizontal className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            title="后退"
            disabled={navCursor <= 0}
            onClick={() => void navigateBack()}
            className="rounded-lg p-1 transition hover:bg-hover disabled:opacity-30 text-fg-secondary"
          >
            <ChevronLeft className="h-4 w-4" />
          </button>
          <button
            type="button"
            title="前进"
            disabled={navCursor >= navHistory.length - 1}
            onClick={() => void navigateForward()}
            className="rounded-lg p-1 transition hover:bg-hover disabled:opacity-30 text-fg-secondary"
          >
            <ChevronRight className="h-4 w-4" />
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
            className="flex min-w-0 flex-1 items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-sm font-medium transition hover:bg-hover text-fg"
          >
            <Plus className="h-4 w-4 shrink-0 text-accent" />
            <span className="truncate">新建对话</span>
          </button>
          <button
            type="button"
            data-testid="sidebar-new-ephemeral-session-btn"
            aria-label="新建临时会话"
            title="新建临时会话"
            onClick={() => {
              setNewPresetMenuOpen(false);
              void createNewSession({ isEphemeral: true });
            }}
            className="shrink-0 rounded-lg p-1.5 transition hover:bg-hover text-fg-secondary"
          >
            <EyeOff className="h-3.5 w-3.5" />
          </button>
          {presets.length > 0 && (
            <button
              type="button"
              aria-label="从环境预设新建对话"
              aria-expanded={newPresetMenuOpen}
              aria-haspopup="menu"
              title="从预设新建"
              onClick={() => setNewPresetMenuOpen((v) => !v)}
              className="shrink-0 rounded-lg p-1.5 transition hover:bg-hover text-fg-secondary"
            >
              <ChevronDown className="h-3.5 w-3.5" />
            </button>
          )}
          {canUseWorktree && (
            <button
              type="button"
              data-testid="sidebar-new-worktree-session-btn"
              aria-label="新建 Worktree 对话"
              title="新建 Worktree 对话"
              onClick={() => {
                setNewPresetMenuOpen(false);
                void createNewSession({ useWorktree: true });
              }}
              className="shrink-0 rounded-lg p-1.5 transition hover:bg-hover text-accent"
            >
              <GitBranch className="h-3.5 w-3.5" />
            </button>
          )}
          {newPresetMenuOpen && presets.length > 0 && (
            <div
              role="menu"
              aria-label="新建对话预设列表"
              className="absolute top-full left-0 right-0 z-30 mt-1 rounded-xl p-1.5 bg-elevated border border-strong shadow-popover"
            >
              <div
                className="px-2 py-1 text-[10px] font-semibold uppercase tracking-wider text-fg-muted"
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
                    className="flex w-full flex-col rounded-lg px-2 py-1.5 text-left text-xs transition hover:bg-hover"
                  >
                    <span className="truncate font-medium text-fg">
                      {preset.name}
                    </span>
                    <span className="font-code truncate text-[10px] text-fg-muted">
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
          className="flex w-full items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-sm transition hover:bg-hover text-fg-secondary"
        >
          <Search className="h-4 w-4" />
          <span>搜索</span>
        </button>
        <button
          type="button"
          onClick={() => setModalOpen("customize", true)}
          className="flex w-full items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-sm transition hover:bg-hover text-fg-secondary"
        >
          <SlidersHorizontal className="h-4 w-4" />
          <span>自定义</span>
        </button>
        <button
          type="button"
          onClick={() => setModalOpen("routines", true)}
          className="flex w-full items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-sm transition hover:bg-hover text-fg-secondary"
        >
          <Clock className="h-4 w-4" />
          <span>例行任务</span>
        </button>
      </nav>

      {canSwitchCloudMode && (
        <div className="mt-2.5 px-2.5">
          <div
            role="tablist"
            aria-label="会话来源"
            data-testid="desktop-session-source-switch"
            className="grid grid-cols-2 gap-1 rounded-xl bg-composer p-1 border border-subtle"
          >
            <button
              type="button"
              role="tab"
              data-testid="session-source-local-btn"
              aria-selected={executionMode === "local-daemon"}
              disabled={switchingExecutionMode}
              onClick={() => {
                if (executionMode !== "local-daemon") {
                  void switchExecutionMode("local-daemon");
                }
              }}
              className={`flex items-center justify-center gap-1.5 rounded-lg px-2 py-1 text-xs font-medium transition disabled:opacity-60 ${
                executionMode === "local-daemon"
                  ? "bg-elevated text-fg shadow-sm"
                  : "text-fg-secondary hover:text-fg"
              }`}
            >
              <Laptop className="h-3.5 w-3.5 shrink-0" />
              <span>本机</span>
            </button>
            <button
              type="button"
              role="tab"
              data-testid="session-source-cloud-btn"
              aria-selected={executionMode === "cloud"}
              disabled={switchingExecutionMode}
              onClick={() => {
                if (executionMode !== "cloud") {
                  void switchExecutionMode("cloud");
                }
              }}
              className={`flex items-center justify-center gap-1.5 rounded-lg px-2 py-1 text-xs font-medium transition disabled:opacity-60 ${
                executionMode === "cloud"
                  ? "bg-elevated text-accent shadow-sm"
                  : "text-fg-secondary hover:text-fg"
              }`}
            >
              <Cloud className="h-3.5 w-3.5 shrink-0" />
              <span>云端</span>
            </button>
          </div>
          {executionMode === "cloud" && activeWorkspace && (
            <div
              data-testid="desktop-cloud-workspace-bar"
              title={`${activeWorkspace.name} · ${formatSandboxStatusLabel(activeWorkspace.sandboxStatus)}`}
              className="mt-1.5 flex items-center justify-between gap-2 rounded-lg bg-elevated/70 px-2.5 py-1 text-[11px] border border-subtle"
            >
              <span className="flex min-w-0 items-center gap-1.5 text-fg-secondary">
                <Cloud className="h-3 w-3 shrink-0 text-accent" />
                <span className="truncate font-medium text-fg">{activeWorkspace.name}</span>
              </span>
              <span className="font-code shrink-0 text-[10px] text-fg-muted">
                {formatSandboxStatusLabel(activeWorkspace.sandboxStatus)}
              </span>
            </div>
          )}
        </div>
      )}

      {(executionMode === "cloud" || cloudSyncStatus !== "synced") && (
        <div
          data-testid="sidebar-cloud-sync-bar"
          data-sync-status={cloudSyncStatus}
          className="mt-2.5 mx-2.5 flex items-center justify-between gap-2 rounded-lg border border-subtle bg-elevated/60 px-2.5 py-1 text-[11px] text-fg-secondary"
          title={
            cloudSyncError
              ? `云端同步：${formatSessionSyncStatusLabel(cloudSyncStatus)}（${cloudSyncError}）`
              : `云端同步：${formatSessionSyncStatusLabel(cloudSyncStatus)}${
                  lastCloudSyncedAt ? ` · ${formatRelativeSyncTime(lastCloudSyncedAt)}` : ""
                }`
          }
        >
          <span className="flex min-w-0 items-center gap-1.5">
            {cloudSyncStatus === "syncing" ? (
              <RefreshCw className="h-3 w-3 shrink-0 animate-spin text-accent" aria-hidden="true" />
            ) : cloudSyncStatus === "error" ? (
              <AlertTriangle className="h-3 w-3 shrink-0 text-status-danger-fg" aria-hidden="true" />
            ) : cloudSyncStatus === "offline" || cloudSyncStatus === "conflict" ? (
              <WifiOff className="h-3 w-3 shrink-0 text-status-warn-fg" aria-hidden="true" />
            ) : (
              <Cloud className="h-3 w-3 shrink-0 text-accent" aria-hidden="true" />
            )}
            <span
              className={`truncate ${
                cloudSyncStatus === "error"
                  ? "text-status-danger-fg"
                  : cloudSyncStatus === "offline" || cloudSyncStatus === "conflict"
                    ? "text-status-warn-fg"
                    : "text-fg-secondary"
              }`}
            >
              {formatSessionSyncStatusLabel(cloudSyncStatus)}
              {cloudSyncStatus === "synced" && lastCloudSyncedAt
                ? ` · ${formatRelativeSyncTime(lastCloudSyncedAt)}`
                : ""}
            </span>
          </span>
          <button
            type="button"
            data-testid="sidebar-cloud-sync-refresh-btn"
            aria-label="刷新云端会话"
            title="刷新云端会话"
            disabled={cloudSyncStatus === "syncing"}
            onClick={() => void refreshCloudSessions()}
            className="shrink-0 rounded p-0.5 text-fg-muted transition hover:bg-hover hover:text-fg disabled:opacity-50"
          >
            <RefreshCw
              className={`h-3 w-3 ${cloudSyncStatus === "syncing" ? "animate-spin" : ""}`}
              aria-hidden="true"
            />
          </button>
        </div>
      )}

      {/* 3. Pinned, Custom Groups, Chronological History & Archived */}
      <div className="slim-scroll mt-3 flex-1 overflow-y-auto px-2.5 pb-3">
        {(() => {
          const localRunning = activeSessions.filter((s) => isSessionActiveOrAwaiting(s.status));
          const sessionsById = new Set(sessions.map((s) => s.id));
          const cloudRunning =
            executionMode === "local-daemon"
              ? activeCloudSessions
              : activeCloudSessions.filter(
                  (entry) =>
                    entry.workspaceId !== activeWorkspaceId || !sessionsById.has(entry.session.id)
                );
          if (localRunning.length === 0 && cloudRunning.length === 0) {
            return null;
          }
          return (
            <div data-testid="sidebar-running-sessions" className="mb-3">
              <div className="mb-1 flex items-center justify-between px-2 py-1 text-[11px] font-medium tracking-wide text-fg-muted">
                <span>运行中</span>
                <span className="font-code text-[10px]">
                  {localRunning.length + cloudRunning.length}
                </span>
              </div>
              <div className="space-y-0.5">
                {localRunning.map((item) => {
                  const titleText = formatSessionTitleForDisplay(item.title);
                  const isRemote = Boolean(
                    item.control?.controllerClientId && item.control.controllerClientId !== clientId
                  );
                  const tagText =
                    item.control?.allowRemoteControl === false
                      ? `${formatSessionStatusLabel(item.status)} · 未开放接管`
                      : isRemote
                        ? `${formatSessionStatusLabel(item.status)} · 可接管`
                        : formatSessionStatusLabel(item.status);
                  return (
                    <button
                      key={`run-${item.id}`}
                      type="button"
                      data-testid={`sidebar-running-item-${item.id}`}
                      title={`${titleText} · ${tagText}`}
                      onClick={() => void selectSession(item.id, true)}
                      className={`flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left text-[13px] transition hover:bg-hover ${
                        item.id === activeSessionId ? "bg-active text-fg" : "text-fg-secondary"
                      }`}
                    >
                      <span className="min-w-0 flex-1 truncate">{titleText}</span>
                      <span className="max-w-[92px] shrink-0 truncate rounded px-1.5 py-0.5 text-[10px] font-medium bg-status-accent-bg text-status-accent-fg">
                        {tagText}
                      </span>
                    </button>
                  );
                })}
                {cloudRunning.map((entry) => {
                  const titleText = formatSessionTitleForDisplay(entry.session.title);
                  const isSameCloudWorkspace =
                    executionMode === "cloud" && entry.workspaceId === activeWorkspaceId;
                  const tagText = `${entry.workspaceName} · ${formatSessionStatusLabel(entry.session.status)}`;
                  return (
                    <button
                      key={`cloud-run-${entry.workspaceId}-${entry.session.id}`}
                      type="button"
                      data-testid={`sidebar-running-cloud-${entry.session.id}`}
                      title={`${titleText} · ${tagText}`}
                      onClick={() =>
                        isSameCloudWorkspace
                          ? void selectSession(entry.session.id, true)
                          : void switchToCloudWorkspace(entry.workspaceId, entry.session.id)
                      }
                      className="flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left text-[13px] text-fg-secondary transition hover:bg-hover"
                    >
                      <span className="min-w-0 flex-1 truncate">{titleText}</span>
                      <span className="max-w-[104px] shrink-0 truncate rounded px-1.5 py-0.5 text-[10px] font-medium bg-status-accent-bg text-status-accent-fg">
                        {tagText}
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>
          );
        })()}

        {sessions.length === 0 &&
          (executionMode !== "local-daemon" || activeCloudSessions.length === 0) && (
          <div className="px-2.5 py-6 text-center text-xs text-fg-muted">
            <div>暂无对话记录</div>
            {executionMode === "cloud" && (
              <div
                data-testid="sidebar-cloud-empty-hint"
                className="mt-1 text-[11px] text-fg-secondary"
              >
                尚无可恢复的云端会话
              </div>
            )}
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
              className="mb-1 flex w-full items-center gap-1 px-2 py-1 text-[11px] font-medium tracking-wide text-fg-muted"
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
          const hasInstructions = Boolean(grp.systemInstructions?.trim());
          const refCount = grp.references?.length ?? 0;
          const hasProjectConfig = hasInstructions || refCount > 0;
          const projectTitleParts = [
            grp.description?.trim(),
            hasInstructions ? "已配置专属指令" : "",
            refCount > 0 ? `${refCount} 份参考资料` : ""
          ].filter(Boolean);
          const openGroupSettings = () =>
            openGroupPrompt({
              kind: "settings",
              groupId: grp.id,
              group: grp
            });

          return (
            <div key={grp.id} className="mb-3">
              <div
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
                      id: "grp-settings",
                      label: "分组设置（指令与参考资料）",
                      onSelect: openGroupSettings
                    },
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
                className="group/grp mb-1 flex items-center justify-between gap-1 px-1 py-0.5"
              >
                <button
                  type="button"
                  onClick={() =>
                    setCollapsedGroups((p) => ({ ...p, [groupKey]: !isCollapsed }))
                  }
                  title={projectTitleParts.length > 0 ? projectTitleParts.join(" · ") : grp.name}
                  className="flex min-w-0 flex-1 items-center gap-1.5 rounded px-1 py-0.5 text-left text-[11px] font-medium tracking-wide text-fg-muted hover:bg-hover"
                >
                  <Folder className="h-3 w-3 shrink-0" />
                  <span className="truncate">{grp.name}</span>
                  {hasProjectConfig && (
                    <BookOpen
                      data-testid={`group-project-badge-${grp.id}`}
                      className="h-3 w-3 shrink-0 text-accent"
                      aria-label="已配置分组指令或参考资料"
                    />
                  )}
                  <ChevronDown
                    className={`h-3 w-3 shrink-0 transition-transform ${
                      isCollapsed ? "-rotate-90" : ""
                    }`}
                  />
                </button>
                <div className="flex shrink-0 items-center gap-1">
                  <button
                    type="button"
                    aria-label={`分组设置：${grp.name}`}
                    title="分组设置（专属指令与参考资料）"
                    onClick={openGroupSettings}
                    className="rounded p-0.5 text-fg-muted opacity-0 transition group-hover/grp:opacity-100 focus:opacity-100 hover:bg-hover"
                  >
                    <SlidersHorizontal className="h-3 w-3" />
                  </button>
                  <span className="font-code px-1 text-[10px] text-fg-muted">
                    {groupItems.length}
                  </span>
                </div>
              </div>

              {!isCollapsed && (
                <div className="space-y-0.5">
                  {groupItems.length === 0 ? (
                    <div
                      className="px-2.5 py-1 text-[11px] text-fg-muted"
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
                className="mb-1 flex w-full items-center gap-1 px-2 py-1 text-[11px] font-medium tracking-wide uppercase text-fg-muted"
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
          <div className="mt-4 pt-2 border-t border-subtle">
            <button
              type="button"
              onClick={() =>
                setCollapsedGroups((p) => ({
                  ...p,
                  __archived__: !(p.__archived__ ?? true)
                }))
              }
              className="mb-1 flex w-full items-center justify-between gap-1 px-2 py-1 text-[11px] font-medium tracking-wide text-fg-muted"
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
        className="relative flex items-center justify-between gap-1 px-2.5 py-2 border-t border-subtle"
      >
        <button
          type="button"
          data-testid="sidebar-account-trigger"
          title={accountTriggerTitle}
          aria-label={accountTriggerAriaLabel}
          aria-expanded={gatewayOpen}
          aria-haspopup="menu"
          onClick={() => setGatewayOpen((v) => !v)}
          className="flex min-w-0 flex-1 items-center gap-2 rounded-lg px-1.5 py-1.5 text-left transition hover:bg-hover"
        >
          <Sparkles className="h-3.5 w-3.5 shrink-0 text-accent" />
          <span
            data-testid="sidebar-account-name"
            className="min-w-0 flex-1 truncate text-xs font-medium text-fg"
          >
            {accountDisplayName}
          </span>
          <ChevronDown className="h-3 w-3 shrink-0 text-fg-muted" />
        </button>

        <div className="flex shrink-0 items-center gap-0.5">
          <button
            type="button"
            title={theme === "light" ? "切换到深色主题" : "切换到浅色主题"}
            onClick={toggleTheme}
            className="rounded-lg p-1.5 transition hover:bg-hover text-fg-secondary"
          >
            {theme === "light" ? <Moon className="h-3.5 w-3.5" /> : <Sun className="h-3.5 w-3.5" />}
          </button>
          <button
            type="button"
            title="设置"
            onClick={() => setModalOpen("settings", true)}
            className="rounded-lg p-1.5 transition hover:bg-hover text-fg-secondary"
          >
            <Settings className="h-3.5 w-3.5" />
          </button>
        </div>

        {gatewayOpen && (
          <div
            className="absolute bottom-full left-2.5 z-30 mb-1.5 w-68 rounded-xl p-2 bg-elevated border border-strong shadow-popover"
          >
            {currentUser ? (
              <div className="space-y-2 text-xs">
                <div className="px-2 py-1 border-b border-subtle">
                  <div className="truncate font-semibold text-fg">
                    {currentUser.displayName}
                  </div>
                  <div className="truncate text-[11px] text-fg-muted">
                    {currentUser.email} · {activeOrg?.name}
                  </div>
                </div>

                {executionMode === "cloud" && (
                  <div>
                    <div
                      className="px-2 py-0.5 text-[10px] font-medium uppercase text-fg-muted"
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
                          className={`flex w-full items-center justify-between rounded-lg px-2 py-1.5 text-left transition hover:bg-hover ${ws.id === activeWorkspaceId ? "bg-active" : "bg-transparent"}`}
                        >
                          <span className="truncate text-fg">
                            {ws.name}
                          </span>
                          <span className="font-code text-[10px] text-fg-muted">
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
                        className="min-w-0 flex-1 rounded-lg px-2 py-1 text-[11px] outline-none bg-composer border border-subtle"
                      />
                      <button
                        type="submit"
                        className="rounded-lg px-2 py-1 text-[11px] font-medium text-on-solid bg-accent"
                      >
                        新建
                      </button>
                    </form>
                  </div>
                )}

                {executionMode === "local-daemon" && workspaces.length > 0 && (
                  <div data-testid="sidebar-desktop-cloud-workspaces">
                    <div className="px-2 py-0.5 text-[10px] font-medium text-fg-muted">
                      云端工作区
                    </div>
                    <div className="slim-scroll max-h-36 space-y-0.5 overflow-y-auto">
                      {workspaces.map((ws) => (
                        <button
                          key={ws.id}
                          type="button"
                          data-testid={`sidebar-cloud-workspace-${ws.id}`}
                          onClick={() => {
                            setGatewayOpen(false);
                            void switchToCloudWorkspace(ws.id);
                          }}
                          className="flex w-full items-center justify-between rounded-lg bg-transparent px-2 py-1.5 text-left transition hover:bg-hover"
                        >
                          <span className="truncate text-fg">{ws.name}</span>
                          <span className="font-code text-[10px] text-fg-muted">
                            {formatSandboxStatusLabel(ws.sandboxStatus)}
                          </span>
                        </button>
                      ))}
                    </div>
                  </div>
                )}

                <div className={executionMode === "cloud" || (executionMode === "local-daemon" && workspaces.length > 0) ? "space-y-0.5 pt-1 border-t border-subtle" : "space-y-0.5"}>
                  {executionMode === "cloud" && platformBridge?.localDaemonUrl && (
                    <button
                      type="button"
                      data-testid="sidebar-switch-local-daemon-btn"
                      onClick={() => {
                        setGatewayOpen(false);
                        void switchToLocalDaemon();
                      }}
                      className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left transition hover:bg-hover text-fg"
                    >
                      <Folder className="h-3.5 w-3.5 text-accent" />
                      <span>切回本地守护进程</span>
                    </button>
                  )}
                  <button
                    type="button"
                    data-testid="sidebar-account-usage-btn"
                    onClick={() => {
                      setGatewayOpen(false);
                      openSettings("account");
                    }}
                    className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left transition hover:bg-hover text-fg"
                  >
                    <SlidersHorizontal className="h-3.5 w-3.5 text-accent" />
                    <span>账户与个人用量</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setGatewayOpen(false);
                      void openControlCenterPortal();
                    }}
                    className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left transition hover:bg-hover text-fg"
                  >
                    <ExternalLink className="h-3.5 w-3.5 text-accent" />
                    <span>账号与用量（中控门户）</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setGatewayOpen(false);
                      void logoutFromControlCenter();
                    }}
                    className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-danger transition hover:bg-danger/10"
                  >
                    <LogOut className="h-3.5 w-3.5" />
                    <span>退出登录</span>
                  </button>
                </div>
              </div>
            ) : (
              <>
                <div
                  className="px-2 py-1 text-[11px] font-medium uppercase text-fg-muted"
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
                    className="flex w-full items-center justify-between rounded-lg px-2 py-1.5 text-left text-xs transition hover:bg-hover"
                  >
                    <span className="text-fg">{gw.label}</span>
                    <span className="font-code text-[11px] text-fg-muted">
                      {gw.type}
                    </span>
                  </button>
                ))}
              </>
            )}
          </div>
        )}
      </div>

      {/* 新建 / 重命名 / 配置轻量 Project 分组弹窗 */}
      {groupDialog && (
        <ModalBackdrop
          title={
            groupDialog.kind === "create"
              ? "新建分组"
              : groupDialog.kind === "settings"
                ? `分组设置 · ${groupDialog.group?.name ?? ""}`
                : "重命名分组"
          }
          maxWidthClass={groupDialog.kind === "rename" ? "max-w-sm" : "max-w-lg"}
          onClose={() => setGroupDialog(null)}
        >
          <form
            data-testid="session-group-dialog-form"
            onSubmit={(e) => {
              e.preventDefault();
              const trimmed = groupNameInput.trim();
              if (!trimmed) return;
              const current = groupDialog;
              setGroupDialog(null);
              if (current.kind === "create") {
                void createSessionGroup(
                  {
                    name: trimmed,
                    description: groupDescInput.trim() || undefined,
                    systemInstructions: groupInstructionsInput.trim() || undefined,
                    references: groupRefsInput
                  },
                  current.assignSessionId
                );
              } else if (current.kind === "settings" && current.groupId) {
                void updateSessionGroup({
                  groupId: current.groupId,
                  name: trimmed,
                  description: groupDescInput.trim(),
                  systemInstructions: groupInstructionsInput.trim(),
                  references: groupRefsInput
                });
              } else if (current.groupId) {
                void renameSessionGroup(current.groupId, trimmed);
              }
            }}
            className="space-y-4"
          >
            <div className="space-y-1.5">
              <label className="block text-[11px] font-medium text-fg-secondary">
                分组名称
              </label>
              <input
                type="text"
                autoFocus
                aria-label="分组名称"
                value={groupNameInput}
                onChange={(e) => setGroupNameInput(e.target.value)}
                placeholder="输入分组名称（如：产品架构研究、专项代码重构）"
                className="w-full rounded-xl px-3 py-2 text-xs outline-none bg-composer border border-subtle"
              />
            </div>

            {groupDialog.kind !== "rename" && (
              <>
                <div className="space-y-1.5">
                  <label className="block text-[11px] font-medium text-fg-secondary">
                    分组简介（可选）
                  </label>
                  <input
                    type="text"
                    aria-label="分组简介"
                    value={groupDescInput}
                    onChange={(e) => setGroupDescInput(e.target.value)}
                    placeholder="简述该分组的目标或研究范围"
                    className="w-full rounded-xl px-3 py-2 text-xs outline-none bg-composer border border-subtle"
                  />
                </div>

                <div className="space-y-1.5">
                  <label className="block text-[11px] font-medium text-fg-secondary">
                    专属系统指令（可选）
                  </label>
                  <textarea
                    rows={4}
                    aria-label="分组专属指令"
                    value={groupInstructionsInput}
                    onChange={(e) => setGroupInstructionsInput(e.target.value)}
                    placeholder="为此分组下的对话绑定专属约束或输出规范（仅该分组会话生效，移出分组即失效）"
                    className="w-full resize-y rounded-xl px-3 py-2 text-xs leading-relaxed outline-none bg-composer border border-subtle"
                  />
                  <p className="text-[11px] text-fg-muted">
                    系统提示词注入顺序：组织策略 → 分组专属指令 → 用户全局指令。
                  </p>
                </div>

                <div className="space-y-2">
                  <label className="block text-[11px] font-medium text-fg-secondary">
                    关联参考资料（工作区文件路径）
                  </label>
                  <div className="flex gap-2">
                    <input
                      type="text"
                      aria-label="参考资料路径"
                      value={groupRefPathDraft}
                      onChange={(e) => setGroupRefPathDraft(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") {
                          e.preventDefault();
                          addGroupReferencePath(groupRefPathDraft);
                        }
                      }}
                      placeholder="例如：docs/architecture.md"
                      className="font-code min-w-0 flex-1 rounded-xl px-3 py-1.5 text-xs outline-none bg-composer border border-subtle"
                    />
                    <button
                      type="button"
                      disabled={!groupRefPathDraft.trim()}
                      onClick={() => addGroupReferencePath(groupRefPathDraft)}
                      className="shrink-0 rounded-xl px-3 py-1.5 text-xs font-medium transition bg-elevated border border-subtle hover:bg-hover disabled:opacity-40"
                    >
                      添加路径
                    </button>
                  </div>

                  {workspaceFilePaths.length > 0 && (
                    <select
                      aria-label="从工作区选择参考资料"
                      value=""
                      onChange={(e) => {
                        if (e.target.value) {
                          addGroupReferencePath(e.target.value);
                        }
                      }}
                      className="w-full rounded-xl px-3 py-1.5 text-xs outline-none bg-composer border border-subtle text-fg-secondary"
                    >
                      <option value="">从当前工作区文件中快速选择...</option>
                      {workspaceFilePaths
                        .filter((p) => !groupRefsInput.some((r) => r.path === p))
                        .slice(0, 100)
                        .map((filePath) => (
                          <option key={filePath} value={filePath}>
                            {filePath}
                          </option>
                        ))}
                    </select>
                  )}

                  {groupRefsInput.length > 0 && (
                    <div
                      data-testid="group-dialog-references-list"
                      className="slim-scroll max-h-32 space-y-1 overflow-y-auto rounded-xl p-2 bg-sidebar border border-subtle"
                    >
                      {groupRefsInput.map((ref) => (
                        <div
                          key={ref.id}
                          className="flex items-center justify-between gap-2 rounded-lg px-2 py-1 text-xs bg-elevated"
                        >
                          <span className="flex min-w-0 items-center gap-1.5">
                            <FileText className="h-3 w-3 shrink-0 text-accent" />
                            <span className="font-code truncate" title={ref.path}>
                              {ref.path}
                            </span>
                          </span>
                          <button
                            type="button"
                            aria-label={`移除参考资料 ${ref.path}`}
                            onClick={() =>
                              setGroupRefsInput((prev) => prev.filter((item) => item.id !== ref.id))
                            }
                            className="shrink-0 rounded p-1 text-danger hover:bg-danger/10"
                          >
                            <Trash2 className="h-3 w-3" />
                          </button>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </>
            )}

            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setGroupDialog(null)}
                className="rounded-lg px-3 py-1.5 text-xs hover:bg-hover"
              >
                取消
              </button>
              <button
                type="submit"
                disabled={!groupNameInput.trim()}
                className="rounded-lg px-3.5 py-1.5 text-xs font-medium text-on-solid disabled:opacity-40 bg-accent"
              >
                {groupDialog.kind === "settings" ? "保存配置" : "确定"}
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
            <p className="leading-relaxed text-fg-secondary">
              确定要永久删除对话「<strong className="text-fg">{deleteTarget.title}</strong>」吗？删除后聊天记录与检查点将无法恢复。
            </p>
            {deleteError && (
              <p role="alert" className="text-xs text-danger">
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
                className="rounded-lg px-3 py-1.5 text-xs hover:bg-hover disabled:opacity-50"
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
                className="rounded-lg bg-danger-solid px-3.5 py-1.5 text-xs font-medium text-on-solid transition hover:bg-danger-solid-hover disabled:opacity-50"
              >
                {deletingSession ? "删除中..." : "确认删除"}
              </button>
            </div>
          </div>
        </ModalBackdrop>
      )}
    </aside>
  );
};
