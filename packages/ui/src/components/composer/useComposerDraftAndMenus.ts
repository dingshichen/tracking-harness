import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useAui } from "@assistant-ui/react";
import {
  BUILTIN_SLASH_COMMAND_NAMES,
  filterCloudAllowedMcpServers,
  MENTION_ALL_NAME,
  type AttachmentRef,
  type BotSummary,
  type HarnessSettings,
  type OrgDirectoryMember,
  type PermissionMode,
  type SessionSummary,
  type SkillSummary,
  type WorkspaceTreeNode
} from "@tracking-harness/protocol";
import {
  useHarnessStore,
  type SettingsSection
} from "../../store/useHarnessStore.js";
import { formatPermissionModeLabel } from "../../utils/labels.js";
import {
  extractDirectoryPathSet,
  findActiveAtTrigger,
  parseComposerInlineSegments
} from "./composer-inline-tokens.js";
import type { InlineComposerEditorHandle } from "./InlineComposerEditor.js";
import {
  computePlusMenuPosition,
  computePlusSubMenuPosition,
  flattenTreePaths,
  PLUS_ITEMS,
  rankFileMentionPaths,
  SLASH_COMMANDS,
  type AtCandidateItem,
  type MenuRectLike,
  type PlusItem,
  type PlusSubMenuItem,
  type SlashPaletteItem
} from "./composer-command-utils.js";

interface UseComposerDraftAndMenusParams {
  inputValue: string;
  activeSessionId: string | null;
  activeSession: SessionSummary | undefined;
  loadingSessionId: string | null;
  executionMode: "cloud" | "local-daemon";
  isCloudMode: boolean;
  isCloudImSession: boolean;
  isGroupChatSession: boolean;
  isSessionReadOnly: boolean;
  canControlRunningConversation: boolean;
  composerDraftSessionId: string | null;
  composerDraftEpoch: number;
  composerReplyTarget: {
    messageId: string;
    senderName: string;
    snippet: string;
  } | null;
  pendingComposerInsertion: {
    seq: number;
    text: string;
    mode: "append" | "replace";
  } | null;
  clearPendingComposerInsertion: () => void;
  setComposerTextDraft: (text: string) => void;
  pendingAttachments: AttachmentRef[];
  workspaceTree: WorkspaceTreeNode[];
  skills: SkillSummary[];
  settings: HarnessSettings | null;
  allowedPermissionModes?: PermissionMode[];
  bots: BotSummary[];
  orgMembers: OrgDirectoryMember[];
  toggleMcpServer: (id: string, enabled: boolean) => Promise<void>;
  togglePlugin: (id: string, enabled: boolean) => Promise<void>;
  openSettings: (section?: SettingsSection) => void;
}

/**
 * 封装草稿跨会话隔离恢复、`@` / `/` 自动补全过滤及 `+` 级联菜单定位与键盘导航。
 * @author ding.shichen
 */
export function useComposerDraftAndMenus({
  inputValue,
  activeSessionId,
  activeSession,
  loadingSessionId,
  executionMode,
  isCloudMode,
  isCloudImSession,
  isGroupChatSession,
  isSessionReadOnly,
  canControlRunningConversation,
  composerDraftSessionId,
  composerDraftEpoch,
  composerReplyTarget,
  pendingComposerInsertion,
  clearPendingComposerInsertion,
  setComposerTextDraft,
  pendingAttachments,
  workspaceTree,
  skills,
  settings,
  allowedPermissionModes,
  bots,
  orgMembers,
  toggleMcpServer,
  togglePlugin,
  openSettings
}: UseComposerDraftAndMenusParams) {
  const aui = useAui();
  const [plusMenuOpen, setPlusMenuOpen] = useState(false);
  const [subMenu, setSubMenu] = useState<"connectors" | "plugins" | null>(null);
  const [subMenuFocused, setSubMenuFocused] = useState(false);
  const [subHighlight, setSubHighlight] = useState(0);
  const [mainCoords, setMainCoords] = useState<{ left: number; top: number }>({ left: 0, top: 0 });
  const [subCoords, setSubCoords] = useState<{ left: number; top: number; maxHeight?: number }>({
    left: 0,
    top: 0
  });
  const [paletteDismissed, setPaletteDismissed] = useState(false);
  const [highlight, setHighlight] = useState(0);
  const [remoteFileMention, setRemoteFileMention] = useState<{
    scopeKey: string;
    query: string;
    paths: string[];
  } | null>(null);

  const [caretOffset, setCaretOffset] = useState<number>(inputValue.length);

  const inputRef = useRef<InlineComposerEditorHandle>(null);
  const isComposingRef = useRef(false);
  const composerRef = useRef<HTMLDivElement>(null);
  const plusPortalRef = useRef<HTMLDivElement>(null);
  const mainMenuRef = useRef<HTMLDivElement>(null);
  const subMenuRef = useRef<HTMLDivElement>(null);
  const slashMenuRef = useRef<HTMLDivElement>(null);
  const connectorsBtnRef = useRef<HTMLButtonElement>(null);
  const pluginsBtnRef = useRef<HTMLButtonElement>(null);
  const stopMenuRootRef = useRef<HTMLDivElement>(null);
  const remoteSearchSeqRef = useRef(0);
  const wasFileMentionActiveRef = useRef(false);
  const fallbackRefreshedScopeRef = useRef<string | null>(null);

  const focusComposerInput = useCallback((moveCaretToEnd = false) => {
    const applyFocus = () => {
      inputRef.current?.focus(moveCaretToEnd);
    };
    applyFocus();
    queueMicrotask(() => {
      const el = inputRef.current?.getElement();
      if (!el || el.getAttribute("aria-disabled") === "true") return;
      if (document.activeElement !== el || moveCaretToEnd) {
        applyFocus();
      }
    });
  }, []);

  const setComposerText = useCallback(
    (next: string, nextCaretOffset?: number) => {
      const targetCaret = nextCaretOffset ?? next.length;
      setCaretOffset(targetCaret);
      aui.composer.setText(next);
      setComposerTextDraft(next);
      if (nextCaretOffset !== undefined) {
        inputRef.current?.setCaretOffset(targetCaret);
      }
    },
    [aui, setComposerTextDraft]
  );

  // #356 按当前会话隔离未发送草稿：切换或重置会话时恢复目标会话文本，避免旧输入串入其他 Bot 或群聊
  const draftScopeId =
    (loadingSessionId ? composerDraftSessionId : activeSessionId) ??
    activeSessionId ??
    "__none__";
  const currentDraftKey = `${draftScopeId}:${executionMode}:${composerDraftEpoch}`;
  const syncedDraftKeyRef = useRef<string | null>(null);
  const skipNextInputSyncKeyRef = useRef<string | null>(null);

  useLayoutEffect(() => {
    if (syncedDraftKeyRef.current !== currentDraftKey) {
      syncedDraftKeyRef.current = currentDraftKey;
      const targetText = useHarnessStore.getState().composerText;
      if (aui.composer.getState().text !== targetText) {
        skipNextInputSyncKeyRef.current = currentDraftKey;
        aui.composer.setText(targetText);
      } else {
        skipNextInputSyncKeyRef.current = null;
      }
    }
  }, [aui, currentDraftKey]);

  useEffect(() => {
    if (syncedDraftKeyRef.current !== currentDraftKey) return;
    if (skipNextInputSyncKeyRef.current === currentDraftKey) {
      skipNextInputSyncKeyRef.current = null;
      return;
    }
    const liveText = aui.composer.getState().text;
    if (liveText !== inputValue) return;
    if (useHarnessStore.getState().composerText !== inputValue) {
      setComposerTextDraft(inputValue);
    }
  }, [aui, currentDraftKey, inputValue, setComposerTextDraft]);

  // 当前会话主动点选「引用」时聚焦输入框；跨会话恢复草稿时不抢夺焦点
  const prevReplyScopeRef = useRef<{ draftKey: string; messageId: string | null }>({
    draftKey: currentDraftKey,
    messageId: composerReplyTarget?.messageId ?? null
  });
  useEffect(() => {
    const nextMsgId = composerReplyTarget?.messageId ?? null;
    const prev = prevReplyScopeRef.current;
    prevReplyScopeRef.current = { draftKey: currentDraftKey, messageId: nextMsgId };
    if (prev.draftKey === currentDraftKey && nextMsgId && nextMsgId !== prev.messageId) {
      focusComposerInput(false);
    }
  }, [composerReplyTarget, currentDraftKey, focusComposerInput]);

  // 响应外部区域（对话引用、代码块、文件树 @路径）向输入框插入文本
  useEffect(() => {
    if (!pendingComposerInsertion) return;
    if (isSessionReadOnly) {
      clearPendingComposerInsertion();
      return;
    }
    const { text, mode } = pendingComposerInsertion;
    const nextText =
      mode === "replace" || !inputValue.trim()
        ? text
        : `${inputValue}${inputValue.endsWith("\n") || inputValue.endsWith(" ") ? "" : "\n"}${text}`;
    setComposerText(nextText);
    clearPendingComposerInsertion();
    focusComposerInput(true);
  }, [
    pendingComposerInsertion,
    inputValue,
    isSessionReadOnly,
    setComposerText,
    clearPendingComposerInsertion,
    focusComposerInput
  ]);

  const allPaths = useMemo(() => flattenTreePaths(workspaceTree), [workspaceTree]);
  const directoryPaths = useMemo(() => extractDirectoryPathSet(workspaceTree), [workspaceTree]);
  const groupParticipantNames = useMemo<string[]>(() => {
    if (!isGroupChatSession) return [];
    const currentUserId = useHarnessStore.getState().currentUser?.id;
    return (activeSession?.participants ?? [])
      .filter((p) => !(p.type === "user" && currentUserId && p.id === currentUserId))
      .map((p) => {
        const liveBot = p.type === "bot" ? bots.find((b) => b.id === p.id) : undefined;
        const liveUser = p.type === "user" ? orgMembers.find((m) => m.userId === p.id) : undefined;
        return liveBot?.name || liveUser?.displayName || p.name;
      })
      .filter(Boolean);
  }, [isGroupChatSession, activeSession?.participants, bots, orgMembers]);

  const safeCaretOffset = Math.max(0, Math.min(caretOffset, inputValue.length));
  const activeAtTrigger = useMemo(
    () => findActiveAtTrigger(inputValue, safeCaretOffset),
    [inputValue, safeCaretOffset]
  );
  const atQuery = activeAtTrigger ? activeAtTrigger.query : null;
  const isFileMentionActive =
    atQuery !== null && !isGroupChatSession && !isCloudImSession && !paletteDismissed;
  const fileMentionScopeKey = `${executionMode}:${activeSessionId ?? "__none__"}:${activeSession?.workspaceRoot ?? ""}`;
  const hasClosedLeadingSlashChip = useMemo(() => {
    if (isCloudImSession || !inputValue.startsWith("/")) return false;
    const segs = parseComposerInlineSegments(inputValue, {
      mode: "editor",
      activeCaretOffset: safeCaretOffset,
      skills,
      isCloudImSession
    });
    return segs[0]?.type === "slash";
  }, [inputValue, safeCaretOffset, skills, isCloudImSession]);
  const slashMode =
    !isCloudImSession &&
    !canControlRunningConversation &&
    inputValue.startsWith("/") &&
    !hasClosedLeadingSlashChip;

  const applyAtCandidate = useCallback(
    (insertName: string) => {
      const trigger =
        findActiveAtTrigger(inputValue, Math.max(0, Math.min(caretOffset, inputValue.length))) ??
        findActiveAtTrigger(inputValue, inputValue.length);
      if (trigger) {
        const inserted = `@${insertName} `;
        const nextText =
          inputValue.slice(0, trigger.start) + inserted + inputValue.slice(trigger.end);
        const nextCaret = trigger.start + inserted.length;
        setComposerText(nextText, nextCaret);
        focusComposerInput(false);
        queueMicrotask(() => {
          inputRef.current?.setCaretOffset(nextCaret);
        });
        return;
      }
      const nextText = inputValue.replace(/@([^\s@]*)$/, `@${insertName} `);
      setComposerText(nextText, nextText.length);
      focusComposerInput(true);
    },
    [inputValue, caretOffset, setComposerText, focusComposerInput]
  );

  // 输入 `@` 触发文件补全时实时向后端检索最新文件（突破浅层目录树缓存与 maxDepth=3 限制）
  useEffect(() => {
    if (!isFileMentionActive || atQuery === null) {
      remoteSearchSeqRef.current += 1;
      wasFileMentionActiveRef.current = false;
      fallbackRefreshedScopeRef.current = null;
      setRemoteFileMention(null);
      return;
    }

    const isFreshOpen = !wasFileMentionActiveRef.current;
    wasFileMentionActiveRef.current = true;
    let cancelled = false;

    const triggerFallbackRefreshOnce = (
      storeState: ReturnType<typeof useHarnessStore.getState>
    ) => {
      if (fallbackRefreshedScopeRef.current === fileMentionScopeKey) return;
      fallbackRefreshedScopeRef.current = fileMentionScopeKey;
      void storeState.refreshWorkspaceTree();
    };

    const runSearch = async () => {
      const reqSeq = ++remoteSearchSeqRef.current;
      const storeState = useHarnessStore.getState();
      const client = storeState.client;
      if (!client || typeof client.call !== "function") return;
      const isDormantCloud =
        executionMode === "cloud" &&
        Boolean(activeSessionId) &&
        (storeState.activeSessionSpaceStatus === "stopped" ||
          storeState.activeSessionSpaceStatus === "error" ||
          storeState.activeSessionSpaceStatus === "purged");
      if (isDormantCloud) return;

      try {
        const res = await client.call("workspace.searchFiles", {
          ...(activeSessionId ? { sessionId: activeSessionId } : {}),
          query: atQuery,
          limit: 20
        });
        if (cancelled || reqSeq !== remoteSearchSeqRef.current) return;
        if (res && Array.isArray(res.paths)) {
          setRemoteFileMention({
            scopeKey: fileMentionScopeKey,
            query: atQuery,
            paths: res.paths
          });
        } else {
          triggerFallbackRefreshOnce(storeState);
        }
      } catch {
        if (cancelled || reqSeq !== remoteSearchSeqRef.current) return;
        triggerFallbackRefreshOnce(storeState);
      }
    };

    const handleWindowFocus = () => {
      if (!cancelled) {
        void runSearch();
      }
    };
    window.addEventListener("focus", handleWindowFocus);

    if (isFreshOpen) {
      void runSearch();
      return () => {
        cancelled = true;
        window.removeEventListener("focus", handleWindowFocus);
      };
    }

    const timer = setTimeout(() => {
      void runSearch();
    }, 80);

    return () => {
      cancelled = true;
      clearTimeout(timer);
      window.removeEventListener("focus", handleWindowFocus);
    };
  }, [isFileMentionActive, atQuery, fileMentionScopeKey, executionMode, activeSessionId]);

  const atCandidates = useMemo<AtCandidateItem[]>(() => {
    if (atQuery === null) return [];
    const q = atQuery.toLowerCase();

    const attachmentCandidates: AtCandidateItem[] = pendingAttachments
      .map((att, idx) => {
        const lowerName = att.name.toLowerCase();
        const lowerPath = att.path.toLowerCase();
        let rank = -1;
        if (!q) {
          rank = 0;
        } else if (lowerName === q) {
          rank = 0;
        } else if (lowerName.startsWith(q)) {
          rank = 1;
        } else if (lowerName.includes(q)) {
          rank = 2;
        } else if (lowerPath.includes(q)) {
          rank = 3;
        }
        return { att, idx, rank };
      })
      .filter((entry) => entry.rank >= 0)
      .sort((a, b) => (a.rank !== b.rank ? a.rank - b.rank : a.idx - b.idx))
      .map(({ att }) => ({
        key: `attachment:${att.id}`,
        insertName: att.path,
        label: att.name,
        group: "attachment" as const,
        attachment: att
      }));

    if (isGroupChatSession) {
      const currentUserId = useHarnessStore.getState().currentUser?.id;
      const otherParticipants = (activeSession?.participants ?? []).filter(
        (p) => !(p.type === "user" && currentUserId && p.id === currentUserId)
      );
      const allCandidate: AtCandidateItem[] =
        otherParticipants.length > 0 &&
        (!q ||
          MENTION_ALL_NAME.includes(q) ||
          "all".startsWith(q) ||
          "suoyouren".startsWith(q))
          ? [
              {
                key: "special:all",
                insertName: MENTION_ALL_NAME,
                label: MENTION_ALL_NAME,
                group: "member",
                avatarKind: "all"
              }
            ]
          : [];
      const memberCandidates: AtCandidateItem[] = otherParticipants
        .map((p) => {
          const liveBot = p.type === "bot" ? bots.find((b) => b.id === p.id) : undefined;
          const liveUser = p.type === "user" ? orgMembers.find((m) => m.userId === p.id) : undefined;
          const displayName = liveBot?.name || liveUser?.displayName || p.name;
          const description =
            p.type === "bot"
              ? liveBot?.instructions?.trim().replace(/\s+/g, " ") || undefined
              : undefined;
          return {
            key: `${p.type}:${p.id}`,
            insertName: displayName,
            label: displayName,
            group: "member" as const,
            ...(description ? { description } : {}),
            avatarKind: p.type,
            seed: p.type === "user" ? p.id : undefined,
            avatar: p.type === "bot" ? (liveBot?.avatar ?? p.avatar) : (liveUser?.avatar ?? p.avatar)
          };
        })
        .filter((cand) => cand.label.toLowerCase().includes(q));
      const maxMembers = Math.max(0, 12 - attachmentCandidates.length);
      return [...attachmentCandidates, ...allCandidate, ...memberCandidates.slice(0, maxMembers)].slice(0, 12);
    }

    if (isCloudImSession) {
      return attachmentCandidates.slice(0, 12);
    }

    const attachmentPathSet = new Set(pendingAttachments.map((att) => att.path));
    const scopedRemote =
      remoteFileMention && remoteFileMention.scopeKey === fileMentionScopeKey
        ? remoteFileMention
        : null;
    const candidatePaths = (
      scopedRemote && scopedRemote.query === atQuery
        ? scopedRemote.paths
        : rankFileMentionPaths(
            scopedRemote ? [...scopedRemote.paths, ...allPaths] : allPaths,
            atQuery,
            16
          )
    )
      .filter((p) => !attachmentPathSet.has(p))
      .slice(0, Math.max(0, 12 - attachmentCandidates.length));
    const fileCandidates: AtCandidateItem[] = candidatePaths.map((p) => ({
      key: `path:${p}`,
      insertName: p,
      label: p,
      group: "file",
      isDirectory: directoryPaths.has(p.replace(/\/+$/, "") || "/")
    }));
    return [...attachmentCandidates, ...fileCandidates].slice(0, 12);
  }, [
    atQuery,
    pendingAttachments,
    allPaths,
    directoryPaths,
    remoteFileMention,
    fileMentionScopeKey,
    isCloudImSession,
    isGroupChatSession,
    activeSession?.participants,
    bots,
    orgMembers
  ]);

  const slashItems = useMemo<SlashPaletteItem[]>(() => {
    if (!slashMode) return [];
    const normalizedInput = inputValue.toLowerCase();
    const builtinItems: SlashPaletteItem[] = SLASH_COMMANDS.filter((c) => {
      if (c.cmd.toLowerCase().startsWith(normalizedInput)) return true;
      if (c.group === "mode") {
        const modeName = c.cmd.trim().slice(1).toLowerCase();
        const modeCnLabel = formatPermissionModeLabel(modeName);
        if (normalizedInput.startsWith("/mode ")) {
          const modeQuery = normalizedInput.slice(6).trim();
          return (
            !modeQuery ||
            modeName.startsWith(modeQuery) ||
            modeCnLabel.includes(modeQuery)
          );
        }
        if (normalizedInput.startsWith("/")) {
          const query = normalizedInput.slice(1).trim();
          return Boolean(query && modeCnLabel.includes(query));
        }
      }
      return false;
    }).map((c) => {
      const modeName = c.group === "mode" ? (c.cmd.trim().slice(1).toLowerCase() as PermissionMode) : null;
      const policyLocked = Boolean(
        modeName &&
          allowedPermissionModes &&
          allowedPermissionModes.length > 0 &&
          !allowedPermissionModes.includes(modeName)
      );
      return {
        kind: "command" as const,
        key: `cmd:${c.cmd}`,
        cmd: c.cmd,
        ...(c.label ? { label: c.label } : {}),
        group: c.group ?? "general",
        desc: c.desc,
        ...(policyLocked ? { policyLocked: true } : {})
      };
    });
    const generalItems: SlashPaletteItem[] = builtinItems.filter(
      (item) => item.kind === "command" && item.group !== "mode"
    );
    const modeItems: SlashPaletteItem[] = builtinItems.filter(
      (item) => item.kind === "command" && item.group === "mode"
    );
    if (/\s/.test(inputValue)) {
      return [...generalItems, ...modeItems];
    }
    const query = inputValue.slice(1).toLowerCase();
    const skillItems: SlashPaletteItem[] = skills
      .filter(
        (sk) =>
          sk.enabled !== false &&
          !BUILTIN_SLASH_COMMAND_NAMES.has(sk.id.toLowerCase()) &&
          (sk.id.toLowerCase().includes(query) || sk.name.toLowerCase().includes(query))
      )
      .map((sk) => ({
        kind: "skill" as const,
        key: `skill:${sk.id}`,
        skillId: sk.id,
        ...(sk.name !== sk.id ? { displayName: sk.name } : {}),
        cmd: `/${sk.id}`,
        desc: sk.description,
        ...(sk.allowedTools && sk.allowedTools.length > 0 ? { allowedTools: sk.allowedTools } : {})
      }));
    // 将已启用 Skills 前置至权限模式前，确保敲 `/` 首屏立即可见 Skills (#705)
    return [...generalItems, ...skillItems, ...modeItems];
  }, [slashMode, inputValue, skills, allowedPermissionModes]);

  // 键盘可导航的浮层：+ 菜单优先，其次 @ 补全，再次 / 命令面板；无条目则不接管按键
  const activeMenu: "plus" | "at" | "slash" | null =
    !isCloudImSession && plusMenuOpen
      ? "plus"
      : !paletteDismissed && atCandidates.length > 0
        ? "at"
        : !paletteDismissed && !plusMenuOpen && slashItems.length > 0
          ? "slash"
          : null;

  const cloudVisibleConnectors = useMemo(
    () =>
      isCloudMode
        ? filterCloudAllowedMcpServers(settings?.mcpServers ?? [])
        : (settings?.mcpServers ?? []),
    [isCloudMode, settings?.mcpServers]
  );

  const visiblePlusItems = useMemo(
    () =>
      isCloudImSession
        ? []
        : PLUS_ITEMS.filter((item) => !(isCloudMode && item === "folder")),
    [isCloudImSession, isCloudMode]
  );

  const menuLength =
    activeMenu === "plus"
      ? visiblePlusItems.length
      : activeMenu === "at"
        ? atCandidates.length
        : activeMenu === "slash"
          ? slashItems.length
          : 0;
  const hl = menuLength > 0 ? Math.min(highlight, menuLength - 1) : 0;

  const closePlusMenu = useCallback(() => {
    setPlusMenuOpen(false);
    setSubMenu(null);
    setSubMenuFocused(false);
  }, []);

  const openSubMenu = useCallback(
    (item: "connectors" | "plugins", enterFocus: boolean) => {
      const itemIdx = visiblePlusItems.indexOf(item);
      if (itemIdx >= 0) setHighlight(itemIdx);
      setSubMenu(item);
      setSubMenuFocused(enterFocus);
      setSubHighlight(0);
    },
    [visiblePlusItems]
  );

  const activeSubMenuItems = useMemo<PlusSubMenuItem[]>(() => {
    if (subMenu === "connectors") {
      const mcpList = cloudVisibleConnectors;
      const toggleItems: PlusSubMenuItem[] = mcpList.map((srv) => ({
        id: srv.id,
        kind: "toggle" as const,
        label: srv.name,
        statusText: srv.enabled ? "已启用" : "已停用",
        enabled: srv.enabled,
        onSelect: () => void toggleMcpServer(srv.id, !srv.enabled)
      }));
      const settingsAction: PlusSubMenuItem = {
        id: mcpList.length === 0 ? "__add-connector-settings__" : "__manage-connectors-settings__",
        kind: "action" as const,
        label: isCloudMode
          ? "前往设置管理连接"
          : mcpList.length === 0
            ? "添加连接器"
            : "前往设置管理连接器",
        statusText: "",
        enabled: false,
        onSelect: () => {
          closePlusMenu();
          openSettings("mcp");
        }
      };
      return [...toggleItems, settingsAction];
    }
    if (subMenu === "plugins") {
      const pluginItems: PlusSubMenuItem[] = (settings?.plugins ?? []).map((pl) => ({
        id: pl.id,
        kind: "toggle" as const,
        label: pl.name,
        statusText: pl.enabled ? "已启用" : "已停用",
        enabled: pl.enabled,
        onSelect: () => void togglePlugin(pl.id, !pl.enabled)
      }));
      const manageAction: PlusSubMenuItem = {
        id: "__manage-plugins-settings__",
        kind: "action" as const,
        label: "管理插件",
        statusText: "",
        enabled: false,
        onSelect: () => {
          closePlusMenu();
          openSettings("plugins");
        }
      };
      return [...pluginItems, manageAction];
    }
    return [];
  }, [
    subMenu,
    cloudVisibleConnectors,
    isCloudMode,
    settings?.plugins,
    toggleMcpServer,
    togglePlugin,
    closePlusMenu,
    openSettings
  ]);

  const safeSubHl =
    activeSubMenuItems.length > 0 ? Math.min(subHighlight, activeSubMenuItems.length - 1) : 0;

  useEffect(() => {
    setPaletteDismissed(false);
    setHighlight(0);
    if (!plusMenuOpen) {
      setSubMenu(null);
      setSubMenuFocused(false);
      setSubHighlight(0);
    }
  }, [inputValue, plusMenuOpen]);

  useEffect(() => {
    if (!activeMenu) return;
    const onMouseDown = (e: MouseEvent) => {
      const target = e.target as Node | null;
      if (
        target &&
        (composerRef.current?.contains(target) || plusPortalRef.current?.contains(target))
      ) {
        return;
      }
      closePlusMenu();
      setPaletteDismissed(true);
    };
    document.addEventListener("mousedown", onMouseDown);
    return () => document.removeEventListener("mousedown", onMouseDown);
  }, [activeMenu, closePlusMenu]);

  const updatePlusMenuPositions = useCallback(() => {
    if (!plusMenuOpen) return;
    const vw = typeof window !== "undefined" ? window.innerWidth : 1280;
    const vh = typeof window !== "undefined" ? window.innerHeight : 800;
    const anchorEl = composerRef.current;
    const mainEl = mainMenuRef.current;
    if (!anchorEl || !mainEl) return;

    const anchorRect = anchorEl.getBoundingClientRect();
    const mainRect = mainEl.getBoundingClientRect();
    const nextMain = computePlusMenuPosition(
      anchorRect,
      { width: mainRect.width, height: mainRect.height },
      { width: vw, height: vh }
    );
    setMainCoords((prev) =>
      prev.left === nextMain.left && prev.top === nextMain.top ? prev : nextMain
    );

    if (subMenu && subMenuRef.current) {
      const subRect = subMenuRef.current.getBoundingClientRect();
      const triggerEl =
        subMenu === "connectors" ? connectorsBtnRef.current : pluginsBtnRef.current;
      const triggerRect = triggerEl ? triggerEl.getBoundingClientRect() : null;
      const effWidth = mainRect.width > 0 ? mainRect.width : 256;
      const effHeight = mainRect.height > 0 ? mainRect.height : 200;
      const effectiveMainRect: MenuRectLike = {
        left: nextMain.left,
        top: nextMain.top,
        width: effWidth,
        height: effHeight,
        right: nextMain.left + effWidth,
        bottom: nextMain.top + effHeight
      };
      const deltaY = nextMain.top - mainRect.top;
      const effectiveTriggerRect = triggerRect
        ? { top: triggerRect.top + deltaY, bottom: triggerRect.bottom + deltaY }
        : null;
      const subEl = subMenuRef.current;
      const borderY = Math.max(0, subEl.offsetHeight - subEl.clientHeight);
      const naturalSubHeight =
        subEl.scrollHeight > 0 ? Math.max(subRect.height, subEl.scrollHeight + borderY) : subRect.height;
      const nextSub = computePlusSubMenuPosition(
        effectiveMainRect,
        effectiveTriggerRect,
        { width: subRect.width, height: naturalSubHeight },
        { width: vw, height: vh }
      );
      setSubCoords((prev) =>
        prev.left === nextSub.left &&
        prev.top === nextSub.top &&
        prev.maxHeight === nextSub.maxHeight
          ? prev
          : nextSub
      );
    }
  }, [plusMenuOpen, subMenu]);

  useLayoutEffect(() => {
    updatePlusMenuPositions();
  }, [updatePlusMenuPositions, activeSubMenuItems.length, inputValue]);

  useEffect(() => {
    if (!plusMenuOpen) return;
    const onRelayout = () => updatePlusMenuPositions();
    window.addEventListener("resize", onRelayout);
    window.addEventListener("scroll", onRelayout, true);
    let observer: ResizeObserver | undefined;
    if (typeof ResizeObserver === "function" && composerRef.current) {
      observer = new ResizeObserver(onRelayout);
      observer.observe(composerRef.current);
      if (subMenuRef.current) observer.observe(subMenuRef.current);
      if (document.documentElement) observer.observe(document.documentElement);
    }
    return () => {
      window.removeEventListener("resize", onRelayout);
      window.removeEventListener("scroll", onRelayout, true);
      observer?.disconnect();
    };
  }, [plusMenuOpen, updatePlusMenuPositions]);

  useEffect(() => {
    if (!plusMenuOpen || !subMenu || !subMenuFocused) return;
    const items = subMenuRef.current?.querySelectorAll<HTMLElement>(
      '[role="menuitem"], [role="menuitemcheckbox"]'
    );
    items?.[safeSubHl]?.scrollIntoView?.({ block: "nearest" });
  }, [plusMenuOpen, subMenu, subMenuFocused, safeSubHl]);

  useEffect(() => {
    if (activeMenu !== "slash") return;
    const items = slashMenuRef.current?.querySelectorAll<HTMLElement>("button");
    items?.[hl]?.scrollIntoView?.({ block: "nearest" });
  }, [activeMenu, hl]);

  const itemCls = (menu: "plus" | "at" | "slash", i: number, base: string) =>
    `${base} ${activeMenu === menu && hl === i ? "bg-hover" : "hover:bg-hover"}`;

  const bindPlusKeyboardNavigation = (runMenuItem: (index: number) => void) => {
    // 交给调用方在最新渲染周期同步引用，保持 window 捕获监听器的稳定性
    plusKeyRunRef.current = runMenuItem;
  };
  const plusKeyRunRef = useRef<(index: number) => void>(() => {});
  const plusKeyStateRef = useRef({
    hl,
    visiblePlusItems,
    subMenu,
    subMenuFocused,
    safeSubHl,
    activeSubMenuItems,
    closePlusMenu,
    openSubMenu,
    focusComposerInput
  });
  plusKeyStateRef.current = {
    hl,
    visiblePlusItems,
    subMenu,
    subMenuFocused,
    safeSubHl,
    activeSubMenuItems,
    closePlusMenu,
    openSubMenu,
    focusComposerInput
  };

  useEffect(() => {
    if (!plusMenuOpen || isCloudImSession) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (document.querySelector('[data-modal-backdrop="true"]')) return;
      const st = plusKeyStateRef.current;

      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        const wasInPortal = Boolean(
          document.activeElement && plusPortalRef.current?.contains(document.activeElement)
        );
        st.closePlusMenu();
        if (wasInPortal) {
          st.focusComposerInput();
        }
        return;
      }

      if (st.subMenu && st.subMenuFocused) {
        if (e.key === "ArrowLeft") {
          e.preventDefault();
          e.stopPropagation();
          setSubMenuFocused(false);
          setSubMenu(null);
          return;
        }
        if (e.key === "ArrowDown" || e.key === "ArrowUp") {
          e.preventDefault();
          e.stopPropagation();
          const len = st.activeSubMenuItems.length;
          if (len > 0) {
            const step = e.key === "ArrowDown" ? 1 : -1;
            setSubHighlight((st.safeSubHl + step + len) % len);
          }
          return;
        }
        if (e.key === "ArrowRight") {
          e.preventDefault();
          e.stopPropagation();
          return;
        }
        const isInputTarget =
          document.activeElement instanceof HTMLTextAreaElement ||
          document.activeElement instanceof HTMLInputElement ||
          (document.activeElement instanceof HTMLElement &&
            document.activeElement.isContentEditable);
        if ((e.key === "Enter" || (e.key === " " && !isInputTarget)) && !e.isComposing) {
          e.preventDefault();
          e.stopPropagation();
          if (st.activeSubMenuItems.length > 0) {
            st.activeSubMenuItems[st.safeSubHl]?.onSelect();
          }
          return;
        }
        return;
      }

      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        e.stopPropagation();
        const step = e.key === "ArrowDown" ? 1 : -1;
        const len = st.visiblePlusItems.length;
        if (len > 0) {
          setHighlight((st.hl + step + len) % len);
        }
        setSubMenu(null);
        setSubMenuFocused(false);
        return;
      }

      const currentItem: PlusItem | undefined = st.visiblePlusItems[st.hl];
      if (e.key === "ArrowRight") {
        if (currentItem === "connectors" || currentItem === "plugins") {
          e.preventDefault();
          e.stopPropagation();
          st.openSubMenu(currentItem, true);
        }
        return;
      }

      if (e.key === "ArrowLeft" && st.subMenu) {
        e.preventDefault();
        e.stopPropagation();
        setSubMenu(null);
        setSubMenuFocused(false);
        return;
      }

      const isInputTarget =
        document.activeElement instanceof HTMLTextAreaElement ||
        document.activeElement instanceof HTMLInputElement;
      if ((e.key === "Enter" || (e.key === " " && !isInputTarget)) && !e.isComposing) {
        e.preventDefault();
        e.stopPropagation();
        if (currentItem === "connectors" || currentItem === "plugins") {
          st.openSubMenu(currentItem, true);
        } else {
          plusKeyRunRef.current(st.hl);
        }
      }
    };

    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [plusMenuOpen, isCloudImSession]);

  return {
    plusMenuOpen,
    setPlusMenuOpen,
    subMenu,
    setSubMenu,
    subMenuFocused,
    setSubMenuFocused,
    subHighlight,
    setSubHighlight,
    mainCoords,
    subCoords,
    paletteDismissed,
    setPaletteDismissed,
    setHighlight,
    inputRef,
    isComposingRef,
    composerRef,
    plusPortalRef,
    mainMenuRef,
    subMenuRef,
    slashMenuRef,
    connectorsBtnRef,
    pluginsBtnRef,
    stopMenuRootRef,
    currentDraftKey,
    syncedDraftKeyRef,
    focusComposerInput,
    setComposerText,
    caretOffset,
    setCaretOffset,
    directoryPaths,
    groupParticipantNames,
    applyAtCandidate,
    atCandidates,
    slashItems,
    activeMenu,
    cloudVisibleConnectors,
    visiblePlusItems,
    menuLength,
    hl,
    closePlusMenu,
    openSubMenu,
    activeSubMenuItems,
    safeSubHl,
    itemCls,
    bindPlusKeyboardNavigation
  };
}
