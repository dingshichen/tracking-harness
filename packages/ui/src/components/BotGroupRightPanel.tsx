import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  FileText,
  Globe,
  LayoutGrid,
  MoreHorizontal,
  PanelRightClose,
  Plus,
  Users,
  X
} from "lucide-react";
import {
  classifyLibraryCategoryFromArtifactKind,
  isExcludedLibraryFilePath,
  normalizeLibraryFilePath,
  type BotAvatar,
  type SessionLibraryCategory,
  type SessionParticipant
} from "@tracking-harness/protocol";
import type { IPlatformBridge } from "../bridge/platform-bridge.js";
import {
  resolveActiveSession,
  useHarnessStore,
  type ImRightPanelTab
} from "../store/useHarnessStore.js";
import { BotAvatarView } from "./BotAvatar.js";
import { DesktopWindowControls } from "./DesktopWindowControls.js";

function formatLibraryCategoryLabel(category: SessionLibraryCategory): string {
  if (category === "page") return "页面";
  if (category === "app") return "应用";
  return "文件";
}

function LibraryCategoryIcon({ category }: { category: SessionLibraryCategory }) {
  if (category === "page") {
    return <Globe className="h-4 w-4 shrink-0 text-fg-secondary" aria-hidden="true" />;
  }
  if (category === "app") {
    return <LayoutGrid className="h-4 w-4 shrink-0 text-fg-secondary" aria-hidden="true" />;
  }
  return <FileText className="h-4 w-4 shrink-0 text-fg-secondary" aria-hidden="true" />;
}

interface LibraryEntryItem {
  key: string;
  title: string;
  subtitle?: string;
  category: SessionLibraryCategory;
  createdAtMs: number;
  onOpen: () => void;
}

const GroupDetailCompositeAvatar: React.FC<{
  participants: readonly SessionParticipant[];
  botsById: ReadonlyMap<string, { name: string; avatar?: BotAvatar }>;
}> = ({ participants, botsById }) => {
  const preview = participants.slice(0, 4);
  if (preview.length === 0) {
    return (
      <span
        data-testid="im-detail-group-avatar"
        className="flex h-12 w-12 shrink-0 items-center justify-center rounded-2xl border border-subtle bg-elevated text-fg-secondary"
      >
        <Users className="h-5 w-5" aria-hidden="true" />
      </span>
    );
  }
  if (preview.length === 1) {
    const only = preview[0]!;
    const liveBot = only.type === "bot" ? botsById.get(only.id) : undefined;
    const name = liveBot?.name || only.name;
    const avatar = liveBot?.avatar ?? only.avatar;
    return (
      <span data-testid="im-detail-group-avatar" className="inline-flex shrink-0">
        {only.type === "bot" ? (
          <BotAvatarView avatar={avatar} name={name} size="lg" />
        ) : (
          <span
            aria-hidden="true"
            className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full border border-subtle bg-elevated text-sm font-medium text-fg-secondary"
          >
            {name.trim()[0] ?? "?"}
          </span>
        )}
      </span>
    );
  }

  return (
    <span
      data-testid="im-detail-group-avatar"
      aria-hidden="true"
      className="grid h-12 w-12 shrink-0 grid-cols-2 place-items-center gap-0.5 rounded-2xl border border-subtle bg-elevated p-1"
    >
      {preview.map((part) => {
        const liveBot = part.type === "bot" ? botsById.get(part.id) : undefined;
        const name = liveBot?.name || part.name;
        const avatar = liveBot?.avatar ?? part.avatar;
        return part.type === "bot" ? (
          <BotAvatarView
            key={`${part.type}:${part.id}`}
            avatar={avatar}
            name={name}
            size="sm"
          />
        ) : (
          <span
            key={`${part.type}:${part.id}`}
            className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full border border-subtle bg-sidebar text-[10px] font-medium text-fg-secondary"
          >
            {name.trim()[0] ?? "?"}
          </span>
        );
      })}
    </span>
  );
};

/**
 * 云端 Bot 私聊与群聊专用的右侧栏（详情 / 资料库 / 群成员），
 * 替换工作台检查器并按会话隔离展示范围。
 * @author ding.shichen
 */
export const BotGroupRightPanel: React.FC<{
  platformBridge: IPlatformBridge;
  compact?: boolean;
}> = ({ platformBridge, compact = false }) => {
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
    activeSessionBotProfile,
    artifacts,
    sessionLibraryFiles,
    sessionLibrarySessionId,
    openArtifact,
    openFilePreview,
    refreshCloudBotsAndMembers,
    updateCloudGroupParticipants
  } = useHarnessStore();

  const [memberActionKey, setMemberActionKey] = useState<string | null>(null);
  const [moreMenuOpen, setMoreMenuOpen] = useState(false);
  const [addMemberOpen, setAddMemberOpen] = useState(false);
  const panelRef = useRef<HTMLElement | null>(null);

  const activeSession = resolveActiveSession({
    sessions,
    activeSessionId,
    activeEphemeralSession
  });
  const isImSession =
    executionMode === "cloud" &&
    (activeSession?.kind === "bot_dm" || activeSession?.kind === "group");
  const isGroupSession = activeSession?.kind === "group";
  const activeTab: ImRightPanelTab =
    !isGroupSession && imRightPanelTab === "members" ? "details" : imRightPanelTab;

  // 切换会话或标签页时立即卸载弹出菜单与待添状态，避免跨会话残影
  useEffect(() => {
    setMemberActionKey(null);
    setMoreMenuOpen(false);
    setAddMemberOpen(false);
  }, [activeSession?.id, activeTab]);

  // 切换到群聊「成员」页时刷新可用成员名单
  useEffect(() => {
    if (!rightInspectorOpen || !isGroupSession || activeTab !== "members") return;
    void refreshCloudBotsAndMembers();
  }, [activeSession?.id, activeTab, isGroupSession, refreshCloudBotsAndMembers, rightInspectorOpen]);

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
    if (!rightInspectorOpen || !isImSession) return;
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
      if (compact) {
        setRightInspectorOpen(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    addMemberOpen,
    compact,
    isImSession,
    memberActionKey,
    moreMenuOpen,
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

  const libraryItems = useMemo<LibraryEntryItem[]>(() => {
    if (!activeSession) return [];
    const items: LibraryEntryItem[] = [];

    // 1. 聚合结构化产物（同名仅取最新版本）
    const latestArtifactByTitle = new Map<string, (typeof artifacts)[number]>();
    for (const art of artifacts) {
      const prev = latestArtifactByTitle.get(art.title);
      if (!prev || art.version >= prev.version) {
        latestArtifactByTitle.set(art.title, art);
      }
    }
    const artifactPaths = new Set<string>();
    for (const art of latestArtifactByTitle.values()) {
      if (art.filePath) {
        const norm = normalizeLibraryFilePath(art.filePath);
        if (norm) artifactPaths.add(norm);
      }
      items.push({
        key: `artifact:${art.artifactId}`,
        title: art.title,
        category: classifyLibraryCategoryFromArtifactKind(art.kind),
        createdAtMs: Date.parse(art.createdAt) || 0,
        onOpen: () => {
          openArtifact(art.artifactId);
          if (compact) setRightInspectorOpen(false);
        }
      });
    }

    // 2. 合并当前会话产生的文件（严格校验 sessionId 匹配与内部/记忆路径隔离）
    const filesForActiveSession =
      sessionLibrarySessionId === null || sessionLibrarySessionId === activeSession.id
        ? sessionLibraryFiles
        : [];
    for (const file of filesForActiveSession) {
      const normPath = normalizeLibraryFilePath(file.path);
      if (!normPath || isExcludedLibraryFilePath(normPath)) continue;
      if (artifactPaths.has(normPath)) continue;
      items.push({
        key: `file:${file.fileId}:${normPath}`,
        title: file.name,
        subtitle: normPath !== `/${file.name}` ? normPath : undefined,
        category: file.category,
        createdAtMs: Date.parse(file.createdAt) || 0,
        onOpen: () => {
          openFilePreview({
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
    compact,
    openArtifact,
    openFilePreview,
    sessionLibraryFiles,
    sessionLibrarySessionId,
    setRightInspectorOpen
  ]);

  if (!rightInspectorOpen || !isImSession || !activeSession) {
    return null;
  }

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
  const candidateBots = bots.filter((b) => !existingBotIds.has(b.id));
  const candidateUsers = orgMembers.filter(
    (m) => m.userId !== currentUser?.id && !existingUserIds.has(m.userId)
  );
  const canShowAdd = candidateBots.length > 0 || candidateUsers.length > 0;
  const canLeaveGroup = isGroupSession && Boolean(currentUser?.id);

  const tabs: Array<{ id: ImRightPanelTab; label: string }> = isGroupSession
    ? [
        { id: "details", label: "详情" },
        { id: "library", label: "资料库" },
        { id: "members", label: "成员" }
      ]
    : [
        { id: "details", label: "详情" },
        { id: "library", label: "资料库" }
      ];

  return (
    <aside
      ref={panelRef}
      aria-label="对话右侧栏"
      data-testid="im-right-panel"
      data-im-kind={activeSession.kind}
      data-im-session-id={activeSession.id}
      className="flex h-full w-[308px] shrink-0 flex-col select-none bg-sidebar border-l border-subtle"
    >
      {/* Top Bar */}
      <div
        data-tauri-drag-region
        className="flex h-11 shrink-0 items-center justify-between px-2.5"
      >
        <button
          type="button"
          data-testid="im-right-panel-collapse-btn"
          title="收起右侧栏"
          aria-label="收起右侧栏"
          onClick={toggleRightInspector}
          className="rounded-lg p-1.5 transition hover:bg-hover text-fg-secondary"
        >
          <PanelRightClose className="h-4 w-4" aria-hidden="true" />
        </button>

        {platformBridge.isDesktop ? (
          <DesktopWindowControls platformBridge={platformBridge} />
        ) : (
          <div className="w-4" />
        )}
      </div>

      {/* Tabs */}
      <div className="shrink-0 px-3 pb-2 border-b border-subtle">
        <div
          role="tablist"
          aria-label="右侧栏栏目"
          className="grid grid-flow-col auto-cols-fr gap-1 rounded-xl bg-hover p-1 text-xs"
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
                className={`rounded-lg px-2 py-1 font-medium ${
                  selected
                    ? "bg-elevated text-fg shadow-xs"
                    : "text-fg-secondary hover:text-fg"
                }`}
              >
                {tab.label}
              </button>
            );
          })}
        </div>
      </div>

      {/* Body */}
      <div className="min-h-0 flex-1 overflow-y-auto px-3 py-3 text-xs slim-scroll">
        {activeTab === "details" && (
          <div data-testid="im-right-panel-details" className="space-y-3">
            {isGroupSession ? (
              <div className="flex flex-col items-center gap-2.5 rounded-xl border border-subtle bg-elevated px-4 py-5 text-center">
                <GroupDetailCompositeAvatar
                  participants={participants}
                  botsById={botsById}
                />
                <div
                  data-testid="im-detail-name"
                  className="max-w-full break-words text-sm font-semibold text-fg"
                >
                  {activeSession.title || "群聊"}
                </div>
              </div>
            ) : (
              <div className="flex flex-col items-center gap-2.5 rounded-xl border border-subtle bg-elevated px-4 py-5 text-center">
                <BotAvatarView
                  avatar={dmBotAvatar}
                  name={dmBotName}
                  size="lg"
                  testId="im-detail-bot-avatar"
                />
                <div
                  data-testid="im-detail-name"
                  className="max-w-full break-words text-sm font-semibold text-fg"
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
            )}
          </div>
        )}

        {activeTab === "library" && (
          <div data-testid="im-right-panel-library">
            <div data-testid="im-library-list" className="space-y-1.5">
              {libraryItems.map((item) => (
                <button
                  key={item.key}
                  type="button"
                  data-testid="im-library-item"
                  data-library-category={item.category}
                  onClick={item.onOpen}
                  className="flex w-full items-center gap-2.5 rounded-xl border border-subtle bg-elevated px-3 py-2 text-left transition hover:bg-hover"
                >
                  <LibraryCategoryIcon category={item.category} />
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
                  <span className="shrink-0 rounded-md bg-hover px-1.5 py-0.5 text-[10.5px] text-fg-secondary">
                    {formatLibraryCategoryLabel(item.category)}
                  </span>
                </button>
              ))}
            </div>
          </div>
        )}

        {activeTab === "members" && isGroupSession && (
          <div
            data-testid="im-right-panel-members"
            className="flex min-h-full flex-col justify-between gap-3"
          >
            <div className="space-y-1">
              {participants.map((part) => {
                const liveBot = part.type === "bot" ? botsById.get(part.id) : undefined;
                const partName = liveBot?.name || part.name;
                const partAvatar = liveBot?.avatar ?? part.avatar;
                const rowKey = `${part.type}:${part.id}`;
                const menuOpen = memberActionKey === rowKey;
                return (
                  <div
                    key={rowKey}
                    data-testid={`group-member-row-${part.type}-${part.id}`}
                    className="group relative flex items-center gap-2 rounded-lg px-2 py-1.5 text-fg hover:bg-hover"
                  >
                    {part.type === "bot" ? (
                      <BotAvatarView avatar={partAvatar} name={partName} size="sm" />
                    ) : (
                      <span
                        aria-hidden="true"
                        className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full border border-subtle bg-elevated text-[11px] font-medium text-fg-secondary"
                      >
                        {partName.trim()[0] ?? "?"}
                      </span>
                    )}
                    <span className="min-w-0 flex-1 truncate">{partName}</span>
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
                                void updateCloudGroupParticipants({
                                  sessionId: activeSession.id,
                                  removeParticipant: { type: part.type, id: part.id }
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
              })}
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
                        <span className="truncate">{b.name}</span>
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
                        <span
                          aria-hidden="true"
                          className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full border border-subtle bg-sidebar text-[11px] font-medium text-fg-secondary"
                        >
                          {m.displayName.trim()[0] ?? "U"}
                        </span>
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
                        setMemberActionKey(null);
                        setMoreMenuOpen(false);
                        setAddMemberOpen((v) => !v);
                      }}
                      className="flex flex-1 items-center justify-center gap-1.5 rounded-xl border border-subtle bg-elevated px-3 py-1.5 text-xs font-medium text-fg transition hover:bg-hover"
                    >
                      <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                      <span>添加成员</span>
                    </button>
                  )}

                  {canLeaveGroup && (
                    <div className="relative ml-auto shrink-0" data-im-member-menu-root>
                      <button
                        type="button"
                        data-testid="group-members-more-btn"
                        aria-label="更多成员操作"
                        aria-expanded={moreMenuOpen}
                        onClick={() => {
                          setMemberActionKey(null);
                          setMoreMenuOpen((v) => !v);
                        }}
                        className="inline-flex h-8 w-8 items-center justify-center rounded-xl border border-subtle bg-elevated text-fg-secondary transition hover:bg-hover hover:text-fg"
                      >
                        <MoreHorizontal className="h-4 w-4" aria-hidden="true" />
                      </button>
                      {moreMenuOpen && (
                        <div
                          role="menu"
                          aria-label="群成员管理菜单"
                          className="absolute bottom-9 right-0 z-30 min-w-[112px] rounded-xl border border-strong bg-elevated p-1 shadow-popover"
                        >
                          <button
                            type="button"
                            role="menuitem"
                            data-testid="group-leave-btn"
                            onClick={() => {
                              const uid = currentUser?.id;
                              if (!uid) return;
                              setMoreMenuOpen(false);
                              void updateCloudGroupParticipants({
                                sessionId: activeSession.id,
                                removeParticipant: { type: "user", id: uid }
                              });
                            }}
                            className="flex w-full items-center rounded-lg px-2.5 py-1.5 text-left text-xs text-danger hover:bg-hover"
                          >
                            退出群聊
                          </button>
                        </div>
                      )}
                    </div>
                  )}
                </div>
              </div>
            )}
          </div>
        )}
      </div>
    </aside>
  );
};
