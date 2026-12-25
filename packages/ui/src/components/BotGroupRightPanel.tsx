import React, { useEffect, useMemo, useRef, useState } from "react";
import { enhanceArtifactSrcDoc } from "../utils/artifact-preview.js";
import {
  AlertCircle,
  ArrowLeft,
  Check,
  Code,
  Copy,
  Download,
  Eye,
  Forward,
  Loader2,
  MoreHorizontal,
  PanelRightClose,
  Plus,
  RotateCcw,
  X
} from "lucide-react";
import {
  classifyLibraryCategoryFromArtifactKind,
  collapseLatestFinalArtifacts,
  collapseLatestFinalFiles,
  isExcludedLibraryFilePath,
  isFinalProducedFile,
  isMarkdownFilename,
  normalizeLibraryFilePath,
  resolveArtifactDeliverableKey,
  resolveFileDeliverableKey,
  type SessionLibraryCategory,
  type WorkspaceFilePreviewResult
} from "@tracking-harness/protocol";
import type { IPlatformBridge } from "../bridge/platform-bridge.js";
import {
  isBotOrGroupSession,
  resolveActiveSession,
  useHarnessStore,
  type ForwardArtifactSource,
  type ImRightPanelTab
} from "../store/useHarnessStore.js";
import { buildArtifactExportFileName } from "../utils/artifact-export.js";
import {
  buildImagePreviewDataUrl,
  downloadWorkspaceOrChatFile,
  loadWorkspaceFilePreview
} from "../utils/file-preview.js";
import {
  getLocalAttachmentMediaPreview,
  subscribeLocalMediaPreview
} from "../utils/local-media-preview-cache.js";
import { BotAvatarView, BotIdentityTag, GroupAvatarView, ParticipantAvatarView } from "./BotAvatar.js";
import { BotTasksPanel } from "./BotTasksPanel.js";
import { copyTextToClipboard } from "./ContextMenu.js";
import { DesktopWindowControls } from "./DesktopWindowControls.js";
import { CodeBlock, MarkdownContent, renderHighlightedPlainText } from "./MarkdownContent.js";
import { FileTypeIcon } from "./FileTypeIcon.js";
import { ForwardArtifactPopover } from "./ForwardArtifactPopover.js";
import { ModalBackdrop } from "./Modals.js";
import { SpreadsheetPreview } from "./SpreadsheetPreview.js";
import {
  ExpandedPaneLeftSidebarButton,
  ExpandedPaneWindowControls,
  PaneExpandToggleButton,
  useExpandedPane
} from "./PaneExpandControls.js";
import { Button, Switch } from "../primitives/index.js";

function extractLibraryFileName(filePath: string): string {
  const normalized = filePath.replaceAll("\\", "/").replace(/\/+$/, "");
  const parts = normalized.split("/").filter(Boolean);
  return parts[parts.length - 1] ?? filePath;
}

/**
 * 格式化资料库文件条目的相对副标题与提示标题，剥离 `/work/task-<id>` 等沙箱内部工作目录，
 * 使上传附件、结构化产物与交付文件保持统一展示口径。
 *
 * @author ding.shichen
 */
function resolveLibraryFileDisplay(
  normPath: string,
  fileName: string
): { subtitle?: string; tooltip?: string } {
  if (
    normPath.startsWith("/chat-attachments/") ||
    normPath.startsWith("/.tracking-harness/uploads/")
  ) {
    return { subtitle: undefined, tooltip: fileName };
  }
  const workTaskMatch = normPath.match(/^\/work\/task-[^/]+(?:\/(.*))?$/i);
  if (workTaskMatch) {
    const rel = (workTaskMatch[1] ?? "").replace(/^\/+/, "");
    if (!rel || rel === fileName) {
      return { subtitle: undefined, tooltip: fileName };
    }
    return { subtitle: rel, tooltip: rel };
  }
  const rel = normPath.replace(/^\/+/, "");
  if (!rel || normPath === `/${fileName}`) {
    return { subtitle: undefined, tooltip: fileName };
  }
  return { subtitle: rel, tooltip: rel };
}

interface LibraryEntryItem {
  key: string;
  title: string;
  subtitle?: string;
  tooltip?: string;
  category: SessionLibraryCategory;
  iconName: string;
  mimeType?: string;
  createdAtMs: number;
  forwardSource: ForwardArtifactSource;
  onOpen: () => void;
}

/**
 * 云端 Bot 私聊与群聊专用的右侧栏（详情 / 资料库 / 群成员），
 * 替换工作台检查器并按会话隔离展示范围。
 * @author ding.shichen
 */
export const BotGroupRightPanel: React.FC<{
  platformBridge: IPlatformBridge;
  compact?: boolean;
  showWindowControls?: boolean;
  deferEscape?: boolean;
}> = ({
  platformBridge,
  compact = false,
  showWindowControls = true,
  deferEscape = false
}) => {
  const {
    executionMode,
    rightInspectorOpen,
    toggleRightInspector,
    setRightInspectorOpen,
    imRightPanelTab,
    setImRightPanelTab,
    sessions,
    activeSessionId,
    activeEphemeralSession,
    bots,
    orgMembers,
    currentUser,
    cloudConnections,
    loadCloudConnections,
    activeSessionBotProfile,
    sessionTickets,
    artifacts,
    sessionLibraryFiles,
    sessionLibrarySessionId,
    imLibraryPreviewArtifactId,
    imLibraryPreviewFile,
    openImLibraryArtifact,
    openImLibraryFile,
    client,
    refreshCloudBotsAndMembers,
    updateCloudBot,
    updateCloudGroupParticipants,
    toggleSessionMute,
    openSettings,
    theme,
    activeSearchHighlightQuery,
    showToast
  } = useHarnessStore();

  const [memberActionKey, setMemberActionKey] = useState<string | null>(null);
  const [moreMenuOpen, setMoreMenuOpen] = useState(false);
  const [addMemberOpen, setAddMemberOpen] = useState(false);
  const [confirmTarget, setConfirmTarget] = useState<
    | {
        kind: "remove";
        sessionId: string;
        participantType: "bot" | "user";
        participantId: string;
        participantName: string;
      }
    | {
        kind: "leave";
        sessionId: string;
        userId: string;
        groupTitle: string;
      }
    | {
        kind: "disband";
        sessionId: string;
        groupTitle: string;
      }
    | null
  >(null);
  const [confirmSubmitting, setConfirmSubmitting] = useState(false);
  const [confirmError, setConfirmError] = useState<string | null>(null);
  const [updatingBotConnections, setUpdatingBotConnections] = useState(false);
  const [previewTab, setPreviewTab] = useState<"preview" | "code">("preview");
  const [previewCopied, setPreviewCopied] = useState(false);
  const [filePreview, setFilePreview] = useState<WorkspaceFilePreviewResult | null>(null);
  const [localMediaTick, setLocalMediaTick] = useState(0);
  useEffect(() => {
    return subscribeLocalMediaPreview(() => setLocalMediaTick((n) => n + 1));
  }, []);
  const [fileLoading, setFileLoading] = useState(false);
  const [fileError, setFileError] = useState<string | null>(null);
  const [fileImgFailed, setFileImgFailed] = useState(false);
  const [fileViewMode, setFileViewMode] = useState<"preview" | "code">("preview");
  const [fileReloadState, setFileReloadState] = useState<{ key: string; nonce: number } | null>(
    null
  );
  const [forwardPopoverState, setForwardPopoverState] = useState<{
    key: string;
    source: ForwardArtifactSource;
  } | null>(null);
  const forwardAnchorRef = useRef<HTMLElement | null>(null);
  const copiedTimerRef = useRef<number | null>(null);
  const panelRef = useRef<HTMLElement | null>(null);
  const { isExpanded } = useExpandedPane("im-library");

  useEffect(() => {
    return () => {
      if (copiedTimerRef.current !== null) {
        window.clearTimeout(copiedTimerRef.current);
      }
    };
  }, []);

  const activeSession = resolveActiveSession({
    sessions,
    activeSessionId,
    activeEphemeralSession
  });
  const isImSession = executionMode === "cloud" && isBotOrGroupSession(activeSession);
  const isGroupSession = activeSession?.kind === "group";
  const isUserDmSession = activeSession?.kind === "user_dm";
  const activeTab: ImRightPanelTab = isUserDmSession
    ? imRightPanelTab === "details" || imRightPanelTab === "library"
      ? imRightPanelTab
      : "details"
    : !isGroupSession && imRightPanelTab === "members"
      ? "details"
      : imRightPanelTab;

  // 切换会话或标签页时立即卸载弹出菜单与待添状态，避免跨会话残影
  useEffect(() => {
    setMemberActionKey(null);
    setMoreMenuOpen(false);
    setAddMemberOpen(false);
    setConfirmTarget(null);
    setConfirmSubmitting(false);
    setConfirmError(null);
    setForwardPopoverState(null);
  }, [activeSession?.id, activeTab]);

  useEffect(() => {
    setPreviewTab("preview");
    setPreviewCopied(false);
  }, [imLibraryPreviewArtifactId, imLibraryPreviewFile, activeSession?.id]);

  useEffect(() => {
    if (activeTab !== "library" || !imLibraryPreviewFile) {
      setFilePreview(null);
      setFileLoading(false);
      setFileError(null);
      setFileImgFailed(false);
      return;
    }
    let cancelled = false;
    const isRetry = Boolean(
      fileReloadState && fileReloadState.key === imLibraryPreviewFile.path && fileReloadState.nonce > 0
    );
    const initial = isRetry ? null : (imLibraryPreviewFile.initialData ?? null);
    setFileImgFailed(false);
    setFileViewMode("preview");
    setFileError(null);
    setPreviewCopied(false);

    if (initial) {
      setFilePreview(initial);
      setFileLoading(false);
      if (initial.kind !== "text" || !initial.truncated) {
        return;
      }
    } else {
      setFilePreview(null);
      setFileLoading(true);
    }

    const effectiveSessionId = imLibraryPreviewFile.sessionId ?? activeSession?.id ?? undefined;
    void loadWorkspaceFilePreview(client, {
      path: imLibraryPreviewFile.path,
      sessionId: effectiveSessionId,
      maxLines: 1000,
      bypassCache: isRetry
    })
      .then((res) => {
        if (cancelled) return;
        if (res) {
          setFilePreview(res);
          return;
        }
        if (!initial) {
          const fallbackName =
            imLibraryPreviewFile.name ?? extractLibraryFileName(imLibraryPreviewFile.path);
          setFilePreview({
            path: imLibraryPreviewFile.path,
            name: fallbackName,
            kind: "unsupported",
            mimeType: imLibraryPreviewFile.mimeType ?? "application/octet-stream",
            sizeBytes: imLibraryPreviewFile.sizeBytes ?? 0,
            reason: "暂不支持预览此文件类型。"
          });
        }
      })
      .catch((err) => {
        if (cancelled || initial) return;
        setFileError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (!cancelled) {
          setFileLoading(false);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [activeSession?.id, activeTab, client, fileReloadState, imLibraryPreviewFile]);

  useEffect(() => {
    if (
      rightInspectorOpen &&
      activeTab === "details" &&
      activeSession?.kind === "bot_dm" &&
      executionMode === "cloud"
    ) {
      void loadCloudConnections();
    }
  }, [rightInspectorOpen, activeTab, activeSession?.kind, executionMode, loadCloudConnections]);

  const librarySessionId =
    rightInspectorOpen && activeTab === "library" && isImSession && !isUserDmSession
      ? activeSession?.id
      : undefined;
  const latestFinishedTicket = sessionTickets.reduce(
    (latest, ticket) => (ticket.ended && ticket.updatedAt > latest ? ticket.updatedAt : latest),
    ""
  );
  useEffect(() => {
    if (!librarySessionId) return;
    let cancelled = false;
    let requestId = 0;
    const refresh = () => {
      const id = ++requestId;
      void client.call("session.get", { sessionId: librarySessionId, limit: 1000 }).then((detail) => {
        if (cancelled || id !== requestId || !Array.isArray(detail.libraryFiles)) return;
        const serverFiles = collapseLatestFinalFiles(detail.libraryFiles);
        const livePaths = new Set(serverFiles.map((file) => normalizeLibraryFilePath(file.path)));
        // 只移除这次快照中有产出事件、却未通过服务端核验的文件，同时补齐服务端新增的终稿文件。
        const missingIds = new Set<string>();
        for (const { event } of detail.events) {
          if (
            event.type === "bot.file.produced" &&
            isFinalProducedFile(event.file) &&
            !livePaths.has(normalizeLibraryFilePath(event.file.path))
          ) {
            missingIds.add(event.file.fileId);
          }
        }
        useHarnessStore.setState((state) => {
          if (state.client !== client || state.activeSessionId !== librarySessionId) return state;
          const baseFiles =
            state.sessionLibrarySessionId === librarySessionId ? state.sessionLibraryFiles : [];
          const keptLocalFiles = missingIds.size
            ? baseFiles.filter((file) => !missingIds.has(file.fileId))
            : baseFiles;
          const nextFiles = collapseLatestFinalFiles([...keptLocalFiles, ...serverFiles]);
          const sameFiles =
            state.sessionLibrarySessionId === librarySessionId &&
            nextFiles.length === state.sessionLibraryFiles.length &&
            nextFiles.every(
              (file, idx) =>
                file.fileId === state.sessionLibraryFiles[idx]?.fileId &&
                normalizeLibraryFilePath(file.path) ===
                  normalizeLibraryFilePath(state.sessionLibraryFiles[idx]?.path ?? "")
            );
          if (sameFiles) return state;
          const preview = state.imLibraryPreviewFile;
          const previewRemoved =
            preview &&
            baseFiles.some(
              (file) => file.path === preview.path && missingIds.has(file.fileId)
            ) &&
            !nextFiles.some(
              (file) =>
                normalizeLibraryFilePath(file.path) === normalizeLibraryFilePath(preview.path)
            );
          return {
            sessionLibraryFiles: nextFiles,
            sessionLibrarySessionId: librarySessionId,
            ...(previewRemoved ? { imLibraryPreviewFile: null } : {})
          };
        });
      }).catch(() => {});
    };
    refresh();
    window.addEventListener("focus", refresh);
    return () => {
      cancelled = true;
      window.removeEventListener("focus", refresh);
    };
  }, [client, librarySessionId, latestFinishedTicket]);

  // 切换到群聊「成员」页时刷新可用成员名单与当前群成员列表
  useEffect(() => {
    if (!rightInspectorOpen || !isGroupSession || activeTab !== "members") return;
    void refreshCloudBotsAndMembers();
    const sid = activeSession?.id;
    if (!sid) return;
    let cancelled = false;
    void client
      .call("session.get", { sessionId: sid, limit: 1 })
      .then((detail) => {
        if (cancelled) return;
        const freshSession = detail?.session;
        if (
          !freshSession ||
          freshSession.id !== sid ||
          !Array.isArray(freshSession.participants)
        ) {
          return;
        }
        useHarnessStore.setState((s) => {
          const current = s.sessions.find((item) => item.id === sid);
          if (
            !current ||
            JSON.stringify(current.participants ?? []) === JSON.stringify(freshSession.participants)
          ) {
            return s;
          }
          return {
            sessions: s.sessions.map((item) =>
              item.id === sid ? { ...item, participants: freshSession.participants } : item
            )
          };
        });
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [activeSession?.id, activeTab, client, isGroupSession, refreshCloudBotsAndMembers, rightInspectorOpen]);

  // 点击面板内其他位置时收起按需弹出的行操作/退出菜单
  useEffect(() => {
    if (!memberActionKey && !moreMenuOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      const target = e.target as HTMLElement | null;
      if (target?.closest("[data-im-member-menu-root]")) return;
      setMemberActionKey(null);
      setMoreMenuOpen(false);
    };
    document.addEventListener("mousedown", onPointerDown);
    return () => document.removeEventListener("mousedown", onPointerDown);
  }, [memberActionKey, moreMenuOpen]);

  // 紧凑屏下按 Esc 优先关闭已打开的按需菜单，其次收起抽屉
  useEffect(() => {
    if (!rightInspectorOpen || !isImSession || deferEscape || isExpanded) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || document.querySelector('[data-modal-backdrop="true"]')) return;
      if (e.key !== "Escape") return;
      if (memberActionKey || moreMenuOpen || addMemberOpen) {
        e.preventDefault();
        setMemberActionKey(null);
        setMoreMenuOpen(false);
        setAddMemberOpen(false);
        return;
      }
      if (activeTab === "library" && (imLibraryPreviewArtifactId || imLibraryPreviewFile)) {
        e.preventDefault();
        if (imLibraryPreviewArtifactId) {
          openImLibraryArtifact(null);
        }
        if (imLibraryPreviewFile) {
          openImLibraryFile(null);
        }
        return;
      }
      if (compact) {
        setRightInspectorOpen(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    activeTab,
    addMemberOpen,
    compact,
    deferEscape,
    imLibraryPreviewArtifactId,
    imLibraryPreviewFile,
    isExpanded,
    isImSession,
    memberActionKey,
    moreMenuOpen,
    openImLibraryArtifact,
    openImLibraryFile,
    rightInspectorOpen,
    setRightInspectorOpen
  ]);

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

  const libraryItems = useMemo<LibraryEntryItem[]>(() => {
    if (!activeSession) return [];
    const items: LibraryEntryItem[] = [];

    // 1. 聚合结构化产物（严格按交付标记收敛，同一交付身份仅留最后一版）
    const finalArtifacts = collapseLatestFinalArtifacts(artifacts);
    const artifactPaths = new Set<string>();
    for (const art of finalArtifacts) {
      if (art.filePath) {
        const norm = normalizeLibraryFilePath(art.filePath);
        if (norm) artifactPaths.add(norm);
      }
      const delivKey = resolveArtifactDeliverableKey(art);
      items.push({
        key: `artifact:${delivKey}`,
        title: art.title,
        iconName: buildArtifactExportFileName(art),
        category: classifyLibraryCategoryFromArtifactKind(art.kind),
        createdAtMs: Date.parse(art.createdAt) || 0,
        forwardSource: {
          kind: "artifact",
          artifact: art,
          sourceSessionId: activeSession.id
        },
        onOpen: () => {
          openImLibraryArtifact(art.artifactId);
        }
      });
    }

    // 2. 合并当前会话的终稿文件与用户上传附件（默认名单不列中间文件）
    const filesForActiveSession =
      sessionLibrarySessionId === null || sessionLibrarySessionId === activeSession.id
        ? sessionLibraryFiles
        : [];
    const finalFiles = collapseLatestFinalFiles(filesForActiveSession);
    for (const file of finalFiles) {
      const normPath = normalizeLibraryFilePath(file.path);
      if (!normPath || isExcludedLibraryFilePath(normPath)) continue;
      if (artifactPaths.has(normPath)) continue;
      const fileDisplay = resolveLibraryFileDisplay(normPath, file.name);
      items.push({
        key: `file:${resolveFileDeliverableKey(file)}`,
        title: file.name,
        iconName: file.name,
        mimeType: file.mimeType,
        subtitle: fileDisplay.subtitle,
        tooltip: fileDisplay.tooltip,
        category: file.category,
        createdAtMs: Date.parse(file.createdAt) || 0,
        forwardSource: {
          kind: "file",
          path: normPath,
          name: file.name,
          mimeType: file.mimeType,
          sizeBytes: file.sizeBytes,
          sessionId: activeSession.id
        },
        onOpen: () => {
          openImLibraryFile({
            path: normPath,
            name: file.name,
            sessionId: activeSession.id,
            mimeType: file.mimeType,
            sizeBytes: file.sizeBytes
          });
        }
      });
    }

    items.sort((a, b) => b.createdAtMs - a.createdAtMs);
    return items;
  }, [
    activeSession,
    artifacts,
    openImLibraryArtifact,
    openImLibraryFile,
    sessionLibraryFiles,
    sessionLibrarySessionId
  ]);

  if (!rightInspectorOpen || !isImSession || !activeSession) {
    return null;
  }

  const previewArtifact =
    activeTab === "library" && imLibraryPreviewArtifactId
      ? artifacts.find((a) => a.artifactId === imLibraryPreviewArtifactId) ?? null
      : null;
  const previewFileTarget =
    activeTab === "library" && !previewArtifact ? imLibraryPreviewFile : null;

  const canTogglePreviewCode =
    previewArtifact !== null &&
    previewArtifact.kind !== "code" &&
    previewArtifact.kind !== "json";

  const previewFileDisplayName = previewFileTarget
    ? previewFileTarget.name ||
      filePreview?.name ||
      extractLibraryFileName(previewFileTarget.path)
    : "";
  const previewFileMime = filePreview?.mimeType || previewFileTarget?.mimeType;
  const isPreviewFileMarkdown =
    filePreview?.kind === "text" &&
    isMarkdownFilename(previewFileDisplayName, previewFileMime);
  const isPreviewFileHtmlOrSvg =
    filePreview?.kind === "text" &&
    (/\.(?:html?|xhtml|svg)$/i.test(previewFileDisplayName) ||
      previewFileMime === "text/html" ||
      previewFileMime === "image/svg+xml");
  const previewFileLocalMedia =
    previewFileTarget && localMediaTick >= 0
      ? getLocalAttachmentMediaPreview({ path: previewFileTarget.path })
      : null;
  const previewFileLocalVideoUrl =
    previewFileLocalMedia?.kind === "video" ? previewFileLocalMedia.videoUrl : undefined;
  const previewFileLocalVideoPoster =
    previewFileLocalMedia?.kind === "video" ? previewFileLocalMedia.thumbnailUrl : undefined;
  const canToggleFilePreviewMode = isPreviewFileMarkdown || isPreviewFileHtmlOrSvg;
  const previewFileImageDataUrl = buildImagePreviewDataUrl(filePreview);

  const openForwardForButton = (
    key: string,
    source: ForwardArtifactSource,
    buttonEl: HTMLElement
  ) => {
    if (forwardPopoverState?.key === key) {
      setForwardPopoverState(null);
      return;
    }
    forwardAnchorRef.current = buttonEl;
    setForwardPopoverState({ key, source });
  };

  const handleDownloadPreviewFile = async () => {
    if (!previewFileTarget) return;
    try {
      await downloadWorkspaceOrChatFile(client, {
        path: previewFileTarget.path,
        name: previewFileDisplayName,
        mimeType: previewFileMime,
        sessionId: previewFileTarget.sessionId ?? activeSession.id,
        preview: filePreview
      });
    } catch (err) {
      showToast(err instanceof Error ? err.message : "下载失败");
    }
  };

  const handleCopyPreviewText = async (text: string) => {
    await copyTextToClipboard(text, showToast);
    setPreviewCopied(true);
    if (copiedTimerRef.current !== null) {
      window.clearTimeout(copiedTimerRef.current);
    }
    copiedTimerRef.current = window.setTimeout(() => setPreviewCopied(false), 1500);
  };

  const handleCopyPreviewArtifact = async () => {
    if (!previewArtifact) return;
    await handleCopyPreviewText(previewArtifact.content);
  };

  const handleDownloadPreviewArtifact = () => {
    if (!previewArtifact) return;
    const fileName = buildArtifactExportFileName(previewArtifact);
    const blob = new Blob([previewArtifact.content], { type: "text/plain;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = fileName;
    link.click();
    URL.revokeObjectURL(url);
  };

  const matchedBot =
    activeSession.kind === "bot_dm" && activeSession.botId
      ? botsById.get(activeSession.botId)
      : undefined;
  const matchedProfile =
    activeSessionBotProfile && activeSessionBotProfile.sessionId === activeSession.id
      ? activeSessionBotProfile
      : undefined;

  const dmBotName =
    matchedBot?.name || matchedProfile?.name || activeSession.title || "Bot";
  const dmBotAvatar = matchedBot?.avatar ?? matchedProfile?.avatar;
  const dmBotInstructions = (
    matchedBot?.instructions ??
    matchedProfile?.instructions ??
    ""
  ).trim();

  const participants = activeSession.participants ?? [];
  const existingUserIds = new Set(
    participants.filter((p) => p.type === "user").map((p) => p.id)
  );
  const existingBotIds = new Set(
    participants.filter((p) => p.type === "bot").map((p) => p.id)
  );
  const candidateBots = bots.filter((b) => b.isOwner !== false && !existingBotIds.has(b.id));
  const candidateUsers = orgMembers.filter(
    (m) => m.userId !== currentUser?.id && !existingUserIds.has(m.userId)
  );
  const canShowAdd = candidateBots.length > 0 || candidateUsers.length > 0;
  const canLeaveGroup = isGroupSession && Boolean(currentUser?.id);

  const dmPeerUser = isUserDmSession
    ? participants.find((p) => p.type === "user" && p.id !== currentUser?.id)
    : undefined;
  const dmPeerMember = dmPeerUser ? orgMembersById.get(dmPeerUser.id) : undefined;
  const dmPeerName = dmPeerMember?.displayName || dmPeerUser?.name || activeSession.title;
  const dmPeerAvatar = dmPeerMember?.avatar ?? dmPeerUser?.avatar;

  const liveTicketCount = sessionTickets.filter((t) => !t.ended).length;
  const tabs: Array<{ id: ImRightPanelTab; label: string; count?: number }> = isGroupSession
    ? [
        { id: "details", label: "详情" },
        { id: "tasks", label: "任务", count: liveTicketCount },
        { id: "library", label: "资料库" },
        { id: "members", label: "成员" }
      ]
    : isUserDmSession
      ? [
          { id: "details", label: "详情" },
          { id: "library", label: "资料库" }
        ]
      : [
          { id: "details", label: "详情" },
          { id: "tasks", label: "任务", count: liveTicketCount },
          { id: "library", label: "资料库" }
        ];

  const collapseButton = (
    <button
      type="button"
      data-testid="im-right-panel-collapse-btn"
      aria-label="关闭"
      onClick={toggleRightInspector}
      className="flex h-6 w-6 shrink-0 items-center justify-center rounded-lg text-fg-secondary transition hover:bg-hover hover:text-fg"
    >
      <PanelRightClose className="h-3.5 w-3.5" aria-hidden="true" />
    </button>
  );

  const tabListElement = (
    <div
      role="tablist"
      aria-label="右侧栏栏目"
      className={`flex min-w-0 items-center gap-0.5 rounded-xl bg-hover p-0.5 text-xs ${
        platformBridge.isDesktop ? "w-full" : "flex-1"
      }`}
    >
      {tabs.map((tab) => {
        const selected = activeTab === tab.id;
        return (
          <button
            key={tab.id}
            type="button"
            role="tab"
            aria-selected={selected}
            data-testid={`im-right-tab-${tab.id}`}
            onClick={() => setImRightPanelTab(tab.id)}
            className={`inline-flex min-w-0 flex-auto items-center justify-center gap-1 whitespace-nowrap rounded-lg px-2 py-1 font-medium transition-colors ${
              selected
                ? "bg-elevated text-fg shadow-xs"
                : "text-fg-secondary hover:text-fg"
            }`}
          >
            <span className="shrink-0">{tab.label}</span>
            {tab.count !== undefined && tab.count > 0 && (
              <span
                data-testid={`im-right-tab-${tab.id}-count`}
                className="inline-flex h-4 min-w-4 shrink-0 items-center justify-center rounded-full bg-status-accent-bg px-1 text-[10px] font-medium leading-none tabular-nums text-status-accent-fg"
              >
                {tab.count > 99 ? "99+" : tab.count}
              </span>
            )}
          </button>
        );
      })}
    </div>
  );

  return (
    <aside
      ref={panelRef}
      aria-label="对话右侧栏"
      data-testid="im-right-panel"
      data-im-kind={activeSession.kind}
      data-im-session-id={activeSession.id}
      data-pane-expanded={isExpanded ? "true" : "false"}
      className={
        isExpanded
          ? "flex h-full min-w-0 flex-1 flex-col select-none bg-elevated"
          : `flex h-full shrink-0 flex-col select-none bg-sidebar border-l border-subtle ${
              compact ? "w-[308px] max-w-[85vw]" : "w-[308px]"
            }`
      }
    >
      {/* Header: 展开态隐去页签栏由预览顶栏承接；非展开态桌面端双行分离窗口控制区与页签栏，Web 端单行保持首层即页签导航 */}
      {!isExpanded &&
        (platformBridge.isDesktop ? (
          <div
            data-testid="im-right-panel-header"
            className="flex shrink-0 flex-col gap-1.5 border-b border-subtle px-2.5 pb-2 pt-1.5"
          >
            <div data-tauri-drag-region className="flex h-7 items-center justify-end gap-1.5">
              {collapseButton}
              {showWindowControls && (
                <DesktopWindowControls
                  platformBridge={platformBridge}
                  className="ml-2 border-l border-strong pl-2"
                />
              )}
            </div>
            {tabListElement}
          </div>
        ) : (
          <div
            data-testid="im-right-panel-header"
            data-tauri-drag-region
            className="flex h-11 shrink-0 items-center gap-1.5 border-b border-subtle px-2.5"
          >
            {tabListElement}
            {collapseButton}
          </div>
        ))}

      {/* Body */}
      <div
        className={`min-h-0 flex-1 overflow-y-auto text-xs slim-scroll ${
          isExpanded ? "px-4 py-3" : "px-3 py-3"
        }`}
      >
        {activeTab === "details" && (
          <div data-testid="im-right-panel-details" className="flex min-h-full flex-col gap-3">
            {isGroupSession ? (() => {
              const botCount = participants.filter((p) => p.type === "bot").length;
              const humanCount = participants.filter((p) => p.type === "user").length;
              const ownerPart = activeSession.ownerUserId
                ? participants.find(
                    (p) => p.type === "user" && p.id === activeSession.ownerUserId
                  )
                : undefined;
              const ownerMember = activeSession.ownerUserId
                ? orgMembersById.get(activeSession.ownerUserId)
                : undefined;
              const ownerDisplayName =
                ownerMember?.displayName ||
                ownerPart?.name ||
                (activeSession.ownerUserId && activeSession.ownerUserId === currentUser?.id
                  ? currentUser.displayName
                  : undefined);
              return (
                <>
                  <div className="flex flex-col items-start gap-3 px-1 pt-1 text-left">
                    <GroupAvatarView
                      participants={participants}
                      botsById={botsById}
                      usersById={orgMembersById}
                      size="xl"
                      testId="im-detail-group-avatar"
                    />
                    <div className="w-full space-y-1">
                      <div
                        data-testid="im-detail-name"
                        className="w-full break-words text-base font-semibold leading-snug text-fg"
                      >
                        {activeSession.title || "群聊"}
                      </div>
                      <div
                        data-testid="im-detail-group-summary"
                        className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-fg-secondary"
                      >
                        <span>{participants.length} 位成员</span>
                        <span aria-hidden="true">·</span>
                        <span>{botCount} 个 Bot</span>
                        <span aria-hidden="true">·</span>
                        <span>{humanCount} 位成员</span>
                      </div>
                    </div>
                  </div>
                  <div
                    data-testid="im-detail-group-meta"
                    className="space-y-1.5 border-t border-subtle pt-3"
                  >
                    {ownerDisplayName && (
                      <div className="flex items-center justify-between gap-2 px-1 py-0.5">
                        <span className="text-xs text-fg-secondary">群主</span>
                        <span
                          data-testid="im-detail-group-owner"
                          className="truncate text-xs font-medium text-fg"
                        >
                          {ownerDisplayName}
                          {activeSession.ownerUserId === currentUser?.id ? "（我）" : ""}
                        </span>
                      </div>
                    )}
                    <button
                      type="button"
                      data-testid="im-detail-view-members-btn"
                      onClick={() => {
                        setImRightPanelTab("members");
                        void refreshCloudBotsAndMembers();
                      }}
                      className="flex w-full items-center justify-between gap-2 rounded-lg px-1 py-1 text-left transition hover:bg-hover"
                    >
                      <span className="text-xs text-fg-secondary">群成员</span>
                      <span className="text-xs font-medium text-fg">
                        查看全部（{participants.length}）
                      </span>
                    </button>
                  </div>
                </>
              );
            })() : isUserDmSession ? (
              <div className="flex flex-col items-start gap-3 px-1 pt-1 text-left">
                <ParticipantAvatarView
                  type="user"
                  seed={dmPeerUser?.id || activeSession.id}
                  avatar={dmPeerAvatar}
                  name={dmPeerName}
                  size="xl"
                  className={activeSession.readOnly ? "opacity-60 grayscale" : undefined}
                  testId="im-detail-user-avatar"
                />
                <div className="flex w-full flex-wrap items-center gap-2">
                  <div
                    data-testid="im-detail-name"
                    className="min-w-0 break-words text-base font-semibold leading-snug text-fg"
                  >
                    {dmPeerName}
                  </div>
                  {activeSession.readOnly && (
                    <span
                      data-testid="im-detail-disabled-badge"
                      className="inline-flex shrink-0 items-center rounded bg-status-neutral-bg px-1.5 py-0.5 text-[10px] font-medium leading-none text-fg-muted"
                    >
                      已停用
                    </span>
                  )}
                </div>
                {activeSession.readOnly && (
                  <p
                    data-testid="im-detail-readonly-note"
                    className="text-[11px] leading-relaxed text-fg-muted"
                  >
                    该成员账号已停用，当前会话仅保留只读历史记录。
                  </p>
                )}
              </div>
            ) : (
              <div className="flex flex-col items-start gap-3 px-1 pt-1 text-left">
                <BotAvatarView
                  avatar={dmBotAvatar}
                  name={dmBotName}
                  size="xl"
                  testId="im-detail-bot-avatar"
                />
                <div className="w-full space-y-1.5">
                  <div
                    data-testid="im-detail-name"
                    className="w-full break-words text-base font-semibold leading-snug text-fg"
                  >
                    {dmBotName}
                  </div>
                  {dmBotInstructions && (
                    <p
                      data-testid="im-detail-instructions"
                      className="w-full whitespace-pre-wrap break-words text-left text-xs leading-relaxed text-fg-secondary"
                    >
                      {dmBotInstructions}
                    </p>
                  )}
                </div>
              </div>
            )}
            {!(isUserDmSession && activeSession.readOnly) && (
            <div className="space-y-2 border-t border-subtle pt-3">
              <div className="flex items-center justify-between gap-3 px-1 py-1">
                <span className="text-xs font-medium text-fg">免打扰</span>
                <Switch
                  checked={Boolean(activeSession.isMuted)}
                  onCheckedChange={() => void toggleSessionMute(activeSession.id)}
                  aria-label="免打扰"
                  data-testid="im-detail-mute-toggle"
                />
              </div>
              {activeSession.kind === "bot_dm" &&
                matchedBot &&
                matchedBot.isOwner !== false && (() => {
                  const githubConn = cloudConnections.find((c) => c.id === "github");
                  const githubConnected = Boolean(githubConn?.connected);
                  const githubExpired = githubConn?.status === "expired";
                  const allowConnections = matchedBot.allowOwnerConnections !== false;
                  return (
                    <div
                      data-testid="im-detail-bot-connections"
                      className="flex items-center justify-between gap-3 px-1 py-1"
                    >
                      <div className="min-w-0 flex-1">
                        <div className="text-xs font-medium text-fg">共享 GitHub 连接</div>
                        <div
                          data-testid="im-detail-bot-github-status"
                          className="mt-0.5 flex items-center gap-1.5 truncate text-[11px] text-fg-secondary"
                        >
                          <span className="truncate">
                            {githubConnected
                              ? githubConn?.accountLabel || "已连接"
                              : githubExpired
                                ? "授权已失效"
                                : "未连接"}
                          </span>
                          {!githubConnected && (
                            <button
                              type="button"
                              data-testid="im-detail-connect-github-btn"
                              onClick={() => openSettings("mcp")}
                              className="shrink-0 text-[11px] font-medium text-accent hover:underline"
                            >
                              {githubExpired ? "重新连接" : "去连接"}
                            </button>
                          )}
                        </div>
                      </div>
                      <Switch
                        checked={githubConnected ? allowConnections : false}
                        disabled={updatingBotConnections || !githubConnected}
                        aria-label="共享 GitHub 连接"
                        data-testid="im-detail-bot-allow-connections-toggle"
                        onCheckedChange={(checked) => {
                          if (updatingBotConnections || !githubConnected) return;
                          setUpdatingBotConnections(true);
                          void updateCloudBot({
                            botId: matchedBot.id,
                            allowOwnerConnections: checked
                          })
                            .then(() => {
                              showToast(
                                checked ? "已开启该 Bot 共享 GitHub 连接" : "已关闭该 Bot 共享 GitHub 连接"
                              );
                            })
                            .catch((err) => {
                              showToast(
                                err instanceof Error ? err.message : "更新连接共享设置失败"
                              );
                            })
                            .finally(() => {
                              setUpdatingBotConnections(false);
                            });
                        }}
                      />
                    </div>
                  );
                })()}
              {activeSession.kind === "bot_dm" && matchedBot && matchedBot.isOwner !== false && (
                <div
                  data-testid="im-detail-bot-owner-actions"
                  className="flex items-center gap-2 border-t border-subtle pt-3"
                >
                  <button
                    type="button"
                    data-testid="im-detail-customize-bot-btn"
                    onClick={() => useHarnessStore.getState().openCustomizeForBot(matchedBot.id)}
                    className="flex-1 rounded-xl border border-subtle bg-elevated px-3 py-1.5 text-xs font-medium text-fg transition hover:bg-hover"
                  >
                    编辑 Bot
                  </button>
                  <button
                    type="button"
                    data-testid="im-detail-delete-bot-btn"
                    onClick={() => {
                      if (typeof window !== "undefined" && !window.confirm(`确认删除 Bot「${matchedBot.name}」？`)) {
                        return;
                      }
                      void useHarnessStore.getState().deleteCloudBot(matchedBot.id).catch((err) => {
                        showToast(err instanceof Error ? err.message : "删除 Bot 失败");
                      });
                    }}
                    className="rounded-xl border border-subtle bg-elevated px-3 py-1.5 text-xs font-medium text-danger transition hover:bg-danger/10"
                  >
                    删除
                  </button>
                </div>
              )}
            </div>
            )}
            {isGroupSession && canLeaveGroup && (() => {
              const isGroupOwner = Boolean(
                currentUser?.id &&
                  activeSession.ownerUserId &&
                  activeSession.ownerUserId === currentUser.id
              );
              return (
                <div className="mt-auto border-t border-subtle pt-3">
                  <button
                    type="button"
                    data-testid="im-detail-leave-group-btn"
                    onClick={() => {
                      setMoreMenuOpen(false);
                      setConfirmError(null);
                      if (isGroupOwner) {
                        setConfirmTarget({
                          kind: "disband",
                          sessionId: activeSession.id,
                          groupTitle: activeSession.title || "当前群聊"
                        });
                      } else {
                        const uid = currentUser?.id;
                        if (!uid) return;
                        setConfirmTarget({
                          kind: "leave",
                          sessionId: activeSession.id,
                          userId: uid,
                          groupTitle: activeSession.title || "当前群聊"
                        });
                      }
                    }}
                    className="w-full rounded-xl border border-subtle bg-elevated px-3 py-2 text-center text-xs font-medium text-danger transition hover:bg-danger/10"
                  >
                    {isGroupOwner ? "解散群聊" : "退出群聊"}
                  </button>
                </div>
              );
            })()}
          </div>
        )}

        {activeTab === "tasks" && <BotTasksPanel />}

        {activeTab === "library" && (
          <div
            data-testid="im-right-panel-library"
            className={
              previewArtifact || previewFileTarget
                ? "flex h-full min-h-0 flex-col"
                : undefined
            }
          >
            {previewArtifact ? (
              <div
                data-testid="im-library-artifact-preview"
                className="flex min-h-0 flex-1 flex-col gap-2"
              >
                <div
                  data-tauri-drag-region={isExpanded ? true : undefined}
                  className={`flex shrink-0 items-center gap-1 border-b border-subtle ${
                    isExpanded ? "h-9 pb-2" : "pb-2"
                  }`}
                >
                  <ExpandedPaneLeftSidebarButton pane="im-library" />
                  <button
                    type="button"
                    data-testid="im-library-preview-back-btn"
                    aria-label="返回资料库"
                    onClick={() => openImLibraryArtifact(null)}
                    className="flex h-6 w-6 shrink-0 items-center justify-center rounded-lg text-fg-secondary transition hover:bg-hover hover:text-fg"
                  >
                    <ArrowLeft className="h-3.5 w-3.5" aria-hidden="true" />
                  </button>
                  <span
                    data-testid="im-library-preview-title"
                    title={previewArtifact.title}
                    className="min-w-0 flex-1 truncate text-xs font-medium text-fg"
                  >
                    {previewArtifact.title}
                  </span>
                  {canTogglePreviewCode && (
                    <div className="flex shrink-0 items-center rounded-lg bg-hover p-0.5 text-[11px]">
                      <button
                        type="button"
                        aria-label="预览"
                        aria-pressed={previewTab === "preview"}
                        onClick={() => setPreviewTab("preview")}
                        className={`rounded-md px-1.5 py-0.5 transition ${
                          previewTab === "preview"
                            ? "bg-elevated text-fg"
                            : "text-fg-secondary hover:text-fg"
                        }`}
                      >
                        <Eye className="h-3 w-3" aria-hidden="true" />
                      </button>
                      <button
                        type="button"
                        aria-label="源码"
                        aria-pressed={previewTab === "code"}
                        onClick={() => setPreviewTab("code")}
                        className={`rounded-md px-1.5 py-0.5 transition ${
                          previewTab === "code"
                            ? "bg-elevated text-fg"
                            : "text-fg-secondary hover:text-fg"
                        }`}
                      >
                        <Code className="h-3 w-3" aria-hidden="true" />
                      </button>
                    </div>
                  )}
                  <button
                    type="button"
                    aria-label="复制内容"
                    onClick={() => void handleCopyPreviewArtifact()}
                    className="flex h-6 w-6 shrink-0 items-center justify-center rounded-lg text-fg-secondary transition hover:bg-hover hover:text-fg"
                  >
                    {previewCopied ? (
                      <Check className="h-3.5 w-3.5" aria-hidden="true" />
                    ) : (
                      <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                    )}
                  </button>
                  <button
                    type="button"
                    aria-label="导出"
                    onClick={handleDownloadPreviewArtifact}
                    className="flex h-6 w-6 shrink-0 items-center justify-center rounded-lg text-fg-secondary transition hover:bg-hover hover:text-fg"
                  >
                    <Download className="h-3.5 w-3.5" aria-hidden="true" />
                  </button>
                  <button
                    type="button"
                    data-testid="im-library-preview-forward-btn"
                    aria-label="转发"
                    title="转发"
                    onClick={(e) =>
                      openForwardForButton(
                        `preview-artifact:${previewArtifact.artifactId}`,
                        {
                          kind: "artifact",
                          artifact: previewArtifact,
                          sourceSessionId: activeSession.id
                        },
                        e.currentTarget
                      )
                    }
                    className="flex h-6 w-6 shrink-0 items-center justify-center rounded-lg text-fg-secondary transition hover:bg-hover hover:text-fg"
                  >
                    <Forward className="h-3.5 w-3.5" aria-hidden="true" />
                  </button>
                  <PaneExpandToggleButton pane="im-library" />
                  <ExpandedPaneWindowControls pane="im-library" />
                </div>

                <div
                  data-testid="im-library-artifact-preview-body"
                  className="slim-scroll flex min-h-0 flex-1 flex-col overflow-auto"
                >
                  {canTogglePreviewCode && previewTab === "code" ? (
                    <pre className="font-code whitespace-pre-wrap break-words text-xs leading-relaxed text-fg">
                      {renderHighlightedPlainText(
                        previewArtifact.content,
                        activeSearchHighlightQuery,
                        "im-artifact-code"
                      )}
                    </pre>
                  ) : previewArtifact.kind === "html" || previewArtifact.kind === "svg" ? (
                    <iframe
                      title={previewArtifact.title}
                      sandbox="allow-scripts"
                      srcDoc={enhanceArtifactSrcDoc(
                        previewArtifact.content,
                        previewArtifact.kind,
                        theme
                      )}
                      className="min-h-[360px] w-full flex-1 rounded-lg border border-subtle bg-canvas"
                      style={{ colorScheme: theme }}
                    />
                  ) : previewArtifact.kind === "code" ||
                    previewArtifact.kind === "json" ||
                    previewArtifact.kind === "react" ||
                    previewArtifact.kind === "chart" ? (
                    <CodeBlock
                      code={previewArtifact.content}
                      language={
                        previewArtifact.language ||
                        (previewArtifact.kind === "react"
                          ? "tsx"
                          : previewArtifact.kind === "chart"
                            ? "json"
                            : previewArtifact.kind)
                      }
                      highlightQuery={activeSearchHighlightQuery}
                    />
                  ) : (
                    <article className="font-editorial min-w-0 break-words leading-6 text-fg text-artifact-prose">
                      <MarkdownContent
                        content={previewArtifact.content}
                        highlightQuery={activeSearchHighlightQuery}
                      />
                    </article>
                  )}
                </div>
              </div>
            ) : previewFileTarget ? (
              <div
                data-testid="im-library-file-preview"
                data-preview-kind={
                  fileLoading
                    ? "loading"
                    : fileError
                      ? "error"
                      : (filePreview?.kind ?? "unknown")
                }
                className="flex min-h-0 flex-1 flex-col gap-2"
              >
                <div
                  data-tauri-drag-region={isExpanded ? true : undefined}
                  className={`flex shrink-0 items-center gap-1 border-b border-subtle ${
                    isExpanded ? "h-9 pb-2" : "pb-2"
                  }`}
                >
                  <ExpandedPaneLeftSidebarButton pane="im-library" />
                  <button
                    type="button"
                    data-testid="im-library-preview-back-btn"
                    aria-label="返回资料库"
                    onClick={() => openImLibraryFile(null)}
                    className="flex h-6 w-6 shrink-0 items-center justify-center rounded-lg text-fg-secondary transition hover:bg-hover hover:text-fg"
                  >
                    <ArrowLeft className="h-3.5 w-3.5" aria-hidden="true" />
                  </button>
                  <span
                    data-testid="im-library-preview-title"
                    title={previewFileDisplayName}
                    className="min-w-0 flex-1 truncate text-xs font-medium text-fg"
                  >
                    {previewFileDisplayName}
                  </span>
                  {canToggleFilePreviewMode && (
                    <div className="flex shrink-0 items-center rounded-lg bg-hover p-0.5 text-[11px]">
                      <button
                        type="button"
                        aria-label="预览"
                        aria-pressed={fileViewMode === "preview"}
                        onClick={() => setFileViewMode("preview")}
                        className={`rounded-md px-1.5 py-0.5 transition ${
                          fileViewMode === "preview"
                            ? "bg-elevated text-fg"
                            : "text-fg-secondary hover:text-fg"
                        }`}
                      >
                        <Eye className="h-3 w-3" aria-hidden="true" />
                      </button>
                      <button
                        type="button"
                        aria-label="源码"
                        aria-pressed={fileViewMode === "code"}
                        onClick={() => setFileViewMode("code")}
                        className={`rounded-md px-1.5 py-0.5 transition ${
                          fileViewMode === "code"
                            ? "bg-elevated text-fg"
                            : "text-fg-secondary hover:text-fg"
                        }`}
                      >
                        <Code className="h-3 w-3" aria-hidden="true" />
                      </button>
                    </div>
                  )}
                  {filePreview?.kind === "text" && typeof filePreview.textContent === "string" && (
                    <button
                      type="button"
                      aria-label="复制内容"
                      onClick={() => void handleCopyPreviewText(filePreview.textContent ?? "")}
                      className="flex h-6 w-6 shrink-0 items-center justify-center rounded-lg text-fg-secondary transition hover:bg-hover hover:text-fg"
                    >
                      {previewCopied ? (
                        <Check className="h-3.5 w-3.5" aria-hidden="true" />
                      ) : (
                        <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                      )}
                    </button>
                  )}
                  <button
                    type="button"
                    aria-label="下载"
                    title="下载"
                    onClick={() => void handleDownloadPreviewFile()}
                    className="flex h-6 w-6 shrink-0 items-center justify-center rounded-lg text-fg-secondary transition hover:bg-hover hover:text-fg"
                  >
                    <Download className="h-3.5 w-3.5" aria-hidden="true" />
                  </button>
                  <button
                    type="button"
                    data-testid="im-library-preview-forward-btn"
                    aria-label="转发"
                    title="转发"
                    onClick={(e) =>
                      openForwardForButton(
                        `preview-file:${previewFileTarget.path}`,
                        {
                          kind: "file",
                          path: previewFileTarget.path,
                          name: previewFileDisplayName,
                          mimeType: previewFileMime,
                          sizeBytes: filePreview?.sizeBytes ?? previewFileTarget.sizeBytes,
                          sessionId: previewFileTarget.sessionId ?? activeSession.id
                        },
                        e.currentTarget
                      )
                    }
                    className="flex h-6 w-6 shrink-0 items-center justify-center rounded-lg text-fg-secondary transition hover:bg-hover hover:text-fg"
                  >
                    <Forward className="h-3.5 w-3.5" aria-hidden="true" />
                  </button>
                  <PaneExpandToggleButton pane="im-library" />
                  <ExpandedPaneWindowControls pane="im-library" />
                </div>

                <div
                  data-testid="im-library-file-preview-body"
                  className="slim-scroll flex min-h-0 flex-1 flex-col overflow-auto"
                >
                  {previewFileLocalVideoUrl ? (
                    <div
                      data-testid="file-preview-video-container"
                      className={`flex items-center justify-center overflow-hidden rounded-lg border border-subtle bg-canvas p-2 ${
                        isExpanded ? "min-h-[200px] flex-1" : "min-h-[160px]"
                      }`}
                    >
                      <video
                        data-testid="file-preview-video"
                        src={previewFileLocalVideoUrl}
                        poster={previewFileLocalVideoPoster}
                        controls
                        preload="metadata"
                        className={`max-w-full rounded ${
                          isExpanded ? "max-h-full" : "max-h-[420px]"
                        }`}
                      />
                    </div>
                  ) : fileLoading ? (
                    <div className="flex min-h-[160px] flex-col items-center justify-center gap-2 text-fg-secondary">
                      <Loader2 className="h-4 w-4 animate-spin text-accent" aria-hidden="true" />
                      <span>加载中...</span>
                    </div>
                  ) : fileError ? (
                    <div className="flex min-h-[160px] flex-col items-center justify-center gap-2.5 px-3 py-6 text-center">
                      <AlertCircle className="h-5 w-5 text-danger" aria-hidden="true" />
                      <span className="break-words text-xs text-fg-secondary">{fileError}</span>
                      <button
                        type="button"
                        onClick={() =>
                          setFileReloadState((prev) => ({
                            key: previewFileTarget.path,
                            nonce: prev && prev.key === previewFileTarget.path ? prev.nonce + 1 : 1
                          }))
                        }
                        className="inline-flex items-center gap-1 rounded-lg border border-subtle bg-elevated px-2.5 py-1 text-xs text-fg hover:bg-hover"
                      >
                        <RotateCcw className="h-3 w-3" aria-hidden="true" />
                        <span>重试</span>
                      </button>
                    </div>
                  ) : filePreview?.kind === "image" ? (
                    previewFileImageDataUrl && !fileImgFailed ? (
                      <div
                        className={`flex items-center justify-center overflow-auto rounded-lg border border-subtle bg-canvas p-2 ${
                          isExpanded ? "min-h-[200px] flex-1" : "min-h-[160px]"
                        }`}
                      >
                        <img
                          src={previewFileImageDataUrl}
                          alt={previewFileDisplayName}
                          onError={() => setFileImgFailed(true)}
                          className={`max-w-full rounded object-contain ${
                            isExpanded ? "max-h-full" : "max-h-[420px]"
                          }`}
                        />
                      </div>
                    ) : (
                      <div className="flex min-h-[160px] flex-col items-center justify-center gap-1.5 px-3 py-6 text-center text-fg-secondary">
                        <AlertCircle className="h-5 w-5 text-fg-muted" aria-hidden="true" />
                        <span>暂不支持预览</span>
                      </div>
                    )
                  ) : filePreview?.kind === "spreadsheet" && filePreview.spreadsheet ? (
                    <SpreadsheetPreview
                      data={filePreview.spreadsheet}
                      onCopySheet={(tsv, sheetName) =>
                        copyTextToClipboard(tsv, showToast, `已复制工作表「${sheetName}」`)
                      }
                      onCopyCell={(value, cellRef) =>
                        copyTextToClipboard(value, showToast, `已复制单元格 ${cellRef}`)
                      }
                      className={isExpanded ? "min-h-[280px] flex-1" : "min-h-[260px] flex-1"}
                    />
                  ) : filePreview?.kind === "text" ? (
                    isPreviewFileHtmlOrSvg && fileViewMode === "preview" ? (
                      <iframe
                        title={previewFileDisplayName}
                        sandbox="allow-scripts"
                        srcDoc={enhanceArtifactSrcDoc(
                          filePreview.textContent ?? "",
                          previewFileDisplayName.toLowerCase().endsWith(".svg") ? "svg" : "html",
                          theme
                        )}
                        className="min-h-[360px] w-full flex-1 rounded-lg border border-subtle bg-canvas"
                        style={{ colorScheme: theme }}
                      />
                    ) : isPreviewFileMarkdown && fileViewMode === "preview" ? (
                      <article className="font-editorial min-w-0 break-words leading-6 text-fg text-artifact-prose">
                        <MarkdownContent
                          content={filePreview.textContent ?? ""}
                          highlightQuery={activeSearchHighlightQuery}
                        />
                      </article>
                    ) : (
                      <pre className="font-code whitespace-pre-wrap break-words text-xs leading-relaxed text-fg">
                        {renderHighlightedPlainText(
                          filePreview.textContent ?? "",
                          activeSearchHighlightQuery,
                          "im-file-code"
                        )}
                      </pre>
                    )
                  ) : (
                    <div className="flex min-h-[160px] flex-col items-center justify-center gap-1.5 px-3 py-6 text-center text-fg-secondary">
                      <FileTypeIcon name={previewFileDisplayName} mimeType={previewFileMime} className="h-6 w-6" />
                      <span className="font-medium text-fg">暂不支持预览</span>
                      {filePreview?.reason && (
                        <span className="text-[11px] text-fg-muted">{filePreview.reason}</span>
                      )}
                    </div>
                  )}
                </div>
              </div>
            ) : libraryItems.length === 0 ? (
              <div
                data-testid="im-library-list"
                className="flex min-h-[160px] flex-col items-center justify-center px-3 py-8 text-center text-xs text-fg-muted"
              >
                <span data-testid="im-library-empty">暂无文件</span>
              </div>
            ) : (
              <div data-testid="im-library-list" className="space-y-0.5">
                {libraryItems.map((item) => (
                  <div
                    key={item.key}
                    className="group/lib flex items-center gap-1 rounded-lg pr-1 transition hover:bg-hover"
                  >
                    <button
                      type="button"
                      data-testid="im-library-item"
                      data-library-category={item.category}
                      title={item.tooltip ?? item.title}
                      onClick={item.onOpen}
                      className="flex min-w-0 flex-1 items-center gap-2 rounded-lg px-2 py-1.5 text-left"
                    >
                      <FileTypeIcon name={item.iconName} mimeType={item.mimeType} />
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-xs font-medium text-fg">
                          {item.title}
                        </span>
                        {item.subtitle && (
                          <span className="mt-0.5 block truncate font-code text-[10.5px] text-fg-muted">
                            {item.subtitle}
                          </span>
                        )}
                      </span>
                    </button>
                    <button
                      type="button"
                      data-testid="im-library-item-forward-btn"
                      aria-label="转发"
                      title="转发"
                      onClick={(e) => {
                        e.stopPropagation();
                        openForwardForButton(item.key, item.forwardSource, e.currentTarget);
                      }}
                      className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-fg-muted opacity-0 transition hover:bg-elevated hover:text-fg group-hover/lib:opacity-100 focus:opacity-100"
                    >
                      <Forward className="h-3.5 w-3.5" aria-hidden="true" />
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}

        {activeTab === "members" && isGroupSession && (() => {
          const botParticipants = participants.filter((p) => p.type === "bot");
          const humanParticipants = participants.filter((p) => p.type === "user");
          const renderMemberRow = (part: (typeof participants)[number]) => {
            const liveBot = part.type === "bot" ? botsById.get(part.id) : undefined;
            const liveUser = part.type === "user" ? orgMembersById.get(part.id) : undefined;
            const partName = liveBot?.name || liveUser?.displayName || part.name;
            const partAvatar =
              part.type === "bot"
                ? (liveBot?.avatar ?? part.avatar)
                : (liveUser?.avatar ?? part.avatar);
            const botDesc =
              part.type === "bot"
                ? liveBot?.instructions?.trim().replace(/\s+/g, " ") || undefined
                : undefined;
            const isOwner = Boolean(
              part.type === "user" && activeSession.ownerUserId && part.id === activeSession.ownerUserId
            );
            const isSelf = Boolean(
              part.type === "user" && currentUser?.id && part.id === currentUser.id
            );
            const rowKey = `${part.type}:${part.id}`;
            const menuOpen = memberActionKey === rowKey;
            return (
              <div
                key={rowKey}
                data-testid={`group-member-row-${part.type}-${part.id}`}
                className="group relative flex items-center gap-2 rounded-lg px-2 py-1.5 text-fg hover:bg-hover"
              >
                <ParticipantAvatarView
                  type={part.type}
                  seed={part.type === "user" ? part.id : undefined}
                  avatar={partAvatar}
                  name={partName}
                  size="sm"
                  className={botDesc ? "mt-0.5 self-start" : undefined}
                />
                <div className="min-w-0 flex-1">
                  <div className="flex min-w-0 items-center gap-1.5">
                    <span className="truncate">{partName}</span>
                    {part.type === "bot" && (
                      <BotIdentityTag testId={`group-member-bot-badge-${part.id}`} />
                    )}
                    {isOwner && (
                      <span
                        data-testid={`group-member-owner-badge-${part.id}`}
                        className="inline-flex shrink-0 items-center rounded bg-accent-soft px-1 py-0.5 text-[10px] font-medium leading-none text-status-accent-fg"
                      >
                        群主
                      </span>
                    )}
                    {isSelf && (
                      <span
                        data-testid={`group-member-self-badge-${part.id}`}
                        className="inline-flex shrink-0 items-center rounded bg-status-neutral-bg px-1 py-0.5 text-[10px] font-medium leading-none text-fg-secondary"
                      >
                        我
                      </span>
                    )}
                  </div>
                  {botDesc && (
                    <div className="mt-0.5 truncate text-[11px] text-fg-muted">
                      {botDesc}
                    </div>
                  )}
                </div>
                {part.canRemove && (
                  <div className="relative shrink-0" data-im-member-menu-root>
                    <button
                      type="button"
                      data-testid={`group-member-actions-btn-${part.type}-${part.id}`}
                      aria-label={`成员操作：${partName}`}
                      aria-expanded={menuOpen}
                      onClick={() => {
                        setMoreMenuOpen(false);
                        setMemberActionKey(menuOpen ? null : rowKey);
                      }}
                      className={`rounded-md p-1 text-fg-muted transition hover:bg-elevated hover:text-fg ${
                        menuOpen
                          ? "opacity-100"
                          : "opacity-0 group-hover:opacity-100 focus:opacity-100"
                      }`}
                    >
                      <MoreHorizontal className="h-3.5 w-3.5" aria-hidden="true" />
                    </button>
                    {menuOpen && (
                      <div
                        role="menu"
                        aria-label={`成员操作菜单：${partName}`}
                        className="absolute right-0 top-7 z-30 min-w-[96px] rounded-xl border border-strong bg-elevated p-1 shadow-popover"
                      >
                        <button
                          type="button"
                          role="menuitem"
                          data-testid={`group-remove-member-${part.type}-${part.id}`}
                          onClick={() => {
                            setMemberActionKey(null);
                            setConfirmError(null);
                            setConfirmTarget({
                              kind: "remove",
                              sessionId: activeSession.id,
                              participantType: part.type,
                              participantId: part.id,
                              participantName: partName
                            });
                          }}
                          className="flex w-full items-center rounded-lg px-2.5 py-1.5 text-left text-xs text-danger hover:bg-hover"
                        >
                          请出
                        </button>
                      </div>
                    )}
                  </div>
                )}
              </div>
            );
          };
          return (
          <div
            data-testid="im-right-panel-members"
            className="flex min-h-full flex-col justify-between gap-3"
          >
            <div className="space-y-3">
              {botParticipants.length > 0 && (
                <div data-testid="group-members-bots-section" className="space-y-1">
                  <div className="px-2 text-[11px] font-medium text-fg-muted">
                    Bot（{botParticipants.length}）
                  </div>
                  {botParticipants.map(renderMemberRow)}
                </div>
              )}
              {humanParticipants.length > 0 && (
                <div data-testid="group-members-users-section" className="space-y-1">
                  <div className="px-2 text-[11px] font-medium text-fg-muted">
                    成员（{humanParticipants.length}）
                  </div>
                  {humanParticipants.map(renderMemberRow)}
                </div>
              )}
            </div>

            {(canShowAdd || canLeaveGroup) && (
              <div className="mt-auto space-y-2 border-t border-subtle pt-2.5">
                {addMemberOpen && canShowAdd && (
                  <div
                    data-testid="group-members-add-list"
                    className="max-h-44 space-y-1 overflow-y-auto rounded-xl border border-subtle bg-elevated p-1.5 slim-scroll"
                  >
                    <div className="flex items-center justify-between px-1.5 py-0.5 text-[11px] font-medium text-fg-secondary">
                      <span>选择要添加的成员</span>
                      <button
                        type="button"
                        aria-label="收起候选成员列表"
                        onClick={() => setAddMemberOpen(false)}
                        className="rounded p-0.5 text-fg-muted hover:bg-hover hover:text-fg"
                      >
                        <X className="h-3 w-3" aria-hidden="true" />
                      </button>
                    </div>
                    {candidateBots.map((b) => (
                      <button
                        key={`add-bot-${b.id}`}
                        type="button"
                        data-testid={`group-add-bot-${b.id}`}
                        onClick={() => {
                          setAddMemberOpen(false);
                          void updateCloudGroupParticipants({
                            sessionId: activeSession.id,
                            addBotIds: [b.id]
                          });
                        }}
                        className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-fg hover:bg-hover"
                      >
                        <BotAvatarView avatar={b.avatar} name={b.name} size="sm" />
                        <span className="min-w-0 flex-1 truncate">{b.name}</span>
                        <BotIdentityTag />
                      </button>
                    ))}
                    {candidateUsers.map((m) => (
                      <button
                        key={`add-user-${m.userId}`}
                        type="button"
                        data-testid={`group-add-user-${m.userId}`}
                        onClick={() => {
                          setAddMemberOpen(false);
                          void updateCloudGroupParticipants({
                            sessionId: activeSession.id,
                            addUserIds: [m.userId]
                          });
                        }}
                        className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-fg hover:bg-hover"
                      >
                        <ParticipantAvatarView
                          type="user"
                          seed={m.userId}
                          avatar={m.avatar}
                          name={m.displayName}
                          size="sm"
                        />
                        <span className="truncate">{m.displayName}</span>
                      </button>
                    ))}
                  </div>
                )}

                <div className="flex items-center gap-1.5">
                  {canShowAdd && (
                    <button
                      type="button"
                      data-testid="group-members-add-toggle-btn"
                      onClick={() => {
                        const nextOpen = !addMemberOpen;
                        setMemberActionKey(null);
                        setMoreMenuOpen(false);
                        setAddMemberOpen(nextOpen);
                        if (nextOpen) {
                          void refreshCloudBotsAndMembers();
                        }
                      }}
                      className="flex flex-1 items-center justify-center gap-1.5 rounded-xl border border-subtle bg-elevated px-3 py-1.5 text-xs font-medium text-fg transition hover:bg-hover"
                    >
                      <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                      <span>添加成员</span>
                    </button>
                  )}

                  {canLeaveGroup && (() => {
                    const isGroupOwner = Boolean(
                      currentUser?.id && activeSession.ownerUserId && activeSession.ownerUserId === currentUser.id
                    );
                    if (isGroupOwner) {
                      return (
                        <button
                          type="button"
                          data-testid="group-leave-btn"
                          onClick={() => {
                            setMoreMenuOpen(false);
                            setConfirmError(null);
                            setConfirmTarget({
                              kind: "disband",
                              sessionId: activeSession.id,
                              groupTitle: activeSession.title || "当前群聊"
                            });
                          }}
                          className="ml-auto shrink-0 rounded-xl border border-subtle bg-elevated px-3 py-1.5 text-xs font-medium text-danger transition hover:bg-danger/10"
                        >
                          解散群聊
                        </button>
                      );
                    }
                    return (
                      <button
                        type="button"
                        data-testid="group-leave-btn"
                        onClick={() => {
                          const uid = currentUser?.id;
                          if (!uid) return;
                          setMoreMenuOpen(false);
                          setConfirmError(null);
                          setConfirmTarget({
                            kind: "leave",
                            sessionId: activeSession.id,
                            userId: uid,
                            groupTitle: activeSession.title || "当前群聊"
                          });
                        }}
                        className="ml-auto shrink-0 rounded-xl border border-subtle bg-elevated px-3 py-1.5 text-xs font-medium text-danger transition hover:bg-danger/10"
                      >
                        退出群聊
                      </button>
                    );
                  })()}
                </div>
              </div>
            )}
          </div>
          );
        })()}
      </div>

      {confirmTarget && (
        <ModalBackdrop
          title={
            confirmTarget.kind === "remove"
              ? "请出成员"
              : confirmTarget.kind === "disband"
                ? "解散群聊"
                : "退出群聊"
          }
          maxWidthClass="max-w-sm"
          onClose={() => {
            if (confirmSubmitting) return;
            setConfirmTarget(null);
            setConfirmError(null);
          }}
        >
          <div data-testid="group-member-confirm-dialog" className="space-y-4">
            <p className="leading-relaxed text-fg-secondary">
              {confirmTarget.kind === "remove" ? (
                <>
                  确定将「<strong className="text-fg">{confirmTarget.participantName}</strong>」请出当前群聊吗？
                </>
              ) : confirmTarget.kind === "disband" ? (
                <>
                  确定要解散群聊「<strong className="text-fg">{confirmTarget.groupTitle}</strong>」吗？解散后群聊将被移除。
                </>
              ) : (
                <>
                  确定要退出群聊「<strong className="text-fg">{confirmTarget.groupTitle}</strong>」吗？
                </>
              )}
            </p>
            {confirmError && (
              <p role="alert" className="text-xs text-danger">
                {confirmError}
              </p>
            )}
            <div className="flex justify-end gap-2">
              <Button
                variant="ghost"
                size="sm"
                data-testid="group-member-confirm-cancel-btn"
                disabled={confirmSubmitting}
                onClick={() => {
                  setConfirmTarget(null);
                  setConfirmError(null);
                }}
              >
                取消
              </Button>
              <Button
                variant="dangerSolid"
                size="sm"
                autoFocus
                data-testid="group-member-confirm-submit-btn"
                loading={confirmSubmitting}
                onClick={() => {
                  if (confirmSubmitting) return;
                  const target = confirmTarget;
                  setConfirmSubmitting(true);
                  setConfirmError(null);
                  void (async () => {
                    try {
                      if (target.kind === "disband") {
                        await useHarnessStore.getState().deleteSession(target.sessionId);
                      } else {
                        await updateCloudGroupParticipants({
                          sessionId: target.sessionId,
                          removeParticipant:
                            target.kind === "remove"
                              ? { type: target.participantType, id: target.participantId }
                              : { type: "user", id: target.userId }
                        });
                      }
                      setConfirmTarget(null);
                    } catch (err) {
                      setConfirmError(
                        err instanceof Error
                          ? err.message
                          : target.kind === "remove"
                            ? "请出成员失败，请稍后重试。"
                            : target.kind === "disband"
                              ? "解散群聊失败，请稍后重试。"
                              : "退出群聊失败，请稍后重试。"
                      );
                    } finally {
                      setConfirmSubmitting(false);
                    }
                  })();
                }}
              >
                {confirmSubmitting
                  ? "处理中..."
                  : confirmTarget.kind === "remove"
                    ? "确认请出"
                    : confirmTarget.kind === "disband"
                      ? "确认解散"
                      : "确认退出"}
              </Button>
            </div>
          </div>
        </ModalBackdrop>
      )}
      <ForwardArtifactPopover
        open={Boolean(forwardPopoverState)}
        anchorRef={forwardAnchorRef}
        source={forwardPopoverState?.source ?? null}
        onClose={() => setForwardPopoverState(null)}
      />
    </aside>
  );
};
