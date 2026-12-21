import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { X } from "lucide-react";
import type { OrgDirectoryMember } from "@tracking-harness/protocol";
import { useHarnessStore } from "../store/useHarnessStore.js";
import { ParticipantAvatarView } from "./BotAvatar.js";

const CONTACTS_PAGE_SIZE = 30;
const CONTACTS_POPOVER_WIDTH = 280;
const CONTACTS_SEARCH_DEBOUNCE_MS = 160;

export interface ContactsPopoverProps {
  open: boolean;
  anchorRef: React.RefObject<HTMLElement | null>;
  onClose: () => void;
  onSelectMember: (member: OrgDirectoryMember) => Promise<void> | void;
}

/**
 * 云端通讯录轻量锚定浮动层：无整页遮罩，仅展示同组织其他活跃成员的头像与姓名，
 * 支持安静搜索、服务端分页与键盘筛选，点击成员后直接进入一对一对话并关闭。
 * @author ding.shichen
 */
export const ContactsPopover: React.FC<ContactsPopoverProps> = ({
  open,
  anchorRef,
  onClose,
  onSelectMember
}) => {
  const controlCenterClient = useHarnessStore((s) => s.controlCenterClient);
  const currentUser = useHarnessStore((s) => s.currentUser);
  const orgMembers = useHarnessStore((s) => s.orgMembers);
  const showToast = useHarnessStore((s) => s.showToast);

  const popoverRef = useRef<HTMLDivElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const reqSeqRef = useRef(0);
  const openingMemberRef = useRef(false);

  const [position, setPosition] = useState<{ top: number; left: number }>({
    top: 48,
    left: 220
  });
  const [searchQuery, setSearchQuery] = useState("");
  const [items, setItems] = useState<OrgDirectoryMember[]>([]);
  const [total, setTotal] = useState(0);
  const [initialTotal, setInitialTotal] = useState<number | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [activeIndex, setActiveIndex] = useState(0);

  const updatePosition = useCallback(() => {
    const anchor = anchorRef.current;
    if (!anchor || typeof window === "undefined") return;
    const rect = anchor.getBoundingClientRect();
    const maxLeft = Math.max(8, window.innerWidth - CONTACTS_POPOVER_WIDTH - 8);
    const preferredLeft = rect.right + 6;
    const clampedLeft = Math.max(8, Math.min(preferredLeft, maxLeft));
    const maxTop = Math.max(8, window.innerHeight - 360);
    const clampedTop = Math.max(8, Math.min(rect.bottom + 6, maxTop));
    setPosition({ top: Math.round(clampedTop), left: Math.round(clampedLeft) });
  }, [anchorRef]);

  useLayoutEffect(() => {
    if (!open) return;
    updatePosition();
    window.addEventListener("resize", updatePosition);
    window.addEventListener("scroll", updatePosition, true);
    return () => {
      window.removeEventListener("resize", updatePosition);
      window.removeEventListener("scroll", updatePosition, true);
    };
  }, [open, updatePosition]);

  const fetchMembersPage = useCallback(
    async (opts: { query: string; offset: number; append: boolean }) => {
      const seq = ++reqSeqRef.current;
      const trimmed = opts.query.trim();
      if (opts.append) {
        setLoadingMore(true);
      } else {
        setLoading(true);
      }

      try {
        let nextItems: OrgDirectoryMember[];
        let nextTotal: number;

        if (typeof controlCenterClient.listOrgMembersPaginated === "function") {
          const page = await controlCenterClient.listOrgMembersPaginated({
            query: trimmed || undefined,
            limit: CONTACTS_PAGE_SIZE,
            offset: opts.offset,
            excludeSelf: true
          });
          nextItems = Array.isArray(page?.items) ? page.items : [];
          nextTotal = typeof page?.total === "number" ? page.total : nextItems.length;
        } else {
          const fallback = orgMembers.filter((m) => {
            if (currentUser?.id && m.userId === currentUser.id) return false;
            if (!trimmed) return true;
            return m.displayName.toLowerCase().includes(trimmed.toLowerCase());
          });
          nextItems = fallback.slice(opts.offset, opts.offset + CONTACTS_PAGE_SIZE);
          nextTotal = fallback.length;
        }

        if (seq !== reqSeqRef.current) return;

        const filteredSelf = nextItems.filter(
          (m) => !currentUser?.id || m.userId !== currentUser.id
        );
        setTotal(nextTotal);
        if (!trimmed && opts.offset === 0) {
          setInitialTotal(nextTotal);
        }
        setItems((prev) => {
          if (!opts.append) return filteredSelf;
          const existingIds = new Set(prev.map((p) => p.userId));
          const merged = [...prev];
          for (const item of filteredSelf) {
            if (!existingIds.has(item.userId)) {
              existingIds.add(item.userId);
              merged.push(item);
            }
          }
          return merged;
        });
        if (!opts.append) {
          setActiveIndex(0);
        }
      } catch {
        if (seq !== reqSeqRef.current) return;
        const fallback = orgMembers.filter((m) => {
          if (currentUser?.id && m.userId === currentUser.id) return false;
          if (!trimmed) return true;
          return m.displayName.toLowerCase().includes(trimmed.toLowerCase());
        });
        const sliced = fallback.slice(opts.offset, opts.offset + CONTACTS_PAGE_SIZE);
        setTotal(fallback.length);
        if (!trimmed && opts.offset === 0) {
          setInitialTotal(fallback.length);
        }
        setItems((prev) => (opts.append ? [...prev, ...sliced] : sliced));
      } finally {
        if (seq === reqSeqRef.current) {
          setLoading(false);
          setLoadingMore(false);
        }
      }
    },
    [controlCenterClient, currentUser?.id, orgMembers]
  );

  // 打开时重置查询并加载首页
  useEffect(() => {
    if (!open) {
      reqSeqRef.current += 1;
      setSearchQuery("");
      setActiveIndex(0);
      setInitialTotal(null);
      return;
    }
    void fetchMembersPage({ query: "", offset: 0, append: false });
  }, [open, fetchMembersPage]);

  // 搜索词变更防抖请求服务端过滤
  const prevQueryRef = useRef("");
  useEffect(() => {
    if (!open) {
      prevQueryRef.current = "";
      return;
    }
    if (searchQuery === prevQueryRef.current) return;
    prevQueryRef.current = searchQuery;
    const delay = searchQuery.trim() ? CONTACTS_SEARCH_DEBOUNCE_MS : 0;
    const timer = window.setTimeout(() => {
      void fetchMembersPage({ query: searchQuery, offset: 0, append: false });
    }, delay);
    return () => window.clearTimeout(timer);
  }, [open, searchQuery, fetchMembersPage]);

  const showSearchInput = (initialTotal ?? total) > 0 || searchQuery.length > 0;

  // 打开且有搜索框时聚焦搜索框，否则聚焦浮动层以响应键盘 Esc/导航
  useEffect(() => {
    if (!open) return;
    if (showSearchInput) {
      searchInputRef.current?.focus();
    } else {
      popoverRef.current?.focus();
    }
  }, [open, showSearchInput]);

  // 键盘上下滚动保持高亮项可见
  useEffect(() => {
    if (!open || items.length === 0) return;
    const activeEl = listRef.current?.querySelector<HTMLElement>(
      `[data-contact-index="${activeIndex}"]`
    );
    activeEl?.scrollIntoView?.({ block: "nearest" });
  }, [open, activeIndex, items.length]);

  const handleClose = useCallback(() => {
    onClose();
  }, [onClose]);

  const triggerSelect = useCallback(
    async (member: OrgDirectoryMember) => {
      if (openingMemberRef.current) return;
      openingMemberRef.current = true;
      onClose();
      try {
        await onSelectMember(member);
      } catch (err) {
        showToast(err instanceof Error ? err.message : "打开对话失败");
      } finally {
        openingMemberRef.current = false;
      }
    },
    [onClose, onSelectMember, showToast]
  );

  // 点击层外关闭 & Esc 关闭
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
  }, [open, anchorRef, handleClose]);

  const handleKeyNavigation = (e: React.KeyboardEvent) => {
    if (e.nativeEvent.isComposing) return;
    if (e.key === "ArrowDown") {
      if (items.length === 0) return;
      e.preventDefault();
      setActiveIndex((prev) => (prev + 1) % items.length);
    } else if (e.key === "ArrowUp") {
      if (items.length === 0) return;
      e.preventDefault();
      setActiveIndex((prev) => (prev - 1 + items.length) % items.length);
    } else if (e.key === "Enter") {
      const target = items[activeIndex];
      if (!target) return;
      e.preventDefault();
      void triggerSelect(target);
    }
  };

  const handleListScroll = (e: React.UIEvent<HTMLDivElement>) => {
    if (loading || loadingMore || items.length >= total) return;
    const el = e.currentTarget;
    if (el.scrollHeight - el.scrollTop - el.clientHeight < 48) {
      void fetchMembersPage({
        query: searchQuery,
        offset: items.length,
        append: true
      });
    }
  };

  if (!open || typeof document === "undefined") return null;

  return createPortal(
    <div
      ref={popoverRef}
      role="dialog"
      aria-label="通讯录"
      aria-modal="false"
      tabIndex={-1}
      data-testid="contacts-popover"
      style={{
        position: "fixed",
        top: position.top,
        left: position.left,
        width: CONTACTS_POPOVER_WIDTH
      }}
      onKeyDown={handleKeyNavigation}
      className="z-50 flex flex-col rounded-2xl border border-strong bg-elevated text-fg shadow-popover outline-none select-none"
    >
      <div className="flex items-center justify-between px-3.5 pb-2 pt-3">
        <span className="text-sm font-medium text-fg">通讯录</span>
        <button
          type="button"
          data-testid="contacts-popover-close-btn"
          aria-label="关闭"
          onClick={handleClose}
          className="inline-flex h-6 w-6 items-center justify-center rounded-lg text-fg-muted transition hover:bg-hover hover:text-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
        >
          <X className="h-3.5 w-3.5" aria-hidden="true" />
        </button>
      </div>

      {showSearchInput && (
        <div className="px-3 pb-2">
          <input
            ref={searchInputRef}
            type="text"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="搜索"
            aria-label="搜索"
            data-testid="contacts-search-input"
            className="w-full rounded-xl border border-subtle bg-composer px-3 py-1.5 text-xs text-fg placeholder:text-fg-muted outline-none transition focus:border-strong"
          />
        </div>
      )}

      <div
        ref={listRef}
        role="listbox"
        aria-label="通讯录成员"
        data-testid="contacts-member-list"
        onScroll={handleListScroll}
        className="slim-scroll max-h-72 min-h-8 overflow-y-auto px-2 pb-2"
      >
        {loading && items.length === 0 ? (
          <div className="px-2.5 py-4 text-center text-xs text-fg-muted">加载中…</div>
        ) : items.length === 0 ? (
          <div className="px-2.5 py-4 text-center text-xs text-fg-muted">
            {searchQuery.trim() ? "没有匹配的成员" : "暂无联系人"}
          </div>
        ) : (
          items.map((member, index) => {
            const isSelected = index === activeIndex;
            return (
              <button
                key={member.userId}
                type="button"
                role="option"
                aria-selected={isSelected}
                data-contact-index={index}
                data-testid={`contacts-member-item-${member.userId}`}
                onMouseEnter={() => setActiveIndex(index)}
                onClick={() => void triggerSelect(member)}
                className={`flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2 text-left text-[13px] transition ${
                  isSelected ? "bg-hover text-fg" : "text-fg hover:bg-hover"
                }`}
              >
                <ParticipantAvatarView
                  type="user"
                  seed={member.userId}
                  avatar={member.avatar}
                  name={member.displayName}
                  size="md"
                />
                <span className="min-w-0 flex-1 truncate">{member.displayName}</span>
              </button>
            );
          })
        )}
      </div>
    </div>,
    document.body
  );
};
