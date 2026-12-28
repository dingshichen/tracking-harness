import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  Archive,
  BarChart3,
  BellOff,
  BookOpen,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Clock,
  Cloud,
  ExternalLink,
  FileText,
  Folder,
  Ghost,
  GitBranch,
  Laptop,
  Layers,
  LogOut,
  MoreHorizontal,
  PanelLeftClose,
  PanelRight,
  PanelRightOpen,
  Pin,
  Plus,
  RefreshCw,
  Search,
  Settings,
  SlidersHorizontal,
  Sparkles,
  Trash2,
  Users,
  WifiOff
} from "lucide-react";
import {
  DEFAULT_BOT_AVATAR,
  getProjectPrimaryDirectory,
  normalizeProjectPathKey,
  resolveSessionSortTimestamp,
  type BotAvatar,
  type BotSummary,
  type Project,
  type SessionGroup,
  type SessionGroupReference,
  type SessionSummary,
  type WorkspaceTreeNode
} from "@tracking-harness/protocol";
import {
  Button,
  DropdownButton,
  Input,
  Select,
  SessionListSkeleton,
  SKELETON_SHOW_DELAY_MS,
  Textarea,
  ThemePreferenceMenuGroup,
  useDelayedVisible
} from "../primitives/index.js";
import {
  isBotOrGroupSession,
  isEnvironmentGitRepo,
  isSessionActiveOrAwaiting,
  isUnifiedDesktopMode,
  resolveActiveSession,
  resolveGroupOrigin,
  resolveSessionDisplayStatus,
  resolveSessionOrigin,
  useHarnessStore
} from "../store/useHarnessStore.js";
import {
  formatSandboxStatusLabel,
  formatSessionStatusLabel,
  formatSessionTitleForDisplay
} from "../utils/labels.js";
import {
  buildSessionRowTooltip,
  formatSessionOriginLabel,
  formatSessionSyncStatusLabel,
  resolveSessionSyncMeta
} from "../utils/cloud-session-sync.js";
import {
  BotAvatarPicker,
  BotAvatarView,
  BotIdentityTag,
  GroupAvatarView,
  normalizeBotAvatarError,
  ParticipantAvatarView,
  toBotAvatarInput
} from "./BotAvatar.js";
import { ContactsPopover } from "./ContactsPopover.js";
import {
  buildEditableContextMenuItems,
  copyTextToClipboard,
  useContextMenu,
  type ContextMenuItem
} from "./ContextMenu.js";
import { ModalBackdrop } from "./Modals.js";
import { SidebarListRow, SidebarRowActionButton } from "./SidebarListRow.js";

/**
 * 云端模式下 Bot 分组和人员私聊区各自的默认预览条数。
 * @author ding.shichen
 */
const CLOUD_DIRECT_IM_PREVIEW_LIMIT = 5;
/**
 * 云端模式下群聊分组默认预览条数。
 * @author ding.shichen
 */
const CLOUD_GROUP_CHAT_PREVIEW_LIMIT = 3;
/**
 * 云端模式下普通聊天记录分组默认预览条数。
 * @author ding.shichen
 */
const CLOUD_CHAT_PREVIEW_LIMIT = 5;

function groupSessionsByDate(sessions: SessionSummary[]): Array<{
  label: string;
  items: SessionSummary[];
}> {
  const now = new Date();
  const todayKey = now.toDateString();
  const buckets = new Map<string, SessionSummary[]>();

  for (const s of sessions) {
    const dt = new Date(s.lastUserMessageAt || s.createdAt);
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

interface SessionProjectGroupBucket {
  key: string;
  kind: "project" | "no_project" | "cloud";
  label: string;
  projectId?: string;
  items: SessionSummary[];
  latestTs: number;
}

/**
 * 将普通会话按项目归属分组：组内按用户最后发消息时间/创建时间倒序，项目组之间按组内最新会话时间倒序排列；
 * 无项目本地会话归入「无项目」组，桌面统一模式下的云端普通会话归入「云端」组。
 * @author ding.shichen
 */
function groupSessionsByProject(
  sessions: readonly SessionSummary[],
  projects: readonly Project[],
  resolveOrigin: (sessionId: string) => "local" | "cloud"
): SessionProjectGroupBucket[] {
  const projectById = new Map<string, Project>();
  const projectIdByPrimaryPathKey = new Map<string, string>();
  for (const project of projects) {
    projectById.set(project.id, project);
    const primary = getProjectPrimaryDirectory(project);
    if (primary) {
      const key = normalizeProjectPathKey(primary.path);
      if (key && !projectIdByPrimaryPathKey.has(key)) {
        projectIdByPrimaryPathKey.set(key, project.id);
      }
    }
  }

  const buckets = new Map<string, SessionProjectGroupBucket>();

  for (const item of sessions) {
    const origin = resolveOrigin(item.id);
    const ts = resolveSessionSortTimestamp(item);
    let bucketKey: string;
    let bucketKind: SessionProjectGroupBucket["kind"];
    let label: string;
    let projectId: string | undefined;

    if (origin === "cloud") {
      bucketKey = "__project_cloud__";
      bucketKind = "cloud";
      label = "云端";
    } else {
      let matchedProject: Project | undefined = item.projectId
        ? projectById.get(item.projectId)
        : undefined;
      if (!matchedProject && !item.isScratchWorkspace) {
        const rootCandidate = item.worktree?.repoRoot || item.workspaceRoot;
        if (rootCandidate) {
          const matchedId = projectIdByPrimaryPathKey.get(normalizeProjectPathKey(rootCandidate));
          if (matchedId) {
            matchedProject = projectById.get(matchedId);
          }
        }
      }
      if (matchedProject) {
        bucketKey = `project:${matchedProject.id}`;
        bucketKind = "project";
        label = matchedProject.name;
        projectId = matchedProject.id;
      } else {
        bucketKey = "__project_none__";
        bucketKind = "no_project";
        label = "无项目";
      }
    }

    const existing = buckets.get(bucketKey);
    if (existing) {
      existing.items.push(item);
      if (ts > existing.latestTs) {
        existing.latestTs = ts;
      }
    } else {
      buckets.set(bucketKey, {
        key: bucketKey,
        kind: bucketKind,
        label,
        ...(projectId ? { projectId } : {}),
        items: [item],
        latestTs: ts
      });
    }
  }

  const out = Array.from(buckets.values());
  for (const bucket of out) {
    bucket.items.sort(
      (a, b) => resolveSessionSortTimestamp(b) - resolveSessionSortTimestamp(a)
    );
  }
  out.sort((a, b) => b.latestTs - a.latestTs || a.label.localeCompare(b.label, "zh-CN"));
  return out;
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
    rightInspectorOpen,
    sessions,
    localSessions,
    cloudSessions,
    sessionOriginById,
    sessionsLoading,
    sessionGroups,
    localSessionGroups,
    cloudSessionGroups,
    sessionGroupOriginById,
    activeSessionId,
    activeEphemeralSession,
    backgroundTasks,
    loadingSessionId,
    selectSession,
    createNewSession,
    toggleSessionUnread,
    toggleSessionPin,
    toggleSessionMute,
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
    themePreference,
    setThemePreference,
    toggleRightInspector,
    setServerUrl,
    currentUser,
    authStatus,
    activeOrg,
    clientId,
    executionMode,
    localConnected,
    localConnectionError,
    localSessionsLoading,
    retryLocalDaemonConnection,
    platformBridge,
    appUpdateStatus,
    availableAppUpdate,
    openControlCenterPortal,
    logoutFromControlCenter,
    presets,
    localPresets,
    projects,
    sessionSortMode,
    setSessionSortMode,
    environment,
    localEnvironment,
    workspaceTree,
    showToast,
    cloudSyncStatus,
    cloudSyncError,
    lastCloudSyncedAt,
    sessionSyncById,
    sessionSyncConflict,
    refreshCloudSessions,
    bots,
    orgMembers,
    refreshCloudBotsAndMembers,
    createCloudBot,
    updateCloudBot,
    deleteCloudBot,
    openOrCreateUserDm,
    createCloudGroupSession,
    updateCloudGroupParticipants
  } = useHarnessStore();

  const effectiveSelectedSessionId = loadingSessionId ?? activeSessionId;
  const activeSession = resolveActiveSession({
    sessions,
    activeSessionId,
    activeEphemeralSession
  });
  const isCloudImActive = executionMode === "cloud" && isBotOrGroupSession(activeSession);
  const isListLoading = sessionsLoading && sessions.length === 0;
  const showListSkeleton = useDelayedVisible(isListLoading, SKELETON_SHOW_DELAY_MS);

  const { openContextMenu } = useContextMenu();
  const [collapsedGroups, setCollapsedGroups] = useState<Record<string, boolean>>({
    __archived__: true
  });
  const [cloudBotsExpanded, setCloudBotsExpanded] = useState(false);
  const [cloudDirectImExpanded, setCloudDirectImExpanded] = useState(false);
  const [cloudGroupChatsExpanded, setCloudGroupChatsExpanded] = useState(false);
  const [cloudChatsExpanded, setCloudChatsExpanded] = useState(false);
  const [contactsOpen, setContactsOpen] = useState(false);
  const contactsBtnRef = useRef<HTMLButtonElement>(null);
  const [gatewayOpen, setGatewayOpen] = useState(false);
  const [newPresetMenuOpen, setNewPresetMenuOpen] = useState(false);
  const [botDialog, setBotDialog] = useState<{ botId?: string } | null>(null);
  const editingBotId = botDialog?.botId;
  const botAction = editingBotId ? "保存" : "创建";
  const [botNameDraft, setBotNameDraft] = useState("");
  const [botInstructionsDraft, setBotInstructionsDraft] = useState("");
  const [botAvatarDraft, setBotAvatarDraft] = useState<BotAvatar>(DEFAULT_BOT_AVATAR);
  const [botAvatarTouched, setBotAvatarTouched] = useState(false);
  const [botAvatarUploading, setBotAvatarUploading] = useState(false);
  const [botSubmitting, setBotSubmitting] = useState(false);
  const [botFormError, setBotFormError] = useState<string | null>(null);
  const [groupChatDialogOpen, setGroupChatDialogOpen] = useState(false);
  const [groupChatTitleDraft, setGroupChatTitleDraft] = useState("");
  const [selectedGroupUserIds, setSelectedGroupUserIds] = useState<string[]>([]);
  const [selectedGroupBotIds, setSelectedGroupBotIds] = useState<string[]>([]);
  const [groupChatSubmitting, setGroupChatSubmitting] = useState(false);
  const [groupChatError, setGroupChatError] = useState<string | null>(null);
  const [renamingSessionId, setRenamingSessionId] = useState<string | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<
    | { kind: "session"; session: SessionSummary }
    | { kind: "bot"; botId: string; title: string }
    | { kind: "group_dissolve"; session: SessionSummary }
    | { kind: "group_leave"; session: SessionSummary }
    | null
  >(null);
  const [deletingSession, setDeletingSession] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [groupDialog, setGroupDialog] = useState<GroupDialogState | null>(null);
  const [groupSubmitting, setGroupSubmitting] = useState(false);
  const [groupDialogError, setGroupDialogError] = useState<string | null>(null);
  const [groupNameInput, setGroupNameInput] = useState("");
  const [groupDescInput, setGroupDescInput] = useState("");
  const [groupInstructionsInput, setGroupInstructionsInput] = useState("");
  const [groupRefsInput, setGroupRefsInput] = useState<SessionGroupReference[]>([]);
  const [groupRefPathDraft, setGroupRefPathDraft] = useState("");

  const validGroupIds = useMemo(
    () => new Set(sessionGroups.map((g) => g.id)),
    [sessionGroups]
  );
  const workspaceFilePaths = useMemo(
    () => flattenWorkspaceFilePaths(workspaceTree ?? []),
    [workspaceTree]
  );

  const isUnifiedDesktop = isUnifiedDesktopMode({
    platformBridge,
    currentUser,
    authStatus
  });
  const showCloudImSections = isUnifiedDesktop || executionMode === "cloud";
  const isPureCloudGroupedMode = !isUnifiedDesktop && executionMode === "cloud";
  const archivedSessions = useMemo(
    () =>
      sessions.filter(
        (s) =>
          !s.isEphemeral &&
          Boolean(s.isArchived) &&
          (!showCloudImSections || !isBotOrGroupSession(s))
      ),
    [showCloudImSections, sessions]
  );
  const activeSessions = useMemo(
    () => sessions.filter((s) => !s.isEphemeral && !s.isArchived),
    [sessions]
  );
  const pinnedSessions = useMemo(
    () =>
      activeSessions.filter(
        (s) => Boolean(s.isPinned) && (!showCloudImSections || !isBotOrGroupSession(s))
      ),
    [activeSessions, showCloudImSections]
  );
  const ungroupedSessions = useMemo(
    () =>
      activeSessions.filter(
        (s) =>
          !s.isPinned &&
          (!showCloudImSections || !isBotOrGroupSession(s)) &&
          (!s.groupId || !validGroupIds.has(s.groupId))
      ),
    [activeSessions, showCloudImSections, validGroupIds]
  );
  const { cloudBotSessions, cloudUserDmSessions } = useMemo(() => {
    if (!showCloudImSections) {
      return { cloudBotSessions: [], cloudUserDmSessions: [] };
    }
    const sortImSessions = (list: SessionSummary[]) =>
      [...list].sort((a, b) => {
        const pinDiff = Number(Boolean(b.isPinned)) - Number(Boolean(a.isPinned));
        if (pinDiff !== 0) return pinDiff;
        return (
          (Date.parse(b.updatedAt || b.createdAt) || 0) -
          (Date.parse(a.updatedAt || a.createdAt) || 0)
        );
      });
    return {
      cloudBotSessions: sortImSessions(activeSessions.filter((s) => s.kind === "bot_dm")),
      cloudUserDmSessions: sortImSessions(activeSessions.filter((s) => s.kind === "user_dm"))
    };
  }, [showCloudImSections, activeSessions]);
  const cloudBotArchivedSessions = useMemo(
    () =>
      showCloudImSections
        ? sessions.filter((s) => !s.isEphemeral && Boolean(s.isArchived) && s.kind === "bot_dm")
        : [],
    [showCloudImSections, sessions]
  );
  const cloudUserDmArchivedSessions = useMemo(
    () =>
      showCloudImSections
        ? sessions.filter((s) => !s.isEphemeral && Boolean(s.isArchived) && s.kind === "user_dm")
        : [],
    [showCloudImSections, sessions]
  );
  const cloudGroupSessions = useMemo(() => {
    if (!showCloudImSections) return [];
    const list = activeSessions.filter((s) => s.kind === "group");
    return [...list].sort((a, b) => {
      const pinDiff = Number(Boolean(b.isPinned)) - Number(Boolean(a.isPinned));
      if (pinDiff !== 0) return pinDiff;
      return (
        (Date.parse(b.updatedAt || b.createdAt) || 0) -
        (Date.parse(a.updatedAt || a.createdAt) || 0)
      );
    });
  }, [showCloudImSections, activeSessions]);
  const cloudGroupArchivedSessions = useMemo(
    () =>
      showCloudImSections
        ? sessions.filter((s) => !s.isEphemeral && Boolean(s.isArchived) && s.kind === "group")
        : [],
    [showCloudImSections, sessions]
  );
  const cloudDirectSessions = useMemo(
    () => (isPureCloudGroupedMode ? ungroupedSessions : []),
    [isPureCloudGroupedMode, ungroupedSessions]
  );
  const grouped = useMemo(
    () => (isPureCloudGroupedMode ? [] : groupSessionsByDate(ungroupedSessions)),
    [isPureCloudGroupedMode, ungroupedSessions]
  );
  const projectGrouped = useMemo(
    () =>
      isPureCloudGroupedMode || sessionSortMode !== "project"
        ? []
        : groupSessionsByProject(ungroupedSessions, projects, (sid) =>
            resolveSessionOrigin(
              {
                platformBridge,
                currentUser,
                authStatus,
                executionMode,
                sessionOriginById,
                localSessions,
                cloudSessions
              },
              sid
            )
          ),
    [
      isPureCloudGroupedMode,
      sessionSortMode,
      ungroupedSessions,
      projects,
      platformBridge,
      currentUser,
      authStatus,
      executionMode,
      sessionOriginById,
      localSessions,
      cloudSessions
    ]
  );
  const botsById = useMemo(() => {
    const map = new Map<string, (typeof bots)[number]>();
    for (const bot of bots) {
      map.set(bot.id, bot);
    }
    return map;
  }, [bots]);
  const orgMembersById = useMemo(() => {
    const map = new Map<string, (typeof orgMembers)[number]>();
    for (const member of orgMembers) {
      map.set(member.userId, member);
    }
    return map;
  }, [orgMembers]);

  useEffect(() => {
    if (!showCloudImSections) {
      setContactsOpen(false);
    }
    if (isPureCloudGroupedMode) {
      setNewPresetMenuOpen(false);
    }
  }, [showCloudImSections, isPureCloudGroupedMode]);

  const liveBotIdSet = useMemo(() => new Set(bots.map((b) => b.id)), [bots]);
  const liveUserIdSet = useMemo(() => new Set(orgMembers.map((m) => m.userId)), [orgMembers]);

  useEffect(() => {
    setSelectedGroupBotIds((prev) => {
      const next = prev.filter((id) => liveBotIdSet.has(id));
      return next.length === prev.length ? prev : next;
    });
  }, [liveBotIdSet]);

  useEffect(() => {
    setSelectedGroupUserIds((prev) => {
      const next = prev.filter((id) => liveUserIdSet.has(id));
      return next.length === prev.length ? prev : next;
    });
  }, [liveUserIdSet]);

  const groupChatCandidates = useMemo<
    Array<{ key: string; kind: "bot" | "user"; id: string; name: string; avatar?: BotAvatar }>
  >(() => {
    const botItems = bots
      .filter((b) => b.isOwner !== false)
      .map((b) => ({
        key: `bot:${b.id}`,
        kind: "bot" as const,
        id: b.id,
        name: b.name,
        avatar: b.avatar
      }));
    const userItems = orgMembers
      .filter((m) => m.userId !== currentUser?.id)
      .map((m) => ({
        key: `user:${m.userId}`,
        kind: "user" as const,
        id: m.userId,
        name: m.displayName,
        avatar: m.avatar
      }));
    return [...botItems, ...userItems];
  }, [bots, orgMembers, currentUser?.id]);

  if (!leftSidebarOpen) return null;

  const activeGateway =
    settings?.gateways?.find((g) => g.id === settings.activeGatewayId) ??
    settings?.gateways?.[0];
  const accountDisplayName = currentUser
    ? currentUser.displayName
    : (activeGateway?.accountName ?? "forev");
  const environmentSubLabel = currentUser
    ? isUnifiedDesktop
      ? (activeOrg?.name ?? "本地守护进程")
      : executionMode === "local-daemon"
        ? "本地守护进程"
        : (activeOrg?.name ?? "云端")
    : (activeGateway?.label === "Local Daemon" ? "本地守护进程" : (activeGateway?.label ?? "网关"));
  const accountTriggerTitle = currentUser
    ? `${accountDisplayName} · ${environmentSubLabel}`
    : `${accountDisplayName} · ${environmentSubLabel}`;
  const accountTriggerAriaLabel = currentUser
    ? `账户菜单：${accountDisplayName} · ${environmentSubLabel}`
    : `账户与网关菜单：${accountDisplayName} · ${environmentSubLabel}`;

  const sidebarLocalEnv = isUnifiedDesktop ? (localEnvironment ?? environment) : environment;
  const sidebarPresets = isUnifiedDesktop ? (localPresets.length > 0 ? localPresets : presets) : presets;
  const canUseWorktree =
    (isUnifiedDesktop || executionMode !== "cloud") &&
    sidebarLocalEnv?.mode !== "sandbox" &&
    isEnvironmentGitRepo(sidebarLocalEnv);

  const openBotDialog = (bot?: BotSummary) => {
    setBotNameDraft(bot?.name ?? "");
    setBotInstructionsDraft(bot?.instructions ?? "");
    setBotAvatarDraft(bot?.avatar ?? DEFAULT_BOT_AVATAR);
    setBotAvatarTouched(false);
    setBotAvatarUploading(false);
    setBotFormError(null);
    setBotDialog({ botId: bot?.id });
  };
  const openCreateBotDialog = () => openBotDialog();

  const openCreateGroupDialog = () => {
    setGroupChatTitleDraft("");
    setSelectedGroupUserIds([]);
    setSelectedGroupBotIds([]);
    setGroupChatError(null);
    void refreshCloudBotsAndMembers();
    setGroupChatDialogOpen(true);
  };

  const openGroupPrompt = (state: GroupDialogState) => {
    setGroupNameInput(state.group?.name ?? state.initialName ?? "");
    setGroupDescInput(state.group?.description ?? "");
    setGroupInstructionsInput(state.group?.systemInstructions ?? "");
    setGroupRefsInput(state.group?.references ? [...state.group.references] : []);
    setGroupRefPathDraft("");
    setGroupDialogError(null);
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

  const resolveOwnedBot = (item: SessionSummary): BotSummary | undefined => {
    if (item.kind !== "bot_dm" || !item.botId) return undefined;
    const bot = botsById.get(item.botId);
    return bot?.isOwner === false ? undefined : bot;
  };

  const resolveGroupExitAction = (item: SessionSummary): "dissolve" | "leave" | null => {
    if (item.kind !== "group") return null;
    if (currentUser?.id && item.ownerUserId && item.ownerUserId === currentUser.id) {
      return "dissolve";
    }
    if (currentUser?.id) {
      return "leave";
    }
    return null;
  };

  const requestDeleteSession = (item: SessionSummary) => {
    if (item.kind === "bot_dm") {
      const bot = resolveOwnedBot(item);
      if (!bot) return;
      setDeleteError(null);
      setDeletingSession(false);
      setDeleteTarget({ kind: "bot", botId: bot.id, title: bot.name || item.title });
      return;
    }
    if (item.kind === "group") {
      const groupAction = resolveGroupExitAction(item);
      if (!groupAction) return;
      setDeleteError(null);
      setDeletingSession(false);
      setDeleteTarget({
        kind: groupAction === "dissolve" ? "group_dissolve" : "group_leave",
        session: item
      });
      return;
    }
    if (item.worktree) {
      openWorktreeCleanupModal(item, "delete");
      return;
    }
    setDeleteError(null);
    setDeletingSession(false);
    setDeleteTarget({ kind: "session", session: item });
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
    const isImSession = isBotOrGroupSession(item);
    const ownedBot = resolveOwnedBot(item);
    const itemOrigin = resolveSessionOrigin(
      {
        platformBridge,
        currentUser,
        authStatus,
        executionMode,
        sessionOriginById,
        localSessions,
        cloudSessions
      },
      item.id
    );
    const groupChildren: ContextMenuItem[] = [];
    if (!isImSession) {
      const candidateGroups = isUnifiedDesktop
        ? sessionGroups.filter(
            (grp) =>
              resolveGroupOrigin(
                {
                  platformBridge,
                  currentUser,
                  authStatus,
                  executionMode,
                  sessionGroupOriginById,
                  localSessionGroups,
                  cloudSessionGroups
                },
                grp.id
              ) === itemOrigin
          )
        : sessionGroups;
      for (const grp of candidateGroups) {
        groupChildren.push({
          id: `move-grp-${grp.id}`,
          label: grp.name,
          checked: item.groupId === grp.id,
          onSelect: () => {
            void moveSessionToGroup(item.id, grp.id);
          }
        });
      }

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
    }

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
      ...(isImSession
        ? [
            {
              id: "session-mute",
              label: item.isMuted ? "取消免打扰" : "免打扰",
              shortcut: "M",
              shortcutKey: "m",
              onSelect: () => {
                void toggleSessionMute(item.id);
              }
            }
          ]
        : []),
      ...(ownedBot && showCloudImSections
        ? [{ id: "bot-edit", label: "修改", onSelect: () => openBotDialog(ownedBot) }]
        : []),
      ...(item.kind === "bot_dm" || item.kind === "user_dm"
        ? []
        : [
            {
              id: "session-rename",
              label: "重命名",
              shortcut: "R",
              shortcutKey: "r",
              onSelect: () => {
                setRenamingSessionId(item.id);
              }
            }
          ]),
      ...(isImSession
        ? item.groupId
          ? [
              {
                id: "session-group-clear",
                label: "移出分组",
                onSelect: () => {
                  void moveSessionToGroup(item.id, null);
                }
              }
            ]
          : []
        : [
            {
              id: "session-group",
              label: "移动到分组",
              children: groupChildren
            }
          ]),
      ...(isImSession
        ? []
        : [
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
            ...(itemOrigin === "cloud" && !item.isEphemeral && typeof window !== "undefined"
              ? [
                  {
                    id: "session-copy-link",
                    label: "复制会话链接",
                    onSelect: () => {
                      const linkUrl = new URL(window.location.origin);
                      linkUrl.searchParams.set("session", item.id);
                      void copyTextToClipboard(linkUrl.toString(), showToast);
                    }
                  }
                ]
              : [])
          ]),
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
      ...(item.kind === "bot_dm"
        ? ownedBot
          ? [
              {
                id: "session-delete",
                label: "删除 Bot",
                shortcut: "D",
                shortcutKey: "d",
                danger: true,
                onSelect: () => {
                  requestDeleteSession(item);
                }
              }
            ]
          : []
        : item.kind === "group"
          ? (() => {
              const groupAction = resolveGroupExitAction(item);
              if (!groupAction) return [];
              return [
                {
                  id: "session-delete",
                  label: groupAction === "dissolve" ? "解散群聊" : "退出群聊",
                  shortcut: "D",
                  shortcutKey: "d",
                  danger: true,
                  onSelect: () => {
                    requestDeleteSession(item);
                  }
                }
              ];
            })()
          : [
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
            ])
    ];
  };

  const renderSessionRow = (
    item: SessionSummary,
    options?: { hideBotBadge?: boolean }
  ) => {
    const active = item.id === effectiveSelectedSessionId;
    const isRenaming =
      renamingSessionId === item.id && item.kind !== "bot_dm" && item.kind !== "user_dm";
    const isImSession = isBotOrGroupSession(item);
    const liveBotForRow =
      item.kind === "bot_dm" && item.botId
        ? bots.find((b) => b.id === item.botId)
        : undefined;
    const botRowAvatar =
      item.kind === "bot_dm"
        ? (liveBotForRow?.avatar ?? item.participants?.find((p) => p.type === "bot")?.avatar)
        : undefined;
    const peerUserForRow =
      item.kind === "user_dm"
        ? item.participants?.find((p) => p.type === "user" && p.id !== currentUser?.id)
        : undefined;
    const peerOrgMemberForRow = peerUserForRow ? orgMembersById.get(peerUserForRow.id) : undefined;
    const displayTitle = formatSessionTitleForDisplay(
      item.kind === "bot_dm"
        ? (liveBotForRow?.name || item.title)
        : item.kind === "user_dm"
          ? (peerOrgMemberForRow?.displayName || peerUserForRow?.name || item.title)
          : item.title
    );
    const itemOrigin = resolveSessionOrigin(
      {
        platformBridge,
        currentUser,
        authStatus,
        executionMode,
        sessionOriginById,
        localSessions,
        cloudSessions
      },
      item.id
    );
    const isCloudOrdinarySession = isUnifiedDesktop && !isImSession && itemOrigin === "cloud";
    const shouldShowSyncMeta =
      !isImSession &&
      !item.isEphemeral &&
      (itemOrigin === "cloud" ||
        Boolean(sessionSyncById[item.id]) ||
        sessionSyncConflict?.sessionId === item.id);
    const syncMeta = shouldShowSyncMeta
      ? resolveSessionSyncMeta(item, {
          executionMode: itemOrigin === "cloud" ? "cloud" : "local-daemon",
          cloudSyncStatus,
          cloudSyncError,
          lastCloudSyncedAt,
          sessionSyncById,
          sessionSyncConflict
        })
      : null;
    const showSessionSyncMeta =
      !isImSession &&
      Boolean(syncMeta) &&
      (syncMeta!.syncStatus === "error" ||
        syncMeta!.syncStatus === "offline" ||
        syncMeta!.syncStatus === "conflict");
    const fullRowTitle = isImSession
      ? displayTitle
      : buildSessionRowTooltip(item.title.trim() || displayTitle, syncMeta);
    const syncMetaToneClass =
      syncMeta?.syncStatus === "error"
        ? "text-status-danger-fg"
        : syncMeta?.syncStatus === "conflict" || syncMeta?.syncStatus === "offline"
          ? "text-status-warn-fg"
          : "text-fg-muted";

    return (
      <SidebarListRow
        key={item.id}
        size="session"
        data-session-id={item.id}
        active={active}
        tone={active || item.isUnread ? "primary" : "secondary"}
        mainAlign="start"
        ariaLabel={displayTitle}
        title={fullRowTitle}
        mainClassName={item.isUnread ? "font-medium" : ""}
        onContextMenu={(e) => {
          if (isRenaming) return;
          openContextMenu(e, buildSessionContextMenu(item));
        }}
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
          } else if (k === "m" && isImSession) {
            e.preventDefault();
            void toggleSessionMute(item.id);
          } else if (k === "r" && item.kind !== "bot_dm" && item.kind !== "user_dm") {
            e.preventDefault();
            setRenamingSessionId(item.id);
          } else if (k === "a") {
            e.preventDefault();
            requestArchiveToggle(item);
          } else if (k === "d" || e.key === "Delete") {
            if (item.kind === "bot_dm" && !resolveOwnedBot(item)) return;
            if (item.kind === "group" && !resolveGroupExitAction(item)) return;
            e.preventDefault();
            requestDeleteSession(item);
          }
        }}
        editingContent={
          isRenaming ? (
            <InlineRenameInput
              initialValue={item.title}
              onCommit={(nextTitle) => {
                setRenamingSessionId(null);
                void renameSession(item.id, nextTitle);
              }}
              onCancel={() => setRenamingSessionId(null)}
            />
          ) : undefined
        }
        leading={
          <>
            {!isImSession && item.isUnread && (
              <span
                aria-label="未读"
                className="mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full bg-accent"
              />
            )}
            {item.kind === "group" ? (
              <GroupAvatarView
                participants={item.participants ?? []}
                botsById={botsById}
                usersById={orgMembersById}
                size="sm"
                className="mt-0.5"
                testId={`sidebar-group-avatar-${item.id}`}
              />
            ) : item.kind === "bot_dm" ? (
              <BotAvatarView
                avatar={botRowAvatar}
                name={displayTitle}
                size="sm"
                className="mt-0.5"
                testId={`sidebar-bot-avatar-${item.id}`}
              />
            ) : (
              item.kind === "user_dm" && (
                <ParticipantAvatarView
                  type="user"
                  seed={peerUserForRow?.id || item.id}
                  avatar={peerOrgMemberForRow?.avatar ?? peerUserForRow?.avatar}
                  name={displayTitle}
                  size="sm"
                  className={`mt-0.5 ${item.readOnly ? "opacity-60 grayscale" : ""}`}
                  testId={`sidebar-user-avatar-${item.id}`}
                />
              )
            )}
            {isCloudOrdinarySession && (
              <span
                className="mt-1 inline-flex shrink-0"
                title="云端会话"
                data-testid={`session-cloud-icon-${item.id}`}
              >
                <Cloud
                  className="h-3 w-3 text-fg-muted"
                  aria-label="云端会话"
                />
              </span>
            )}
            {!isImSession && item.worktree && (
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
          </>
        }
        mainTrailing={
          <>
            {isImSession && (item.isPinned || item.isMuted || item.isUnread) && (
              <span className="ml-auto mt-1.5 flex shrink-0 items-center gap-1">
                {item.isMuted && (
                  <BellOff
                    data-testid={`im-session-muted-${item.id}`}
                    aria-label="已免打扰"
                    className="h-3 w-3 shrink-0 text-fg-muted"
                  />
                )}
                {item.isPinned && (
                  <Pin
                    data-testid={`im-session-pinned-${item.id}`}
                    aria-label="已置顶"
                    className="h-3 w-3 shrink-0 text-fg-muted"
                  />
                )}
                {item.isUnread && (
                  <span
                    data-testid={`im-session-unread-dot-${item.id}`}
                    data-muted-unread={item.isMuted ? "true" : "false"}
                    aria-label="未读"
                    className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                      item.isMuted ? "bg-fg-muted/55" : "bg-accent"
                    }`}
                  />
                )}
              </span>
            )}
            {!isImSession && (() => {
              const displayStatus = resolveSessionDisplayStatus(
                item,
                activeSessionId,
                backgroundTasks
              );
              if (!isSessionActiveOrAwaiting(displayStatus)) return null;
              const isRemoteControlled = Boolean(
                item.control?.controllerClientId && item.control.controllerClientId !== clientId
              );
              const baseLabel = formatSessionStatusLabel(displayStatus);
              const statusTitle =
                item.control?.allowRemoteControl === false
                  ? displayStatus === "awaiting_takeover"
                    ? baseLabel
                    : `${baseLabel} · 未开放接管`
                  : isRemoteControlled
                    ? `${baseLabel} · 可接管`
                    : baseLabel;
              return (
                <span
                  data-testid={`session-status-badge-${item.id}`}
                  title={statusTitle}
                  className="ml-auto shrink-0 whitespace-nowrap rounded px-1.5 py-0.5 text-[10px] font-medium bg-status-accent-bg text-status-accent-fg"
                >
                  {baseLabel}
                </span>
              );
            })()}
          </>
        }
        actions={
          <SidebarRowActionButton
            revealOnHover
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
          >
            <MoreHorizontal className="h-3.5 w-3.5" />
          </SidebarRowActionButton>
        }
      >
        <span className="min-w-0 flex-1 flex flex-col">
          {item.kind === "bot_dm" && !options?.hideBotBadge ? (
            <span className="flex min-w-0 items-center gap-1.5">
              <span className="truncate">{displayTitle}</span>
              <BotIdentityTag testId={`sidebar-bot-badge-${item.id}`} />
            </span>
          ) : item.kind === "user_dm" && item.readOnly ? (
            <span className="flex min-w-0 items-center gap-1.5">
              <span className="truncate text-fg-muted">{displayTitle}</span>
              <span
                data-testid={`sidebar-user-disabled-badge-${item.id}`}
                className="inline-flex shrink-0 items-center rounded bg-status-neutral-bg px-1 py-0.5 text-[10px] font-medium leading-none text-fg-muted"
              >
                已停用
              </span>
            </span>
          ) : (
            <span className="truncate">{displayTitle}</span>
          )}
          {isImSession && item.lastMessagePreview && (
            <span
              data-testid={`im-session-preview-${item.id}`}
              className="mt-0.5 truncate text-[11px] leading-tight font-normal text-fg-muted"
            >
              {item.lastMessagePreview}
            </span>
          )}
          {showSessionSyncMeta && syncMeta && (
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
      </SidebarListRow>
    );
  };

  const renderSessionGroup = (
    grp: SessionGroup,
    { inCloudChatSection }: { inCloudChatSection: boolean }
  ) => {
    const groupOrigin = resolveGroupOrigin(
      {
        platformBridge,
        currentUser,
        authStatus,
        executionMode,
        sessionGroupOriginById,
        localSessionGroups,
        cloudSessionGroups
      },
      grp.id
    );
    const isCloudGroup = isUnifiedDesktop && groupOrigin === "cloud";
    const groupKey = `__group_${grp.id}`;
    const isCollapsed = collapsedGroups[groupKey] ?? false;
    const groupItems = activeSessions.filter(
      (s) =>
        !s.isPinned &&
        s.groupId === grp.id &&
        (!showCloudImSections || !isBotOrGroupSession(s))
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
      <div
        key={grp.id}
        data-testid={`sidebar-session-group-${grp.id}`}
        className={inCloudChatSection ? "mb-1.5" : "mb-3"}
      >
        <SidebarListRow
          size="compact"
          tone="muted"
          className="mb-1"
          ariaExpanded={!isCollapsed}
          title={projectTitleParts.length > 0 ? projectTitleParts.join(" · ") : grp.name}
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
              ...(!isCloudGroup && sidebarPresets.length > 0
                ? [
                    {
                      id: "grp-new-chat-preset",
                      label: "使用环境预设在此分组新建",
                      children: sidebarPresets.map((preset) => ({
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
                  if (
                    typeof window !== "undefined" &&
                    !window.confirm(`确认解散分组「${grp.name}」？组内对话不会被删除。`)
                  ) {
                    return;
                  }
                  void deleteSessionGroup(grp.id);
                }
              }
            ]);
          }}
          leading={<Folder className="h-3 w-3 shrink-0" />}
          actions={
            <>
              <SidebarRowActionButton
                size="xs"
                revealOnHover
                aria-label={`分组设置：${grp.name}`}
                title="分组设置（专属指令与参考资料）"
                onClick={openGroupSettings}
              >
                <SlidersHorizontal className="h-3 w-3" />
              </SidebarRowActionButton>
              <span className="font-code px-1 text-[10px] text-fg-muted">
                {groupItems.length}
              </span>
            </>
          }
        >
          <span className="truncate">{grp.name}</span>
          {isCloudGroup && (
            <Cloud
              data-testid={`group-cloud-icon-${grp.id}`}
              className="h-3 w-3 shrink-0 text-fg-muted"
              aria-label="云端分组"
            />
          )}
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
        </SidebarListRow>

        {!isCollapsed && groupItems.length > 0 && (
          <div className={inCloudChatSection ? "space-y-0.5 pl-2" : "space-y-0.5"}>
            {groupItems.map((item) => renderSessionRow(item))}
          </div>
        )}
      </div>
    );
  };

  const renderCloudSection = ({
    testId,
    groupKey,
    title,
    items,
    archivedItems,
    archivedGroupKey,
    archivedTestId,
    previewLimit,
    expanded,
    onToggleExpanded,
    expandBtnTestId,
    expandAriaLabel,
    collapseAriaLabel,
    expandButtonIndentClass,
    hasTopDivider,
    addAction,
    childrenBeforeItems,
    hideBotBadge = false
  }: {
    testId: string;
    groupKey: string;
    title: string;
    items: SessionSummary[];
    archivedItems?: SessionSummary[];
    archivedGroupKey?: string;
    archivedTestId?: string;
    previewLimit: number;
    expanded: boolean;
    onToggleExpanded: () => void;
    expandBtnTestId: string;
    expandAriaLabel: string;
    collapseAriaLabel: string;
    expandButtonIndentClass: string;
    hasTopDivider: boolean;
    addAction?: {
      testId: string;
      ariaLabel: string;
      onClick: () => void;
    };
    childrenBeforeItems?: React.ReactNode;
    hideBotBadge?: boolean;
  }) => {
    const isCollapsed = collapsedGroups[groupKey] ?? false;
    const hasOverflow = items.length > previewLimit;
    const visibleItems = expanded || !hasOverflow ? items : items.slice(0, previewLimit);
    const archivedCount = archivedItems?.length ?? 0;
    const archivedCollapsed = archivedGroupKey ? (collapsedGroups[archivedGroupKey] ?? true) : true;
    const hasBody =
      Boolean(childrenBeforeItems) || visibleItems.length > 0 || hasOverflow || archivedCount > 0;

    return (
      <div
        data-testid={testId}
        className={`${hasBody ? "mb-3" : "mb-2.5"} ${hasTopDivider ? "pt-2.5 border-t border-subtle" : ""}`}
      >
        <SidebarListRow
          size="compact"
          tone="muted"
          className={!isCollapsed && hasBody ? "mb-1" : ""}
          ariaExpanded={!isCollapsed}
          onClick={() =>
            setCollapsedGroups((p) => ({ ...p, [groupKey]: !isCollapsed }))
          }
          mainGapClassName="gap-1"
          actions={
            addAction ? (
              <SidebarRowActionButton
                size="xs"
                data-testid={addAction.testId}
                aria-label={addAction.ariaLabel}
                title={addAction.ariaLabel}
                onClick={addAction.onClick}
              >
                <Plus className="h-3.5 w-3.5" />
              </SidebarRowActionButton>
            ) : undefined
          }
        >
          <span>{title}</span>
          <ChevronDown
            className={`h-3 w-3 shrink-0 transition-transform ${
              isCollapsed ? "-rotate-90" : ""
            }`}
          />
        </SidebarListRow>

        {!isCollapsed && hasBody && (
          <div className="space-y-0.5">
            {childrenBeforeItems}
            {visibleItems.map((item) => renderSessionRow(item, { hideBotBadge }))}
            {hasOverflow && (
              <button
                type="button"
                data-testid={expandBtnTestId}
                aria-label={expanded ? collapseAriaLabel : expandAriaLabel}
                onClick={onToggleExpanded}
                className={`w-full rounded-lg ${expandButtonIndentClass} py-1.5 text-left text-xs text-fg-muted transition hover:bg-hover hover:text-fg`}
              >
                {expanded ? "收起" : "展开"}
              </button>
            )}
            {archivedItems && archivedCount > 0 && archivedGroupKey && (
              <div data-testid={archivedTestId} className="mt-1">
                <SidebarListRow
                  size="compact"
                  tone="muted"
                  className="mb-0.5"
                  ariaExpanded={!archivedCollapsed}
                  onClick={() =>
                    setCollapsedGroups((p) => ({
                      ...p,
                      [archivedGroupKey]: !(p[archivedGroupKey] ?? true)
                    }))
                  }
                  leading={<Archive className="h-3 w-3 shrink-0" />}
                  mainTrailing={
                    <span className="font-code ml-auto px-1 text-[10px] text-fg-muted">
                      {archivedCount}
                    </span>
                  }
                >
                  <span>归档</span>
                  <ChevronDown
                    className={`h-3 w-3 shrink-0 transition-transform ${
                      archivedCollapsed ? "-rotate-90" : ""
                    }`}
                  />
                </SidebarListRow>
                {!archivedCollapsed && (
                  <div className="space-y-0.5">
                    {archivedItems.map((item) => renderSessionRow(item, { hideBotBadge }))}
                  </div>
                )}
              </div>
            )}
          </div>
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
    const targetEl = e.target instanceof Element ? e.target : null;
    const inDirectImSection = Boolean(
      targetEl?.closest('[data-testid="sidebar-cloud-direct-im-section"]')
    );
    const inBotsSection = Boolean(
      targetEl?.closest('[data-testid="sidebar-cloud-bots-section"]')
    );
    const inGroupsSection = Boolean(
      targetEl?.closest('[data-testid="sidebar-cloud-groups-section"]')
    );
    const inChatsSection = Boolean(
      targetEl?.closest('[data-testid="sidebar-cloud-chats-section"]')
    );
    const inBottomArchived = Boolean(
      targetEl?.closest('[data-testid="sidebar-archived-chats-section"]')
    );
    const isImContextClick =
      showCloudImSections &&
      (inDirectImSection ||
        inBotsSection ||
        inGroupsSection ||
        (isPureCloudGroupedMode && !inChatsSection && !inBottomArchived && isCloudImActive));

    if (isImContextClick) {
      const imPrimaryItems: ContextMenuItem[] = inGroupsSection
        ? [
            {
              id: "sb-create-group",
              label: "发起群聊",
              onSelect: openCreateGroupDialog
            },
            {
              id: "sb-create-bot",
              label: "创建 Bot",
              onSelect: openCreateBotDialog
            }
          ]
        : [
            {
              id: "sb-create-bot",
              label: "创建 Bot",
              onSelect: openCreateBotDialog
            },
            {
              id: "sb-create-group",
              label: "发起群聊",
              onSelect: openCreateGroupDialog
            }
          ];
      openContextMenu(e, [
        ...imPrimaryItems,
        {
          id: "sb-new-chat",
          label: "新建对话",
          onSelect: () => {
            void createNewSession();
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
      return;
    }

    openContextMenu(e, [
      {
        id: "sb-new-chat",
        label: "新建对话",
        onSelect: () => {
          void createNewSession();
        }
      },
      ...(!isPureCloudGroupedMode || inChatsSection
        ? [
            {
              id: "sb-new-ephemeral-chat",
              label: "新建临时会话",
              onSelect: () => {
                void createNewSession({ isEphemeral: true });
              }
            },
            ...(sidebarPresets.length > 0
              ? [
                  {
                    id: "sb-new-chat-preset",
                    label: "使用环境预设新建对话",
                    children: sidebarPresets.map((preset) => ({
                      id: `sb-new-preset-${preset.id}`,
                      label: preset.name,
                      onSelect: () => startSessionWithPreset(preset.id)
                    }))
                  }
                ]
              : [])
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
          <Button
            variant="ghost"
            size="icon"
            title="收起左侧导航栏"
            aria-label="收起左侧导航栏"
            onClick={toggleLeftSidebar}
          >
            <PanelLeftClose className="h-4 w-4" />
          </Button>
          <Button
            variant="ghost"
            size="icon"
            data-icon={rightInspectorOpen ? "panel-right" : "panel-right-open"}
            title={isCloudImActive ? "打开/关闭右侧栏" : "打开/关闭右侧检查器"}
            aria-label={isCloudImActive ? "打开/关闭右侧栏" : "打开/关闭右侧检查器"}
            onClick={toggleRightInspector}
          >
            {rightInspectorOpen ? (
              <PanelRight className="h-4 w-4" aria-hidden="true" />
            ) : (
              <PanelRightOpen className="h-4 w-4" aria-hidden="true" />
            )}
          </Button>
          <Button
            variant="ghost"
            size="iconXs"
            title="后退"
            disabled={navCursor <= 0}
            onClick={() => void navigateBack()}
            className="disabled:opacity-30"
          >
            <ChevronLeft className="h-4 w-4" />
          </Button>
          <Button
            variant="ghost"
            size="iconXs"
            title="前进"
            disabled={navCursor >= navHistory.length - 1}
            onClick={() => void navigateForward()}
            className="disabled:opacity-30"
          >
            <ChevronRight className="h-4 w-4" />
          </Button>
        </div>
        {showCloudImSections && (
          <Button
            ref={contactsBtnRef}
            variant="ghost"
            size="icon"
            active={contactsOpen}
            data-testid="sidebar-contacts-btn"
            aria-label="通讯录"
            aria-expanded={contactsOpen}
            title="通讯录"
            onClick={() => setContactsOpen((v) => !v)}
          >
            <Users className="h-4 w-4" aria-hidden="true" />
          </Button>
        )}
      </div>

      {/* 2. Primary Actions */}
      <nav className="mt-2 space-y-0.5 px-2.5">
        <SidebarListRow
          size="nav"
          tone="primary"
          highlighted={!isPureCloudGroupedMode && newPresetMenuOpen}
          onClick={() => {
            setNewPresetMenuOpen(false);
            void createNewSession();
          }}
          leading={<Plus className="h-4 w-4 shrink-0 text-accent" />}
          actions={
            <>
              <SidebarRowActionButton
                tone="secondary"
                data-testid="sidebar-new-ephemeral-session-btn"
                aria-label="新建临时会话"
                title="新建临时会话"
                onClick={() => {
                  setNewPresetMenuOpen(false);
                  void createNewSession({ isEphemeral: true });
                }}
              >
                <Ghost className="h-3.5 w-3.5" aria-hidden="true" />
              </SidebarRowActionButton>
              {!isPureCloudGroupedMode && sidebarPresets.length > 0 && (
                <DropdownButton
                  aria-label="从环境预设新建对话"
                  menuAriaLabel="新建对话预设列表"
                  title="从预设新建"
                  variant="rowAction"
                  size="iconXs"
                  hideChevron
                  open={newPresetMenuOpen}
                  onOpenChange={setNewPresetMenuOpen}
                  placement="bottom-end"
                  triggerClassName="shrink-0"
                  menuClassName="w-60"
                  icon={<ChevronDown className="h-3.5 w-3.5" />}
                  groups={[
                    {
                      id: "presets",
                      label: "选择预设发起对话",
                      items: sidebarPresets.map((preset) => ({
                        id: preset.id,
                        label: preset.name,
                        ariaLabel: `使用预设 ${preset.name} 新建对话`,
                        onSelect: () => startSessionWithPreset(preset.id)
                      }))
                    }
                  ]}
                />
              )}
              {!isPureCloudGroupedMode && canUseWorktree && (
                <SidebarRowActionButton
                  tone="accent"
                  data-testid="sidebar-new-worktree-session-btn"
                  aria-label="新建 Worktree 对话"
                  title="新建 Worktree 对话"
                  onClick={() => {
                    setNewPresetMenuOpen(false);
                    void createNewSession({ useWorktree: true });
                  }}
                >
                  <GitBranch className="h-3.5 w-3.5" />
                </SidebarRowActionButton>
              )}
            </>
          }
        >
          <span className="truncate">新建对话</span>
        </SidebarListRow>
        <SidebarListRow
          size="nav"
          tone="secondary"
          title="搜索对话 (Ctrl+K)"
          mainClassName="font-normal"
          onClick={() => setModalOpen("search", true)}
          leading={<Search className="h-4 w-4 shrink-0" />}
        >
          <span>搜索</span>
        </SidebarListRow>
        <SidebarListRow
          size="nav"
          tone="secondary"
          mainClassName="font-normal"
          onClick={() => setModalOpen("customize", true)}
          leading={<SlidersHorizontal className="h-4 w-4 shrink-0" />}
        >
          <span>自定义</span>
        </SidebarListRow>
        <SidebarListRow
          size="nav"
          tone="secondary"
          mainClassName="font-normal"
          onClick={() => setModalOpen("routines", true)}
          leading={<Clock className="h-4 w-4 shrink-0" />}
        >
          <span>例行任务</span>
        </SidebarListRow>
      </nav>

      {showCloudImSections &&
        (cloudSyncStatus === "error" ||
          cloudSyncStatus === "offline" ||
          cloudSyncStatus === "conflict") && (
        <div
          data-testid="sidebar-cloud-sync-bar"
          data-sync-status={cloudSyncStatus}
          className="mt-2.5 mx-2.5 flex items-center justify-between gap-2 rounded-lg border border-subtle bg-elevated/60 px-2.5 py-1 text-[11px] text-fg-secondary"
          title={
            cloudSyncError
              ? `${formatSessionSyncStatusLabel(cloudSyncStatus)}（${cloudSyncError}）`
              : formatSessionSyncStatusLabel(cloudSyncStatus)
          }
        >
          <span className="flex min-w-0 items-center gap-1.5">
            {cloudSyncStatus === "error" ? (
              <AlertTriangle className="h-3 w-3 shrink-0 text-status-danger-fg" aria-hidden="true" />
            ) : (
              <WifiOff className="h-3 w-3 shrink-0 text-status-warn-fg" aria-hidden="true" />
            )}
            <span
              className={`truncate ${
                cloudSyncStatus === "error"
                  ? "text-status-danger-fg"
                  : "text-status-warn-fg"
              }`}
            >
              {isUnifiedDesktop
                ? `云端${formatSessionSyncStatusLabel(cloudSyncStatus)}`
                : formatSessionSyncStatusLabel(cloudSyncStatus)}
            </span>
          </span>
          <button
            type="button"
            data-testid="sidebar-cloud-sync-refresh-btn"
            aria-label="重试连接"
            title="重试连接"
            onClick={() => void refreshCloudSessions()}
            className="inline-flex shrink-0 items-center gap-1 rounded px-1 py-0.5 text-[10.5px] font-medium text-fg-muted transition hover:bg-hover hover:text-fg disabled:opacity-50"
          >
            <RefreshCw className="h-3 w-3" aria-hidden="true" />
            <span>重试</span>
          </button>
        </div>
      )}

      {isUnifiedDesktop &&
        executionMode !== "local-daemon" &&
        !localConnected &&
        !localSessionsLoading &&
        Boolean(localConnectionError) && (
        <div
          data-testid="sidebar-local-daemon-error-bar"
          className="mt-2 mx-2.5 flex items-center justify-between gap-2 rounded-lg border border-subtle bg-elevated/60 px-2.5 py-1 text-[11px] text-fg-secondary"
          title={localConnectionError ?? "本地守护进程连接异常"}
        >
          <span className="flex min-w-0 items-center gap-1.5">
            <AlertTriangle className="h-3 w-3 shrink-0 text-status-danger-fg" aria-hidden="true" />
            <span className="truncate text-status-danger-fg">本地守护进程未连接</span>
          </span>
          <button
            type="button"
            data-testid="sidebar-local-daemon-retry-btn"
            aria-label="重试连接本地守护进程"
            title="重试连接本地守护进程"
            onClick={() => void retryLocalDaemonConnection()}
            className="inline-flex shrink-0 items-center gap-1 rounded px-1 py-0.5 text-[10.5px] font-medium text-fg-muted transition hover:bg-hover hover:text-fg"
          >
            <RefreshCw className="h-3 w-3" aria-hidden="true" />
            <span>重试</span>
          </button>
        </div>
      )}

      {/* 3. Cloud Collaboration, Pinned, Custom Groups, Chronological History & Archived */}
      <div className="slim-scroll mt-3 flex-1 overflow-y-auto px-2.5 pb-3">
        {isListLoading &&
          (showListSkeleton ? (
            <SessionListSkeleton
              sections={
                showCloudImSections
                  ? isPureCloudGroupedMode
                    ? ["Bots", "群聊", "聊天"]
                    : ["Bots", "群聊", "对话"]
                  : undefined
              }
            />
          ) : (
            <div
              role="status"
              aria-busy="true"
              aria-label="加载中"
              data-testid="sidebar-sessions-loading-pending"
              className="px-2.5 py-2"
            >
              <span className="sr-only">加载中</span>
            </div>
          ))}

        {!isUnifiedDesktop && pinnedSessions.length > 0 && (
          <div className="mb-3">
            <SidebarListRow
              size="compact"
              tone="muted"
              className="mb-1"
              ariaExpanded={!collapsedGroups.__pinned__}
              onClick={() =>
                setCollapsedGroups((p) => ({
                  ...p,
                  __pinned__: !(p.__pinned__ ?? false)
                }))
              }
              mainGapClassName="gap-1"
              leading={<Pin className="h-3 w-3 shrink-0" />}
            >
              <span>置顶</span>
              <ChevronDown
                className={`h-3 w-3 shrink-0 transition-transform ${
                  collapsedGroups.__pinned__ ? "-rotate-90" : ""
                }`}
              />
            </SidebarListRow>
            {!collapsedGroups.__pinned__ && (
              <div className="space-y-0.5">
                {pinnedSessions.map((item) => renderSessionRow(item))}
              </div>
            )}
          </div>
        )}

        {!isListLoading && (
          <>
            {showCloudImSections && (
              <>
                {(cloudUserDmSessions.length > 0 || cloudUserDmArchivedSessions.length > 0) &&
                  renderCloudSection({
                    testId: "sidebar-cloud-direct-im-section",
                    groupKey: "__cloud_user_dm__",
                    title: "私聊",
                    items: cloudUserDmSessions,
                    archivedItems: cloudUserDmArchivedSessions,
                    archivedGroupKey: "__cloud_user_dm_archived__",
                    archivedTestId: "sidebar-cloud-direct-im-archived",
                    previewLimit: CLOUD_DIRECT_IM_PREVIEW_LIMIT,
                    expanded: cloudDirectImExpanded,
                    onToggleExpanded: () => setCloudDirectImExpanded((v) => !v),
                    expandBtnTestId: "sidebar-direct-im-expand-btn",
                    expandAriaLabel: "展开全部私聊",
                    collapseAriaLabel: "收起私聊列表",
                    expandButtonIndentClass: "pl-9 pr-2.5",
                    hasTopDivider: !isUnifiedDesktop && pinnedSessions.length > 0
                  })}

                {renderCloudSection({
                  testId: "sidebar-cloud-bots-section",
                  groupKey: "__cloud_bots__",
                  title: "Bots",
                  items: cloudBotSessions,
                  archivedItems: cloudBotArchivedSessions,
                  archivedGroupKey: "__cloud_bots_archived__",
                  archivedTestId: "sidebar-cloud-bots-archived",
                  previewLimit: CLOUD_DIRECT_IM_PREVIEW_LIMIT,
                  expanded: cloudBotsExpanded,
                  onToggleExpanded: () => setCloudBotsExpanded((v) => !v),
                  expandBtnTestId: "sidebar-bots-expand-btn",
                  expandAriaLabel: "展开全部 Bot",
                  collapseAriaLabel: "收起 Bot 列表",
                  expandButtonIndentClass: "pl-9 pr-2.5",
                  hasTopDivider:
                    (!isUnifiedDesktop && pinnedSessions.length > 0) ||
                    cloudUserDmSessions.length > 0,
                  hideBotBadge: true,
                  addAction: {
                    testId: "sidebar-bots-section-add-btn",
                    ariaLabel: "新建 Bot",
                    onClick: openCreateBotDialog
                  }
                })}

                {renderCloudSection({
                  testId: "sidebar-cloud-groups-section",
                  groupKey: "__cloud_groups__",
                  title: "群聊",
                  items: cloudGroupSessions,
                  archivedItems: cloudGroupArchivedSessions,
                  archivedGroupKey: "__cloud_groups_archived__",
                  archivedTestId: "sidebar-cloud-groups-archived",
                  previewLimit: CLOUD_GROUP_CHAT_PREVIEW_LIMIT,
                  expanded: cloudGroupChatsExpanded,
                  onToggleExpanded: () => setCloudGroupChatsExpanded((v) => !v),
                  expandBtnTestId: "sidebar-group-chats-expand-btn",
                  expandAriaLabel: "展开全部群聊",
                  collapseAriaLabel: "收起群聊列表",
                  expandButtonIndentClass: "pl-9 pr-2.5",
                  hasTopDivider: true,
                  addAction: {
                    testId: "sidebar-group-chats-section-add-btn",
                    ariaLabel: "发起群聊",
                    onClick: openCreateGroupDialog
                  }
                })}
              </>
            )}

            {isPureCloudGroupedMode ? (
              renderCloudSection({
                testId: "sidebar-cloud-chats-section",
                groupKey: "__cloud_chats__",
                title: "聊天",
                items: cloudDirectSessions,
                previewLimit: CLOUD_CHAT_PREVIEW_LIMIT,
                expanded: cloudChatsExpanded,
                onToggleExpanded: () => setCloudChatsExpanded((v) => !v),
                expandBtnTestId: "sidebar-chats-expand-btn",
                expandAriaLabel: "展开全部聊天",
                collapseAriaLabel: "收起聊天列表",
                expandButtonIndentClass: "px-2.5",
                hasTopDivider: true,
                childrenBeforeItems:
                  sessionGroups.length > 0 ? (
                    <div
                      data-testid="sidebar-cloud-chat-session-groups"
                      className={cloudDirectSessions.length > 0 ? "mb-1.5 pl-1.5" : "pl-1.5"}
                    >
                      {sessionGroups.map((grp) =>
                        renderSessionGroup(grp, { inCloudChatSection: true })
                      )}
                    </div>
                  ) : undefined
              })
            ) : (
              <div
                data-testid={isUnifiedDesktop ? "sidebar-unified-ordinary-sessions" : undefined}
                className={isUnifiedDesktop ? "pt-2.5 border-t border-subtle" : undefined}
              >
                {ungroupedSessions.length > 0 && (
                  <div
                    data-testid="sidebar-session-sort-bar"
                    className="mb-2 flex items-center justify-between gap-2 px-1.5"
                  >
                    <span className="text-[11px] font-medium text-fg-muted">
                      {sessionSortMode === "project" ? "按项目" : "按时间"}
                    </span>
                    <div
                      role="group"
                      aria-label="会话排序方式"
                      className="inline-flex items-center rounded-lg border border-subtle bg-elevated p-0.5 text-[10.5px]"
                    >
                      <button
                        type="button"
                        data-testid="sidebar-sort-mode-time"
                        aria-pressed={sessionSortMode === "time"}
                        onClick={() => setSessionSortMode("time")}
                        className={`rounded-md px-2 py-0.5 transition ${
                          sessionSortMode === "time"
                            ? "bg-hover font-medium text-fg"
                            : "text-fg-muted hover:text-fg"
                        }`}
                      >
                        按时间
                      </button>
                      <button
                        type="button"
                        data-testid="sidebar-sort-mode-project"
                        aria-pressed={sessionSortMode === "project"}
                        onClick={() => setSessionSortMode("project")}
                        className={`rounded-md px-2 py-0.5 transition ${
                          sessionSortMode === "project"
                            ? "bg-hover font-medium text-fg"
                            : "text-fg-muted hover:text-fg"
                        }`}
                      >
                        按项目
                      </button>
                    </div>
                  </div>
                )}

                {isUnifiedDesktop && pinnedSessions.length > 0 && (
                  <div className="mb-3" data-testid="sidebar-pinned-sessions-section">
                    <SidebarListRow
                      size="compact"
                      tone="muted"
                      className="mb-1"
                      ariaExpanded={!collapsedGroups.__pinned__}
                      onClick={() =>
                        setCollapsedGroups((p) => ({
                          ...p,
                          __pinned__: !(p.__pinned__ ?? false)
                        }))
                      }
                      mainGapClassName="gap-1"
                      leading={<Pin className="h-3 w-3 shrink-0" />}
                    >
                      <span>置顶</span>
                      <ChevronDown
                        className={`h-3 w-3 shrink-0 transition-transform ${
                          collapsedGroups.__pinned__ ? "-rotate-90" : ""
                        }`}
                      />
                    </SidebarListRow>
                    {!collapsedGroups.__pinned__ && (
                      <div className="space-y-0.5">
                        {pinnedSessions.map((item) => renderSessionRow(item))}
                      </div>
                    )}
                  </div>
                )}

                {sessionGroups.map((grp) =>
                  renderSessionGroup(grp, { inCloudChatSection: false })
                )}

                {sessionSortMode === "project"
                  ? projectGrouped.map((bucket) => {
                      const isCollapsed = collapsedGroups[bucket.key] ?? false;
                      const leadingIcon =
                        bucket.kind === "cloud" ? (
                          <Cloud className="h-3 w-3 shrink-0 text-accent" />
                        ) : bucket.kind === "no_project" ? (
                          <Layers className="h-3 w-3 shrink-0" />
                        ) : (
                          <Folder className="h-3 w-3 shrink-0" />
                        );
                      return (
                        <div
                          key={bucket.key}
                          className="mb-3"
                          data-testid={`sidebar-project-group-${bucket.projectId ?? bucket.kind}`}
                        >
                          <SidebarListRow
                            size="compact"
                            tone="muted"
                            className="mb-1"
                            ariaExpanded={!isCollapsed}
                            onClick={() =>
                              setCollapsedGroups((p) => ({ ...p, [bucket.key]: !isCollapsed }))
                            }
                            mainGapClassName="gap-1"
                            leading={leadingIcon}
                            actions={
                              <SidebarRowActionButton
                                tone="secondary"
                                data-testid={`sidebar-project-group-add-${bucket.projectId ?? bucket.kind}`}
                                aria-label={`在${bucket.label}下新建对话`}
                                title={`在${bucket.label}下新建对话`}
                                onClick={() => {
                                  if (bucket.kind === "cloud") {
                                    void createNewSession({ targetMode: "cloud" });
                                  } else if (bucket.kind === "no_project") {
                                    void createNewSession({
                                      targetMode: "local-daemon",
                                      projectId: null
                                    });
                                  } else if (bucket.projectId) {
                                    void createNewSession({
                                      targetMode: "local-daemon",
                                      projectId: bucket.projectId
                                    });
                                  }
                                }}
                              >
                                <Plus className="h-3.5 w-3.5" />
                              </SidebarRowActionButton>
                            }
                          >
                            <span className="truncate">{bucket.label}</span>
                            <span className="font-code shrink-0 text-[10px] text-fg-muted">
                              {bucket.items.length}
                            </span>
                            <ChevronDown
                              className={`h-3 w-3 shrink-0 transition-transform ${
                                isCollapsed ? "-rotate-90" : ""
                              }`}
                            />
                          </SidebarListRow>

                          {!isCollapsed && (
                            <div className="space-y-0.5">
                              {bucket.items.map((item) => renderSessionRow(item))}
                            </div>
                          )}
                        </div>
                      );
                    })
                  : grouped.map((group) => {
                      const isCollapsed = collapsedGroups[group.label] ?? false;
                      return (
                        <div key={group.label} className="mb-3">
                          <SidebarListRow
                            size="compact"
                            tone="muted"
                            className="mb-1"
                            ariaExpanded={!isCollapsed}
                            onClick={() =>
                              setCollapsedGroups((p) => ({ ...p, [group.label]: !isCollapsed }))
                            }
                            mainGapClassName="gap-1"
                          >
                            <span className="uppercase">{group.label}</span>
                            <ChevronDown
                              className={`h-3 w-3 shrink-0 transition-transform ${
                                isCollapsed ? "-rotate-90" : ""
                              }`}
                            />
                          </SidebarListRow>

                          {!isCollapsed && (
                            <div className="space-y-0.5">
                              {group.items.map((item) => renderSessionRow(item))}
                            </div>
                          )}
                        </div>
                      );
                    })}
              </div>
            )}
          </>
        )}

        {archivedSessions.length > 0 && (
          <div
            data-testid="sidebar-archived-chats-section"
            className="mt-4 pt-2 border-t border-subtle"
          >
            <SidebarListRow
              size="compact"
              tone="muted"
              className="mb-1"
              ariaExpanded={!(collapsedGroups.__archived__ ?? true)}
              onClick={() =>
                setCollapsedGroups((p) => ({
                  ...p,
                  __archived__: !(p.__archived__ ?? true)
                }))
              }
              leading={<Archive className="h-3 w-3 shrink-0" />}
              mainTrailing={
                <span className="font-code ml-auto px-1 text-[10px] text-fg-muted">
                  {archivedSessions.length}
                </span>
              }
            >
              <span>已归档</span>
              <ChevronDown
                className={`h-3 w-3 shrink-0 transition-transform ${
                  collapsedGroups.__archived__ ? "-rotate-90" : ""
                }`}
              />
            </SidebarListRow>
            {!collapsedGroups.__archived__ && (
              <div className="space-y-0.5">
                {archivedSessions.map((item) => renderSessionRow(item))}
              </div>
            )}
          </div>
        )}
      </div>

      {/* 4. Sticky Account & Gateway Footer */}
      <div className="relative flex items-center justify-between gap-1 px-2.5 py-2 border-t border-subtle">
        <DropdownButton
          data-testid="sidebar-account-trigger"
          title={accountTriggerTitle}
          aria-label={accountTriggerAriaLabel}
          menuAriaLabel={currentUser ? "账户菜单" : "账户与网关菜单"}
          variant="ghost"
          size="sm"
          hideChevron
          open={gatewayOpen}
          onOpenChange={setGatewayOpen}
          placement="top-start"
          triggerClassName="min-w-0 flex-1 justify-start gap-2 px-1.5 py-1.5 text-left text-fg"
          menuClassName="w-68 p-2"
          renderMenu={({ close }) =>
            currentUser ? (
              <div className="space-y-2 text-xs">
                <div className="px-2 py-1 border-b border-subtle">
                  <div className="truncate font-semibold text-fg">
                    {currentUser.displayName}
                  </div>
                  <div className="truncate text-[11px] text-fg-muted">
                    {currentUser.email}{activeOrg?.name ? ` · ${activeOrg.name}` : ""}
                  </div>
                </div>

                <ThemePreferenceMenuGroup
                  value={themePreference}
                  onChange={setThemePreference}
                />

                <div className="space-y-0.5">
                  <button
                    type="button"
                    data-testid="sidebar-account-usage-btn"
                    onClick={() => {
                      close();
                      openSettings("account");
                    }}
                    className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left transition hover:bg-hover text-fg"
                  >
                    <SlidersHorizontal className="h-3.5 w-3.5 text-accent" />
                    <span>账户与安全</span>
                  </button>
                  <button
                    type="button"
                    data-testid="sidebar-usage-heatmap-btn"
                    onClick={() => {
                      close();
                      openSettings("usageHeatmap");
                    }}
                    className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left transition hover:bg-hover text-fg"
                  >
                    <BarChart3 className="h-3.5 w-3.5 text-accent" />
                    <span>Tokens 消耗热力图</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      close();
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
                      close();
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
              <div className="space-y-2 text-xs">
                <ThemePreferenceMenuGroup
                  value={themePreference}
                  onChange={setThemePreference}
                />
                <div className="border-t border-subtle pt-1">
                  <div className="px-2 py-1 text-[11px] font-medium uppercase text-fg-muted">
                    切换网关
                  </div>
                  {(settings?.gateways ?? []).map((gw) => (
                    <button
                      key={gw.id}
                      type="button"
                      onClick={() => {
                        close();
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
                </div>
              </div>
            )
          }
        >
          {currentUser ? (
            <ParticipantAvatarView
              type="user"
              seed={currentUser.id}
              avatar={currentUser.avatar}
              name={accountDisplayName}
              size="xs"
              testId="sidebar-account-avatar"
            />
          ) : (
            <Sparkles className="h-3.5 w-3.5 shrink-0 text-accent" />
          )}
          <span
            data-testid="sidebar-account-name"
            className="min-w-0 flex-1 truncate text-xs font-medium text-fg"
          >
            {accountDisplayName}
          </span>
          <ChevronDown className="h-3 w-3 shrink-0 text-fg-muted" />
        </DropdownButton>

        <div className="flex shrink-0 items-center gap-0.5">
          <Button
            variant="ghost"
            size="icon"
            title={
              platformBridge?.isDesktop &&
              availableAppUpdate &&
              (appUpdateStatus === "available" || appUpdateStatus === "ready")
                ? `设置（有新版本 v${availableAppUpdate.version}）`
                : "设置"
            }
            aria-label={
              platformBridge?.isDesktop &&
              availableAppUpdate &&
              (appUpdateStatus === "available" || appUpdateStatus === "ready")
                ? `设置（有新版本 v${availableAppUpdate.version}）`
                : "设置"
            }
            className="relative"
            onClick={() => setModalOpen("settings", true)}
          >
            <Settings className="h-3.5 w-3.5" />
            {platformBridge?.isDesktop &&
              availableAppUpdate &&
              (appUpdateStatus === "available" || appUpdateStatus === "ready") && (
                <span
                  data-testid="settings-update-badge"
                  aria-hidden="true"
                  className="absolute top-1 right-1 h-2 w-2 rounded-full bg-accent ring-2 ring-sidebar"
                />
              )}
          </Button>
        </div>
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
          onClose={() => {
            if (!groupSubmitting) {
              setGroupDialogError(null);
              setGroupDialog(null);
            }
          }}
        >
          <form
            data-testid="session-group-dialog-form"
            onSubmit={async (e) => {
              e.preventDefault();
              const trimmed = groupNameInput.trim();
              if (!trimmed || groupSubmitting) return;
              const current = groupDialog;
              setGroupSubmitting(true);
              setGroupDialogError(null);
              try {
                if (current.kind === "create") {
                  await createSessionGroup(
                    {
                      name: trimmed,
                      description: groupDescInput.trim() || undefined,
                      systemInstructions: groupInstructionsInput.trim() || undefined,
                      references: groupRefsInput
                    },
                    current.assignSessionId
                  );
                } else if (current.kind === "settings" && current.groupId) {
                  await updateSessionGroup({
                    groupId: current.groupId,
                    name: trimmed,
                    description: groupDescInput.trim(),
                    systemInstructions: groupInstructionsInput.trim(),
                    references: groupRefsInput
                  });
                } else if (current.groupId) {
                  await renameSessionGroup(current.groupId, trimmed);
                }
                setGroupDialog(null);
              } catch (err) {
                setGroupDialogError(err instanceof Error ? err.message : String(err));
              } finally {
                setGroupSubmitting(false);
              }
            }}
            className="space-y-4"
          >
            {groupDialogError && (
              <div
                role="alert"
                data-testid="session-group-dialog-error"
                className="rounded-lg bg-danger/10 px-3 py-2 text-xs text-danger"
              >
                {groupDialogError}
              </div>
            )}
            <div className="space-y-1.5">
              <label className="block text-[11px] font-medium text-fg-secondary">
                名称
              </label>
              <input
                type="text"
                autoFocus
                aria-label="分组名称"
                value={groupNameInput}
                onChange={(e) => setGroupNameInput(e.target.value)}
                className="w-full rounded-xl px-3 py-2 text-xs outline-none bg-composer border border-subtle"
              />
            </div>

            {groupDialog.kind !== "rename" && (
              <>
                <div className="space-y-1.5">
                  <label className="block text-[11px] font-medium text-fg-secondary">
                    简介
                  </label>
                  <input
                    type="text"
                    aria-label="分组简介"
                    value={groupDescInput}
                    onChange={(e) => setGroupDescInput(e.target.value)}
                    className="w-full rounded-xl px-3 py-2 text-xs outline-none bg-composer border border-subtle"
                  />
                </div>

                <div className="space-y-1.5">
                  <label className="block text-[11px] font-medium text-fg-secondary">
                    指令
                  </label>
                  <textarea
                    rows={4}
                    aria-label="分组专属指令"
                    value={groupInstructionsInput}
                    onChange={(e) => setGroupInstructionsInput(e.target.value)}
                    className="w-full resize-y rounded-xl px-3 py-2 text-xs leading-relaxed outline-none bg-composer border border-subtle"
                  />
                </div>

                <div className="space-y-2">
                  <label className="block text-[11px] font-medium text-fg-secondary">
                    参考资料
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
                      className="font-code min-w-0 flex-1 rounded-xl px-3 py-1.5 text-xs outline-none bg-composer border border-subtle"
                    />
                    <Button
                      variant="secondary"
                      size="sm"
                      disabled={!groupRefPathDraft.trim()}
                      onClick={() => addGroupReferencePath(groupRefPathDraft)}
                      className="shrink-0 rounded-xl px-3"
                    >
                      添加路径
                    </Button>
                  </div>

                  {workspaceFilePaths.length > 0 && (
                    <Select
                      aria-label="从工作区选择参考资料"
                      surface="composer"
                      controlSize="sm"
                      fullWidth
                      value=""
                      placeholder="选择文件"
                      onValueChange={(val) => {
                        if (val) {
                          addGroupReferencePath(val);
                        }
                      }}
                      className="rounded-xl px-3"
                      options={workspaceFilePaths
                        .filter((p) => !groupRefsInput.some((r) => r.path === p))
                        .slice(0, 100)
                        .map((filePath) => ({
                          value: filePath,
                          label: filePath
                        }))}
                    />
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
              <Button
                variant="ghost"
                size="sm"
                disabled={groupSubmitting}
                onClick={() => {
                  setGroupDialogError(null);
                  setGroupDialog(null);
                }}
                className="px-3"
              >
                取消
              </Button>
              <Button
                type="submit"
                variant="primary"
                size="sm"
                disabled={!groupNameInput.trim() || groupSubmitting}
                className="px-3.5"
              >
                {groupSubmitting ? "保存中..." : groupDialog.kind === "settings" ? "保存配置" : "确定"}
              </Button>
            </div>
          </form>
        </ModalBackdrop>
      )}

      {showCloudImSections && botDialog && (
        <ModalBackdrop
          title={editingBotId ? "修改 Bot" : "创建 Bot"}
          maxWidthClass="max-w-md"
          onClose={() => {
            if (botSubmitting || botAvatarUploading) return;
            setBotDialog(null);
          }}
        >
          <form
            data-testid={editingBotId ? "edit-bot-dialog-form" : "create-bot-dialog-form"}
            className="space-y-3"
            onSubmit={async (e) => {
              e.preventDefault();
              if (botSubmitting || botAvatarUploading) return;
              const trimmedName = botNameDraft.trim();
              if (!trimmedName) {
                setBotFormError("请填写名字");
                return;
              }
              setBotSubmitting(true);
              setBotFormError(null);
              const input = {
                name: trimmedName,
                instructions: botInstructionsDraft,
                ...(botAvatarTouched ? { avatar: toBotAvatarInput(botAvatarDraft) } : {})
              };
              try {
                if (editingBotId) {
                  await updateCloudBot({ botId: editingBotId, ...input });
                } else {
                  await createCloudBot(input);
                }
                setBotDialog(null);
              } catch (err) {
                setBotFormError(normalizeBotAvatarError(err, `${botAction}失败，请稍后重试`));
              } finally {
                setBotSubmitting(false);
              }
            }}
          >
            <fieldset className="min-w-0 space-y-2">
              <legend className="mx-auto text-xs font-medium text-fg-secondary">头像</legend>
              <div className="flex justify-center">
                <BotAvatarView
                  avatar={botAvatarDraft}
                  name={botNameDraft || "Bot"}
                  size="lg"
                  testId="create-bot-avatar-preview"
                />
              </div>
              <BotAvatarPicker
                value={botAvatarDraft}
                disabled={botSubmitting}
                onChange={(next) => {
                  setBotAvatarDraft(next);
                  setBotAvatarTouched(true);
                  setBotFormError(null);
                }}
                onUploadingChange={setBotAvatarUploading}
                onError={setBotFormError}
              />
            </fieldset>
            <div>
              <label
                htmlFor="create-bot-name-input"
                className="mb-1 block text-xs font-medium text-fg-secondary"
              >
                名字
              </label>
              <Input
                id="create-bot-name-input"
                autoFocus
                fullWidth
                data-testid="create-bot-name-input"
                value={botNameDraft}
                onChange={(e) => {
                  setBotNameDraft(e.target.value);
                  setBotFormError(null);
                }}
              />
            </div>
            <div>
              <label
                htmlFor="create-bot-instructions-input"
                className="mb-1 block text-xs font-medium text-fg-secondary"
              >
                职责
              </label>
              <Textarea
                id="create-bot-instructions-input"
                rows={3}
                fullWidth
                data-testid="create-bot-instructions-input"
                value={botInstructionsDraft}
                onChange={(e) => setBotInstructionsDraft(e.target.value)}
                className="resize-none"
              />
            </div>
            {botFormError && (
              <p role="alert" className="text-xs text-danger">
                {botFormError}
              </p>
            )}
            <div className="flex justify-end gap-2 pt-1">
              <Button
                type="button"
                variant="ghost"
                size="sm"
                disabled={botSubmitting || botAvatarUploading}
                onClick={() => setBotDialog(null)}
              >
                取消
              </Button>
              <Button
                type="submit"
                variant="primary"
                size="sm"
                data-testid="create-bot-submit-btn"
                disabled={botSubmitting || botAvatarUploading || !botNameDraft.trim()}
              >
                {botSubmitting ? `${botAction}中...` : botAction}
              </Button>
            </div>
          </form>
        </ModalBackdrop>
      )}

      {/* 云端发起群聊弹窗 */}
      {showCloudImSections && groupChatDialogOpen && (
        <ModalBackdrop
          title="发起群聊"
          maxWidthClass="max-w-md"
          onClose={() => {
            if (groupChatSubmitting) return;
            setGroupChatDialogOpen(false);
          }}
        >
          <form
            data-testid="create-group-dialog-form"
            className="space-y-3"
            onSubmit={(e) => {
              e.preventDefault();
              if (groupChatSubmitting) return;
              const activeBotIds = selectedGroupBotIds.filter((id) => liveBotIdSet.has(id));
              const activeUserIds = selectedGroupUserIds.filter((id) => liveUserIdSet.has(id));
              if (activeUserIds.length === 0 && activeBotIds.length === 0) {
                setGroupChatError("请至少选择一位成员");
                return;
              }
              setGroupChatSubmitting(true);
              setGroupChatError(null);
              void (async () => {
                try {
                  await createCloudGroupSession({
                    title: groupChatTitleDraft.trim() || undefined,
                    participantUserIds: activeUserIds,
                    participantBotIds: activeBotIds
                  });
                  setGroupChatDialogOpen(false);
                } catch (err) {
                  setGroupChatError(err instanceof Error ? err.message : String(err));
                } finally {
                  setGroupChatSubmitting(false);
                }
              })();
            }}
          >
            <div>
              <label
                htmlFor="create-group-title-input"
                className="mb-1 block text-xs font-medium text-fg-secondary"
              >
                群名称
              </label>
              <Input
                id="create-group-title-input"
                fullWidth
                data-testid="create-group-title-input"
                value={groupChatTitleDraft}
                onChange={(e) => setGroupChatTitleDraft(e.target.value)}
              />
            </div>

            <div
              role="listbox"
              aria-multiselectable="true"
              aria-label="选择群聊成员"
              data-testid="create-group-candidates-list"
              className="slim-scroll max-h-56 min-h-12 space-y-1 overflow-y-auto rounded-xl p-1.5 bg-sidebar border border-subtle"
            >
              {groupChatCandidates.map((cand) => {
                const checked =
                  cand.kind === "bot"
                    ? selectedGroupBotIds.includes(cand.id)
                    : selectedGroupUserIds.includes(cand.id);
                return (
                  <button
                    key={cand.key}
                    type="button"
                    role="option"
                    aria-selected={checked}
                    data-testid={`create-group-candidate-${cand.kind}-${cand.id}`}
                    onClick={() => {
                      setGroupChatError(null);
                      if (cand.kind === "bot") {
                        setSelectedGroupBotIds((prev) =>
                          checked ? prev.filter((id) => id !== cand.id) : [...prev, cand.id]
                        );
                      } else {
                        setSelectedGroupUserIds((prev) =>
                          checked ? prev.filter((id) => id !== cand.id) : [...prev, cand.id]
                        );
                      }
                    }}
                    className={`flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-xs transition ${
                      checked
                        ? "bg-active font-medium text-fg"
                        : "text-fg hover:bg-hover"
                    }`}
                  >
                    <ParticipantAvatarView
                      type={cand.kind}
                      seed={cand.kind === "user" ? cand.id : undefined}
                      avatar={cand.avatar}
                      name={cand.name}
                      size="sm"
                    />
                    <span className="min-w-0 flex-1 truncate">{cand.name}</span>
                    {checked && (
                      <Check className="h-3.5 w-3.5 shrink-0 text-accent" aria-hidden="true" />
                    )}
                  </button>
                );
              })}
            </div>

            {groupChatError && (
              <p role="alert" className="text-xs text-danger">
                {groupChatError}
              </p>
            )}
            <div className="flex justify-end gap-2 pt-1">
              <Button
                type="button"
                variant="ghost"
                size="sm"
                disabled={groupChatSubmitting}
                onClick={() => setGroupChatDialogOpen(false)}
              >
                取消
              </Button>
              <Button
                type="submit"
                variant="primary"
                size="sm"
                data-testid="create-group-submit-btn"
                disabled={groupChatSubmitting}
              >
                {groupChatSubmitting ? "创建中..." : "创建"}
              </Button>
            </div>
          </form>
        </ModalBackdrop>
      )}

      {/* 删除对话 / 删除 Bot / 解散或退出群聊 二次确认弹窗 */}
      {deleteTarget && (
        <ModalBackdrop
          title={
            deleteTarget.kind === "bot"
              ? "删除 Bot"
              : deleteTarget.kind === "group_dissolve"
                ? "解散群聊"
                : deleteTarget.kind === "group_leave"
                  ? "退出群聊"
                  : "删除对话"
          }
          maxWidthClass="max-w-sm"
          onClose={() => {
            if (deletingSession) return;
            setDeleteTarget(null);
            setDeleteError(null);
          }}
        >
          <div className="space-y-4">
            <p className="leading-relaxed text-fg-secondary">
              {deleteTarget.kind === "bot" ? (
                <>
                  确定要永久删除 Bot「<strong className="text-fg">{deleteTarget.title}</strong>」吗？删除后不可恢复，与它的一对一对话会一并删除；若它还在群聊中，也会一并移出。
                </>
              ) : deleteTarget.kind === "group_dissolve" ? (
                <>
                  确定要解散群聊「<strong className="text-fg">{deleteTarget.session.title}</strong>」吗？解散后该群会对所有成员结束，聊天记录将无法恢复。
                </>
              ) : deleteTarget.kind === "group_leave" ? (
                <>
                  确定要退出群聊「<strong className="text-fg">{deleteTarget.session.title}</strong>」吗？退出后该群将从你的列表移除，且无法再在群内发言。
                </>
              ) : deleteTarget.session.kind === "user_dm" ? (
                <>
                  确定要删除与「<strong className="text-fg">{deleteTarget.session.title}</strong>」的对话记录吗？删除后聊天记录将无法恢复。
                </>
              ) : (
                <>
                  确定要永久删除对话「<strong className="text-fg">{deleteTarget.session.title}</strong>」吗？删除后聊天记录与检查点将无法恢复。
                </>
              )}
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
                data-testid={
                  deleteTarget.kind === "bot"
                    ? "sidebar-delete-bot-confirm-btn"
                    : deleteTarget.kind === "group_dissolve"
                      ? "sidebar-dissolve-group-confirm-btn"
                      : deleteTarget.kind === "group_leave"
                        ? "sidebar-leave-group-confirm-btn"
                        : "sidebar-delete-session-confirm-btn"
                }
                onClick={() => {
                  if (deletingSession) return;
                  const target = deleteTarget;
                  setDeletingSession(true);
                  setDeleteError(null);
                  void (async () => {
                    try {
                      if (target.kind === "bot") {
                        await deleteCloudBot(target.botId);
                        setDeleteTarget(null);
                        return;
                      }
                      if (target.kind === "group_leave") {
                        if (!currentUser?.id) {
                          throw new Error("当前用户信息不可用，无法退出群聊。");
                        }
                        await updateCloudGroupParticipants({
                          sessionId: target.session.id,
                          removeParticipant: { type: "user", id: currentUser.id }
                        });
                        setDeleteTarget(null);
                        return;
                      }
                      const res = await deleteSession(target.session.id);
                      if (res === false) {
                        setDeleteError(
                          useHarnessStore.getState().toastMessage?.text ??
                            (target.kind === "group_dissolve"
                              ? "解散群聊失败，请检查服务连接后重试"
                              : "删除对话失败，请检查服务连接后重试")
                        );
                        return;
                      }
                      setDeleteTarget(null);
                    } catch (err) {
                      setDeleteError(
                        err instanceof Error
                          ? err.message
                          : target.kind === "bot"
                            ? "删除 Bot 失败，请稍后重试。"
                            : target.kind === "group_dissolve"
                              ? "解散群聊失败，请稍后重试。"
                              : target.kind === "group_leave"
                                ? "退出群聊失败，请稍后重试。"
                                : "删除对话失败，请稍后重试。"
                      );
                    } finally {
                      setDeletingSession(false);
                    }
                  })();
                }}
                className="rounded-lg bg-danger-solid px-3.5 py-1.5 text-xs font-medium text-on-solid transition hover:bg-danger-solid-hover disabled:opacity-50"
              >
                {deleteTarget.kind === "group_dissolve"
                  ? deletingSession
                    ? "解散中..."
                    : "确认解散"
                  : deleteTarget.kind === "group_leave"
                    ? deletingSession
                      ? "退出中..."
                      : "确认退出"
                    : deletingSession
                      ? "删除中..."
                      : "确认删除"}
              </button>
            </div>
          </div>
        </ModalBackdrop>
      )}

      {showCloudImSections && (
        <ContactsPopover
          open={contactsOpen}
          anchorRef={contactsBtnRef}
          onClose={() => setContactsOpen(false)}
          onSelectMember={async (member) => {
            await openOrCreateUserDm(member.userId);
          }}
        />
      )}
    </aside>
  );
};
