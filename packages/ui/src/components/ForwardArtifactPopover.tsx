import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Loader2, MessageSquare, MessageSquarePlus, X } from "lucide-react";
import type { OrgDirectoryMember } from "@tracking-harness/protocol";
import {
  useHarnessStore,
  type ForwardArtifactSource,
  type ForwardArtifactTarget
} from "../store/useHarnessStore.js";
import { formatSessionTitleForDisplay } from "../utils/labels.js";
import {
  BotAvatarView,
  BotIdentityTag,
  GroupAvatarView,
  ParticipantAvatarView
} from "./BotAvatar.js";

const FORWARD_POPOVER_WIDTH = 280;
const FORWARD_MEMBERS_PAGE_SIZE = 30;
const FORWARD_SEARCH_DEBOUNCE_MS = 160;

type ForwardTargetEntry = {
  key: string;
  testId: string;
  target: ForwardArtifactTarget;
  label: string;
};

export interface ForwardArtifactPopoverProps {
  open: boolean;
  anchorRef: React.RefObject<HTMLElement | null>;
  source: ForwardArtifactSource | null;
  onClose: () => void;
  onForwarded?: () => void;
}

/**
 * 产物与附件轻量转发弹层：复用现有选人、选 Bot 与选会话模式，
 * 支持一键转发至 Bot、新对话、群聊、通讯录成员或已有工作台对话。
 *
 * @author ding.shichen
 */
export const ForwardArtifactPopover: React.FC<ForwardArtifactPopoverProps> = ({
  open,
  anchorRef,
  source,
  onClose,
  onForwarded
}) => {
  const executionMode = useHarnessStore((s) => s.executionMode);
  const bots = useHarnessStore((s) => s.bots);
  const sessions = useHarnessStore((s) => s.sessions);
  const orgMembers = useHarnessStore((s) => s.orgMembers);
  const currentUser = useHarnessStore((s) => s.currentUser);
  const controlCenterClient = useHarnessStore((s) => s.controlCenterClient);
  const forwardArtifact = useHarnessStore((s) => s.forwardArtifact);
  const refreshCloudBotsAndMembers = useHarnessStore((s) => s.refreshCloudBotsAndMembers);

  const popoverRef = useRef<HTMLDivElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const memberReqSeqRef = useRef(0);
  const submittingRef = useRef(false);
  const orgMembersRef = useRef(orgMembers);
  orgMembersRef.current = orgMembers;

  const [position, setPosition] = useState<{ top: number; left: number }>({
    top: 64,
    left: 240
  });
  const [searchQuery, setSearchQuery] = useState("");
  const [memberItems, setMemberItems] = useState<OrgDirectoryMember[]>([]);
  const [memberTotal, setMemberTotal] = useState(0);
  const [membersLoading, setMembersLoading] = useState(false);
  const [membersLoadingMore, setMembersLoadingMore] = useState(false);
  const [activeIndex, setActiveIndex] = useState(0);
  const [submittingKey, setSubmittingKey] = useState<string | null>(null);

  const isCloudMode = executionMode === "cloud";

  const updatePosition = useCallback(() => {
    const anchor = anchorRef.current;
    if (!anchor || typeof window === "undefined") return;
    const rect = anchor.getBoundingClientRect();
    const popoverRect = popoverRef.current?.getBoundingClientRect();
    const measuredWidth =
      popoverRect && popoverRect.width > 0 ? popoverRect.width : FORWARD_POPOVER_WIDTH;
    const measuredHeight =
      popoverRect && popoverRect.height > 0 ? popoverRect.height : 360;
    const margin = 8;
    const gap = 6;
    const maxLeft = Math.max(margin, window.innerWidth - measuredWidth - margin);
    const fitsRight = rect.right + gap + measuredWidth <= window.innerWidth - margin;
    const preferredLeft = fitsRight ? rect.right + gap : rect.left - measuredWidth - gap;
    const clampedLeft = Math.max(margin, Math.min(preferredLeft, maxLeft));

    const spaceBelow = window.innerHeight - rect.bottom - gap - margin;
    const spaceAbove = rect.top - gap - margin;
    const openAbove = spaceBelow < measuredHeight && spaceAbove > spaceBelow;
    const rawTop = openAbove ? rect.top - gap - measuredHeight : rect.bottom + gap;
    const maxTop = Math.max(margin, window.innerHeight - measuredHeight - margin);
    const clampedTop = Math.max(margin, Math.min(rawTop, maxTop));
    setPosition({ top: Math.round(clampedTop), left: Math.round(clampedLeft) });
  }, [anchorRef]);

  useLayoutEffect(() => {
    if (!open) return;
    updatePosition();
    const handleScroll = (e: Event) => {
      if (e.target instanceof Node && popoverRef.current?.contains(e.target)) {
        return;
      }
      updatePosition();
    };
    window.addEventListener("resize", updatePosition);
    window.addEventListener("scroll", handleScroll, true);
    return () => {
      window.removeEventListener("resize", updatePosition);
      window.removeEventListener("scroll", handleScroll, true);
    };
  }, [open, updatePosition, memberItems.length, membersLoading, searchQuery]);

  const fetchMembersPage = useCallback(
    async (opts: { query: string; offset: number; append: boolean }) => {
      if (!isCloudMode) return;
      const seq = ++memberReqSeqRef.current;
      const trimmed = opts.query.trim();
      if (opts.append) {
        setMembersLoadingMore(true);
      } else {
        setMembersLoading(true);
      }
      try {
        let nextItems: OrgDirectoryMember[];
        let nextTotal: number;
        if (typeof controlCenterClient.listOrgMembersPaginated === "function") {
          const page = await controlCenterClient.listOrgMembersPaginated({
            query: trimmed || undefined,
            limit: FORWARD_MEMBERS_PAGE_SIZE,
            offset: opts.offset,
            excludeSelf: true
          });
          nextItems = Array.isArray(page?.items) ? page.items : [];
          nextTotal = typeof page?.total === "number" ? page.total : nextItems.length;
        } else {
          const fallback = orgMembersRef.current.filter((m) => {
            if (currentUser?.id && m.userId === currentUser.id) return false;
            if (!trimmed) return true;
            return m.displayName.toLowerCase().includes(trimmed.toLowerCase());
          });
          nextItems = fallback.slice(opts.offset, opts.offset + FORWARD_MEMBERS_PAGE_SIZE);
          nextTotal = fallback.length;
        }
        if (seq !== memberReqSeqRef.current) return;
        const filteredSelf = nextItems.filter(
          (m) => !currentUser?.id || m.userId !== currentUser.id
        );
        setMemberTotal(nextTotal);
        setMemberItems((prev) => {
          if (!opts.append) return filteredSelf;
          const seen = new Set(prev.map((item) => item.userId));
          const merged = [...prev];
          for (const item of filteredSelf) {
            if (!seen.has(item.userId)) {
              seen.add(item.userId);
              merged.push(item);
            }
          }
          return merged;
        });
      } catch {
        if (seq !== memberReqSeqRef.current) return;
        const fallback = orgMembersRef.current.filter((m) => {
          if (currentUser?.id && m.userId === currentUser.id) return false;
          if (!trimmed) return true;
          return m.displayName.toLowerCase().includes(trimmed.toLowerCase());
        });
        const sliced = fallback.slice(opts.offset, opts.offset + FORWARD_MEMBERS_PAGE_SIZE);
        setMemberTotal(fallback.length);
        setMemberItems((prev) => (opts.append ? [...prev, ...sliced] : sliced));
      } finally {
        if (seq === memberReqSeqRef.current) {
          setMembersLoading(false);
          setMembersLoadingMore(false);
        }
      }
    },
    [controlCenterClient, currentUser?.id, isCloudMode]
  );

  useEffect(() => {
    if (!open) {
      memberReqSeqRef.current += 1;
      submittingRef.current = false;
      setSearchQuery("");
      setActiveIndex(0);
      setSubmittingKey(null);
      return;
    }
    if (isCloudMode) {
      void refreshCloudBotsAndMembers();
      void fetchMembersPage({ query: "", offset: 0, append: false });
    }
    searchInputRef.current?.focus();
  }, [fetchMembersPage, isCloudMode, open, refreshCloudBotsAndMembers]);

  const prevQueryRef = useRef("");
  useEffect(() => {
    if (!open || !isCloudMode) {
      prevQueryRef.current = "";
      return;
    }
    if (searchQuery === prevQueryRef.current) return;
    prevQueryRef.current = searchQuery;
    const delay = searchQuery.trim() ? FORWARD_SEARCH_DEBOUNCE_MS : 0;
    const timer = window.setTimeout(() => {
      void fetchMembersPage({ query: searchQuery, offset: 0, append: false });
    }, delay);
    return () => window.clearTimeout(timer);
  }, [fetchMembersPage, isCloudMode, open, searchQuery]);

  const normalizedQuery = searchQuery.trim().toLowerCase();

  const filteredBots = useMemo(() => {
    if (!isCloudMode) return [];
    return bots.filter(
      (b) =>
        b.isOwner !== false &&
        (!normalizedQuery || b.name.toLowerCase().includes(normalizedQuery))
    );
  }, [bots, isCloudMode, normalizedQuery]);

  const filteredGroups = useMemo(() => {
    if (!isCloudMode) return [];
    return sessions.filter(
      (s) =>
        !s.isArchived &&
        s.kind === "group" &&
        (!normalizedQuery || s.title.toLowerCase().includes(normalizedQuery))
    );
  }, [isCloudMode, normalizedQuery, sessions]);

  const filteredDirectSessions = useMemo(() => {
    return sessions.filter((s) => {
      if (s.isArchived || s.isEphemeral) return false;
      if (s.kind === "bot_dm" || s.kind === "user_dm" || s.kind === "group") return false;
      const displayTitle = formatSessionTitleForDisplay(s.title);
      return !normalizedQuery || displayTitle.toLowerCase().includes(normalizedQuery);
    });
  }, [normalizedQuery, sessions]);

  const botsById = useMemo(() => {
    const map = new Map<string, (typeof bots)[number]>();
    for (const bot of bots) {
      map.set(bot.id, bot);
    }
    return map;
  }, [bots]);
  const usersById = useMemo(() => {
    const map = new Map<string, (typeof orgMembers)[number]>();
    for (const member of orgMembers) {
      map.set(member.userId, member);
    }
    return map;
  }, [orgMembers]);

  const allEntries = useMemo<ForwardTargetEntry[]>(() => {
    const entries: ForwardTargetEntry[] = [];
    if (!normalizedQuery || "新对话".includes(normalizedQuery)) {
      entries.push({
        key: "new_chat",
        testId: "forward-target-new-chat",
        target: { kind: "new_chat" },
        label: "新对话"
      });
    }
    for (const bot of filteredBots) {
      entries.push({
        key: `bot:${bot.id}`,
        testId: `forward-target-bot-${bot.id}`,
        target: { kind: "bot", botId: bot.id, label: bot.name },
        label: bot.name
      });
    }
    for (const grp of filteredGroups) {
      entries.push({
        key: `group:${grp.id}`,
        testId: `forward-target-group-${grp.id}`,
        target: { kind: "group", sessionId: grp.id, label: grp.title },
        label: grp.title
      });
    }
    for (const member of memberItems) {
      entries.push({
        key: `user:${member.userId}`,
        testId: `forward-target-user-${member.userId}`,
        target: { kind: "user", userId: member.userId, label: member.displayName },
        label: member.displayName
      });
    }
    for (const sess of filteredDirectSessions) {
      const displayTitle = formatSessionTitleForDisplay(sess.title);
      entries.push({
        key: `session:${sess.id}`,
        testId: `forward-target-session-${sess.id}`,
        target: { kind: "session", sessionId: sess.id, label: displayTitle },
        label: displayTitle
      });
    }
    return entries;
  }, [filteredBots, filteredDirectSessions, filteredGroups, memberItems, normalizedQuery]);

  useEffect(() => {
    setActiveIndex((prev) => (allEntries.length === 0 ? 0 : Math.min(prev, allEntries.length - 1)));
  }, [allEntries.length]);

  useEffect(() => {
    if (!open || allEntries.length === 0) return;
    const activeEl = listRef.current?.querySelector<HTMLElement>(
      `[data-forward-index="${activeIndex}"]`
    );
    activeEl?.scrollIntoView?.({ block: "nearest" });
  }, [activeIndex, allEntries.length, open]);

  const handleClose = useCallback(() => {
    if (submittingRef.current) return;
    onClose();
  }, [onClose]);

  const triggerForward = useCallback(
    async (entry: ForwardTargetEntry) => {
      if (!source || submittingRef.current) return;
      submittingRef.current = true;
      setSubmittingKey(entry.key);
      try {
        const ok = await forwardArtifact(source, entry.target);
        if (ok) {
          onForwarded?.();
          onClose();
        }
      } finally {
        submittingRef.current = false;
        setSubmittingKey(null);
      }
    },
    [forwardArtifact, onClose, onForwarded, source]
  );

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: MouseEvent) => {
      const target = e.target as Node | null;
      if (!target) return;
      if (popoverRef.current?.contains(target)) return;
      if (anchorRef.current?.contains(target)) return;
      handleClose();
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        if (typeof e.stopImmediatePropagation === "function") {
          e.stopImmediatePropagation();
        }
        handleClose();
        anchorRef.current?.focus();
      }
    };
    document.addEventListener("mousedown", onPointerDown);
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [anchorRef, handleClose, open]);

  const handleKeyNavigation = (e: React.KeyboardEvent) => {
    if (e.nativeEvent.isComposing) return;
    if (e.key === "ArrowDown") {
      if (allEntries.length === 0) return;
      e.preventDefault();
      setActiveIndex((prev) => (prev + 1) % allEntries.length);
    } else if (e.key === "ArrowUp") {
      if (allEntries.length === 0) return;
      e.preventDefault();
      setActiveIndex((prev) => (prev - 1 + allEntries.length) % allEntries.length);
    } else if (e.key === "Enter") {
      const target = allEntries[activeIndex];
      if (!target) return;
      e.preventDefault();
      void triggerForward(target);
    }
  };

  const handleListScroll = (e: React.UIEvent<HTMLDivElement>) => {
    if (!isCloudMode || membersLoading || membersLoadingMore || memberItems.length >= memberTotal) {
      return;
    }
    const el = e.currentTarget;
    if (el.scrollHeight - el.scrollTop - el.clientHeight < 48) {
      void fetchMembersPage({
        query: searchQuery,
        offset: memberItems.length,
        append: true
      });
    }
  };

  if (!open || !source || typeof document === "undefined") return null;

  let cursorIndex = 0;
  const nextIndex = () => cursorIndex++;

  return createPortal(
    <div
      ref={popoverRef}
      role="dialog"
      aria-label="转发"
      aria-modal="false"
      tabIndex={-1}
      data-floating-portal="true"
      data-testid="forward-artifact-popover"
      style={{
        position: "fixed",
        top: position.top,
        left: position.left,
        width: FORWARD_POPOVER_WIDTH
      }}
      onKeyDown={handleKeyNavigation}
      className="z-50 flex flex-col rounded-2xl border border-strong bg-elevated text-fg shadow-popover outline-none select-none"
    >
      <div className="flex items-center justify-between px-3.5 pb-2 pt-3">
        <span className="text-sm font-medium text-fg">转发</span>
        <button
          type="button"
          data-testid="forward-popover-close-btn"
          aria-label="关闭"
          onClick={handleClose}
          className="inline-flex h-6 w-6 items-center justify-center rounded-lg text-fg-muted transition hover:bg-hover hover:text-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
        >
          <X className="h-3.5 w-3.5" aria-hidden="true" />
        </button>
      </div>

      <div className="px-3 pb-2">
        <input
          ref={searchInputRef}
          type="text"
          value={searchQuery}
          onChange={(e) => setSearchQuery(e.target.value)}
          placeholder="搜索"
          aria-label="搜索"
          data-testid="forward-search-input"
          className="w-full rounded-xl border border-subtle bg-composer px-3 py-1.5 text-xs text-fg placeholder:text-fg-muted outline-none transition focus:border-strong"
        />
      </div>

      <div
        ref={listRef}
        role="listbox"
        aria-label="转发目标"
        data-testid="forward-target-list"
        onScroll={handleListScroll}
        className="slim-scroll max-h-72 min-h-8 overflow-y-auto px-2 pb-2"
      >
        {membersLoading && allEntries.length === 0 ? (
          <div className="px-2.5 py-4 text-center text-xs text-fg-muted">加载中…</div>
        ) : allEntries.length === 0 ? (
          <div
            data-testid="forward-empty-state"
            className="px-2.5 py-4 text-center text-xs text-fg-muted"
          >
            {normalizedQuery ? "未找到匹配目标" : "暂无可转发目标"}
          </div>
        ) : null}
        {(!normalizedQuery || "新对话".includes(normalizedQuery)) && (() => {
          const idx = nextIndex();
          const entry = allEntries[idx]!;
          const isSelected = idx === activeIndex;
          const isBusy = submittingKey === entry.key;
          return (
            <button
              key={entry.key}
              type="button"
              role="option"
              aria-selected={isSelected}
              data-forward-index={idx}
              data-testid={entry.testId}
              disabled={Boolean(submittingKey)}
              onMouseEnter={() => setActiveIndex(idx)}
              onClick={() => void triggerForward(entry)}
              className={`flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2 text-left text-[13px] transition disabled:opacity-60 ${
                isSelected ? "bg-hover text-fg" : "text-fg hover:bg-hover"
              }`}
            >
              <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-sidebar text-accent">
                {isBusy ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                ) : (
                  <MessageSquarePlus className="h-3.5 w-3.5" aria-hidden="true" />
                )}
              </span>
              <span className="min-w-0 flex-1 truncate font-medium">新对话</span>
            </button>
          );
        })()}

        {filteredBots.length > 0 && (
          <div className="mt-1">
            <div className="px-2.5 py-1 text-[11px] font-medium text-fg-muted">Bot</div>
            {filteredBots.map((bot) => {
              const idx = nextIndex();
              const entry = allEntries[idx]!;
              const isSelected = idx === activeIndex;
              const isBusy = submittingKey === entry.key;
              return (
                <button
                  key={entry.key}
                  type="button"
                  role="option"
                  aria-selected={isSelected}
                  data-forward-index={idx}
                  data-testid={entry.testId}
                  disabled={Boolean(submittingKey)}
                  onMouseEnter={() => setActiveIndex(idx)}
                  onClick={() => void triggerForward(entry)}
                  className={`flex w-full items-center gap-2.5 rounded-xl px-2.5 py-1.5 text-left text-[13px] transition disabled:opacity-60 ${
                    isSelected ? "bg-hover text-fg" : "text-fg hover:bg-hover"
                  }`}
                >
                  <BotAvatarView avatar={bot.avatar} name={bot.name} size="sm" />
                  <span className="min-w-0 flex-1 truncate">{bot.name}</span>
                  <BotIdentityTag />
                  {isBusy && <Loader2 className="h-3 w-3 shrink-0 animate-spin text-accent" aria-hidden="true" />}
                </button>
              );
            })}
          </div>
        )}

        {filteredGroups.length > 0 && (
          <div className="mt-1">
            <div className="px-2.5 py-1 text-[11px] font-medium text-fg-muted">群聊</div>
            {filteredGroups.map((grp) => {
              const idx = nextIndex();
              const entry = allEntries[idx]!;
              const isSelected = idx === activeIndex;
              const isBusy = submittingKey === entry.key;
              return (
                <button
                  key={entry.key}
                  type="button"
                  role="option"
                  aria-selected={isSelected}
                  data-forward-index={idx}
                  data-testid={entry.testId}
                  disabled={Boolean(submittingKey)}
                  onMouseEnter={() => setActiveIndex(idx)}
                  onClick={() => void triggerForward(entry)}
                  className={`flex w-full items-center gap-2.5 rounded-xl px-2.5 py-1.5 text-left text-[13px] transition disabled:opacity-60 ${
                    isSelected ? "bg-hover text-fg" : "text-fg hover:bg-hover"
                  }`}
                >
                  <GroupAvatarView
                    participants={grp.participants ?? []}
                    botsById={botsById}
                    usersById={usersById}
                    size="sm"
                  />
                  <span className="min-w-0 flex-1 truncate">{grp.title}</span>
                  {isBusy && <Loader2 className="h-3 w-3 shrink-0 animate-spin text-accent" aria-hidden="true" />}
                </button>
              );
            })}
          </div>
        )}

        {memberItems.length > 0 && (
          <div className="mt-1">
            <div className="px-2.5 py-1 text-[11px] font-medium text-fg-muted">通讯录</div>
            {memberItems.map((member) => {
              const idx = nextIndex();
              const entry = allEntries[idx]!;
              const isSelected = idx === activeIndex;
              const isBusy = submittingKey === entry.key;
              return (
                <button
                  key={entry.key}
                  type="button"
                  role="option"
                  aria-selected={isSelected}
                  data-forward-index={idx}
                  data-testid={entry.testId}
                  disabled={Boolean(submittingKey)}
                  onMouseEnter={() => setActiveIndex(idx)}
                  onClick={() => void triggerForward(entry)}
                  className={`flex w-full items-center gap-2.5 rounded-xl px-2.5 py-1.5 text-left text-[13px] transition disabled:opacity-60 ${
                    isSelected ? "bg-hover text-fg" : "text-fg hover:bg-hover"
                  }`}
                >
                  <ParticipantAvatarView
                    type="user"
                    seed={member.userId}
                    avatar={member.avatar}
                    name={member.displayName}
                    size="sm"
                  />
                  <span className="min-w-0 flex-1 truncate">{member.displayName}</span>
                  {isBusy && <Loader2 className="h-3 w-3 shrink-0 animate-spin text-accent" aria-hidden="true" />}
                </button>
              );
            })}
          </div>
        )}

        {filteredDirectSessions.length > 0 && (
          <div className="mt-1">
            <div className="px-2.5 py-1 text-[11px] font-medium text-fg-muted">对话</div>
            {filteredDirectSessions.map((sess) => {
              const idx = nextIndex();
              const entry = allEntries[idx]!;
              const isSelected = idx === activeIndex;
              const isBusy = submittingKey === entry.key;
              return (
                <button
                  key={entry.key}
                  type="button"
                  role="option"
                  aria-selected={isSelected}
                  data-forward-index={idx}
                  data-testid={entry.testId}
                  disabled={Boolean(submittingKey)}
                  onMouseEnter={() => setActiveIndex(idx)}
                  onClick={() => void triggerForward(entry)}
                  className={`flex w-full items-center gap-2.5 rounded-xl px-2.5 py-1.5 text-left text-[13px] transition disabled:opacity-60 ${
                    isSelected ? "bg-hover text-fg" : "text-fg hover:bg-hover"
                  }`}
                >
                  <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-sidebar text-fg-secondary">
                    <MessageSquare className="h-3.5 w-3.5" aria-hidden="true" />
                  </span>
                  <span className="min-w-0 flex-1 truncate">{entry.label}</span>
                  {isBusy && <Loader2 className="h-3 w-3 shrink-0 animate-spin text-accent" aria-hidden="true" />}
                </button>
              );
            })}
          </div>
        )}
      </div>
    </div>,
    document.body
  );
};
