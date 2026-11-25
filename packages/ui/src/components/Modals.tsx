import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  Archive,
  Bot,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  Eye,
  EyeOff,
  FileText,
  Loader2,
  MessageSquare,
  Pause,
  Pencil,
  Play,
  Plug,
  Plus,
  RefreshCw,
  Search,
  SlidersHorizontal,
  Sparkles,
  Terminal,
  Trash2,
  User,
  X
} from "lucide-react";
import {
  findHighlightRanges,
  validateCronExpression,
  type LlmProviderId,
  type McpServerConfig,
  type ProviderConfig,
  type ReasoningEffort,
  type RoutineDefinition,
  type SearchMatchRange,
  type SessionSearchHitKind,
  type SessionSearchResultItem,
  type SessionSearchScope,
  type SessionSearchSubHit
} from "@tracking-harness/protocol";
import { useHarnessStore, type SessionLocateTarget } from "../store/useHarnessStore.js";
import {
  buildEditableContextMenuItems,
  isTextEditableElement,
  useOptionalContextMenu
} from "./ContextMenu.js";
import { ControlCenterProvidersSection } from "./ControlCenterSettingsSection.js";
import { AppearancePreferencesSection } from "./AppearancePreferencesSection.js";
import { CustomizeMemorySection, CustomizeSkillsSection } from "./CustomizeSections.js";
import {
  CustomModelEditorForm,
  ModelCapabilityBadges,
  ModelCatalogSyncBar
} from "./ModelMetadataPanel.js";

const FOCUSABLE_SELECTOR = [
  "a[href]",
  "area[href]",
  "button:not([disabled])",
  'input:not([disabled]):not([type="hidden"])',
  "select:not([disabled])",
  "textarea:not([disabled])",
  "summary",
  '[tabindex]:not([tabindex="-1"])',
  '[contenteditable]:not([contenteditable="false"])'
].join(", ");

const IGNORED_BODY_TAGS = new Set(["SCRIPT", "STYLE", "LINK", "META", "NOSCRIPT", "TEMPLATE"]);

interface SavedBackgroundState {
  inert: boolean;
  hadInertAttr: boolean;
  ariaHidden: string | null;
}

const modalStack: HTMLElement[] = [];
const savedBackgroundStates = new Map<HTMLElement, SavedBackgroundState>();

function isElementVisibleForFocus(el: HTMLElement, boundary: HTMLElement): boolean {
  let cur: HTMLElement | null = el;
  while (cur) {
    if (cur.hasAttribute("hidden") || cur.hasAttribute("inert")) {
      return false;
    }
    const style = window.getComputedStyle(cur);
    if (style.display === "none" || style.visibility === "hidden") {
      return false;
    }
    if (cur === boundary) break;
    cur = cur.parentElement;
  }
  return true;
}

function getFocusableElements(container: HTMLElement): HTMLElement[] {
  const candidates = Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR));
  return candidates.filter((el) => {
    if (el.hasAttribute("disabled") || el.closest("[disabled], [inert]")) {
      return false;
    }
    const rawTabIndex = el.getAttribute("tabindex");
    if (rawTabIndex !== null) {
      const parsed = Number(rawTabIndex);
      if (!Number.isFinite(parsed) || parsed < 0) return false;
    } else if (el.tabIndex < 0 && !el.isContentEditable && el.tagName !== "SUMMARY") {
      return false;
    }
    return isElementVisibleForFocus(el, container);
  });
}

function restoreBackgroundElementState(el: HTMLElement): void {
  const prev = savedBackgroundStates.get(el);
  if (!prev) return;
  savedBackgroundStates.delete(el);
  el.inert = prev.inert;
  if (prev.hadInertAttr) {
    el.setAttribute("inert", "");
  } else {
    el.removeAttribute("inert");
  }
  if (prev.ariaHidden === null) {
    el.removeAttribute("aria-hidden");
  } else {
    el.setAttribute("aria-hidden", prev.ariaHidden);
  }
}

/**
 * 同步模态框打开期间的背景 DOM 隔离（inert + aria-hidden），
 * 仅保留栈顶模态框和上下文菜单可交互，防止键盘焦点与读屏器逃逸到背景工作台。
 * @author ding.shichen
 */
function syncModalBackgroundIsolation(): void {
  if (typeof document === "undefined") return;
  const topModal = modalStack[modalStack.length - 1] ?? null;
  if (!topModal) {
    for (const el of Array.from(savedBackgroundStates.keys())) {
      restoreBackgroundElementState(el);
    }
    return;
  }

  for (const child of Array.from(document.body.children)) {
    if (!(child instanceof HTMLElement)) continue;
    if (IGNORED_BODY_TAGS.has(child.tagName)) continue;
    if (child === topModal || child.hasAttribute("data-context-menu-portal")) {
      restoreBackgroundElementState(child);
      continue;
    }
    if (!savedBackgroundStates.has(child)) {
      const hadInertAttr = child.hasAttribute("inert");
      const inertProp = (child as unknown as { inert?: boolean }).inert;
      savedBackgroundStates.set(child, {
        inert: typeof inertProp === "boolean" ? inertProp : hadInertAttr,
        hadInertAttr,
        ariaHidden: child.getAttribute("aria-hidden")
      });
    }
    child.inert = true;
    child.setAttribute("inert", "");
    child.setAttribute("aria-hidden", "true");
  }
}

export const ModalBackdrop: React.FC<{
  title: string;
  onClose: () => void;
  maxWidthClass?: string;
  children: React.ReactNode;
}> = ({ title, onClose, maxWidthClass = "max-w-2xl", children }) => {
  const ctxMenu = useOptionalContextMenu();
  const showToast = useHarnessStore((s) => s.showToast);

  const backdropRef = useRef<HTMLDivElement>(null);
  const dialogRef = useRef<HTMLDivElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  // 在 React 提交 DOM（包括子控件 autoFocus）前捕获打开弹窗时的触发元素
  const previousFocusRef = useRef<HTMLElement | null | undefined>(undefined);
  if (previousFocusRef.current === undefined && typeof document !== "undefined") {
    const active = document.activeElement;
    previousFocusRef.current = active instanceof HTMLElement ? active : null;
  }
  const initialFocusTargetRef = useRef<HTMLElement | null>(null);

  useLayoutEffect(() => {
    const backdrop = backdropRef.current;
    const dialog = dialogRef.current;
    if (!backdrop || !dialog) return;

    modalStack.push(backdrop);
    syncModalBackgroundIsolation();

    const active = document.activeElement;
    if (
      !initialFocusTargetRef.current &&
      active instanceof HTMLElement &&
      dialog.contains(active) &&
      active !== dialog
    ) {
      initialFocusTargetRef.current = active;
    }

    let target: HTMLElement | null = initialFocusTargetRef.current;
    if (!target || !target.isConnected || !dialog.contains(target)) {
      const bodyFocusables = bodyRef.current ? getFocusableElements(bodyRef.current) : [];
      const dialogFocusables = getFocusableElements(dialog);
      target = bodyFocusables[0] ?? dialogFocusables[0] ?? dialog;
    }
    if (document.activeElement !== target) {
      target.focus({ preventScroll: true });
    }

    return () => {
      const idx = modalStack.lastIndexOf(backdrop);
      if (idx !== -1) {
        modalStack.splice(idx, 1);
      }
      // 先解除背景节点的 inert，否则焦点无法归还给原触发按钮
      syncModalBackgroundIsolation();

      const prev = previousFocusRef.current;
      const currentActive = document.activeElement;
      const shouldRestore =
        prev instanceof HTMLElement &&
        prev !== document.body &&
        prev.isConnected &&
        !prev.closest("[inert]") &&
        (!currentActive || currentActive === document.body || dialog.contains(currentActive));
      if (shouldRestore) {
        prev.focus({ preventScroll: true });
      }
    };
  }, []);

  // Esc 关闭；Tab / Shift+Tab 焦点圈定；拦截意外落到弹窗外的焦点
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const backdrop = backdropRef.current;
      const dialog = dialogRef.current;
      if (!backdrop || !dialog) return;
      if (modalStack[modalStack.length - 1] !== backdrop) return;
      if (e.isComposing) return;

      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        if (typeof e.stopImmediatePropagation === "function") {
          e.stopImmediatePropagation();
        }
        onCloseRef.current();
        return;
      }

      if (e.key === "Tab") {
        const focusables = getFocusableElements(dialog);
        if (focusables.length === 0) {
          e.preventDefault();
          dialog.focus({ preventScroll: true });
          return;
        }
        const first = focusables[0]!;
        const last = focusables[focusables.length - 1]!;
        const active = document.activeElement;
        const activeIdx = active instanceof HTMLElement ? focusables.indexOf(active) : -1;

        if (e.shiftKey) {
          if (activeIdx <= 0) {
            e.preventDefault();
            last.focus({ preventScroll: true });
          }
        } else if (activeIdx === -1 || activeIdx >= focusables.length - 1) {
          e.preventDefault();
          first.focus({ preventScroll: true });
        }
      }
    };

    const onFocusIn = (e: FocusEvent) => {
      const backdrop = backdropRef.current;
      const dialog = dialogRef.current;
      if (!backdrop || !dialog) return;
      if (modalStack[modalStack.length - 1] !== backdrop) return;

      const target = e.target;
      if (target instanceof Node) {
        if (dialog.contains(target)) return;
        if (
          target instanceof Element &&
          target.closest('[data-context-menu-portal="true"]')
        ) {
          return;
        }
      }
      const focusables = getFocusableElements(dialog);
      (focusables[0] ?? dialog).focus({ preventScroll: true });
    };

    window.addEventListener("keydown", onKeyDown);
    document.addEventListener("focusin", onFocusIn);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      document.removeEventListener("focusin", onFocusIn);
    };
  }, []);

  // 点击遮罩（非弹窗本体）关闭。用 mousedown 避免拖选文本松手落在遮罩上误关。
  const overlay = (
    <div
      ref={backdropRef}
      data-modal-backdrop="true"
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/35 p-4 backdrop-blur-[2px]"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
      onContextMenu={(e) => {
        e.preventDefault();
        e.stopPropagation();
        if (!ctxMenu) return;
        const editable = isTextEditableElement(e.target);
        if (editable) {
          ctxMenu.openContextMenu(
            e,
            buildEditableContextMenuItems(editable, { onToast: showToast })
          );
        } else {
          const selected = window.getSelection()?.toString().trim() ?? "";
          if (selected) {
            ctxMenu.openContextMenu(e, [
              {
                id: "modal-copy",
                label: "复制",
                shortcut: "Ctrl+C",
                onSelect: () => {
                  void navigator.clipboard?.writeText(selected);
                  showToast("已复制到剪贴板");
                }
              }
            ]);
          } else {
            ctxMenu.closeContextMenu();
          }
        }
      }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-label={title}
        tabIndex={-1}
        className={`flex max-h-[85vh] w-full ${maxWidthClass} flex-col overflow-hidden rounded-2xl outline-none`}
        style={{
          backgroundColor: "var(--bg-elevated)",
          color: "var(--text-primary)",
          border: "1px solid var(--border-strong)",
          boxShadow: "var(--shadow-popover)"
        }}
      >
        <header
          className="flex items-center justify-between px-5 py-3.5"
          style={{ borderBottom: "1px solid var(--border-subtle)" }}
        >
          <h2 className="text-sm font-semibold">{title}</h2>
          <button
            type="button"
            aria-label="Close modal"
            onClick={onClose}
            className="rounded-lg p-1 hover:bg-[var(--bg-hover)]"
          >
            <X className="h-4 w-4" />
          </button>
        </header>
        <div ref={bodyRef} className="slim-scroll flex-1 overflow-y-auto p-5 text-xs">
          {children}
        </div>
      </div>
    </div>
  );

  return typeof document !== "undefined" ? createPortal(overlay, document.body) : overlay;
};

const SEARCH_SCOPE_OPTIONS: ReadonlyArray<{ id: SessionSearchScope; label: string }> = [
  { id: "all", label: "All" },
  { id: "messages", label: "Messages" },
  { id: "artifacts", label: "Artifacts" },
  { id: "tools", label: "Tools" },
  { id: "title", label: "Titles" }
];

const HIT_KIND_META: Record<
  SessionSearchHitKind,
  { label: string; Icon: React.FC<{ className?: string; style?: React.CSSProperties }> }
> = {
  title: { label: "Title", Icon: FileText },
  user_message: { label: "User", Icon: User },
  assistant_message: { label: "Assistant", Icon: Bot },
  tool_output: { label: "Tool", Icon: Terminal },
  artifact: { label: "Artifact", Icon: Sparkles }
};

function renderHighlightedSegments(
  text: string,
  ranges: readonly SearchMatchRange[]
): React.ReactNode {
  if (!text) return null;
  if (ranges.length === 0) return text;

  const nodes: React.ReactNode[] = [];
  let cursor = 0;
  ranges.forEach(([start, end], idx) => {
    const safeStart = Math.max(cursor, Math.min(start, text.length));
    const safeEnd = Math.max(safeStart, Math.min(end, text.length));
    if (safeStart > cursor) {
      nodes.push(<React.Fragment key={`t-${idx}`}>{text.slice(cursor, safeStart)}</React.Fragment>);
    }
    if (safeEnd > safeStart) {
      nodes.push(
        <mark
          key={`m-${idx}`}
          className="rounded-sm px-0.5 font-medium"
          style={{
            backgroundColor: "var(--accent-soft)",
            color: "var(--accent)"
          }}
        >
          {text.slice(safeStart, safeEnd)}
        </mark>
      );
    }
    cursor = safeEnd;
  });
  if (cursor < text.length) {
    nodes.push(<React.Fragment key="tail">{text.slice(cursor)}</React.Fragment>);
  }
  return nodes;
}

function formatSearchTimestamp(iso: string): string {
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return "";
  const diffMs = Date.now() - ts;
  if (diffMs >= 0 && diffMs < 60_000) return "Just now";
  const d = new Date(ts);
  const now = new Date();
  if (d.toDateString() === now.toDateString()) {
    return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  }
  return d.toLocaleDateString([], { month: "short", day: "numeric" });
}

export const SearchModal: React.FC = () => {
  const { searchModalOpen, setModalOpen, sessions, selectSession, searchSessions } =
    useHarnessStore();
  const [query, setQuery] = useState("");
  const [scope, setScope] = useState<SessionSearchScope>("all");
  const [includeArchived, setIncludeArchived] = useState(true);
  const [results, setResults] = useState<SessionSearchResultItem[]>([]);
  const [total, setTotal] = useState(0);
  const [hasMore, setHasMore] = useState(false);
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [activeIndex, setActiveIndex] = useState(0);
  const [searchedQuery, setSearchedQuery] = useState("");
  const inputRef = useRef<HTMLInputElement>(null);
  const reqSeqRef = useRef(0);
  const lastSearchKeyRef = useRef<string>("");
  const prevQueryRef = useRef<string>("");

  const trimmedQuery = query.trim();
  const PAGE_SIZE = 20;

  const executeSearch = React.useCallback(
    async (
      targetQuery: string,
      targetScope: SessionSearchScope,
      targetArchived: boolean,
      offset = 0,
      append = false
    ) => {
      const clean = targetQuery.trim();
      if (!clean) {
        reqSeqRef.current += 1;
        setResults([]);
        setTotal(0);
        setHasMore(false);
        setLoading(false);
        setLoadingMore(false);
        setError(null);
        setSearchedQuery("");
        lastSearchKeyRef.current = "";
        return;
      }

      const reqSeq = ++reqSeqRef.current;
      if (append) {
        setLoadingMore(true);
      } else {
        setLoading(true);
      }
      setError(null);

      try {
        const res = await searchSessions({
          query: clean,
          scope: targetScope,
          includeArchived: targetArchived,
          limit: PAGE_SIZE,
          offset
        });
        if (reqSeq !== reqSeqRef.current) return;
        const nextItems = Array.isArray(res?.items) ? res.items : [];
        setResults((prev) => (append ? [...prev, ...nextItems] : nextItems));
        setTotal(typeof res?.total === "number" ? res.total : nextItems.length);
        setHasMore(Boolean(res?.hasMore));
        setSearchedQuery(clean);
        lastSearchKeyRef.current = `${clean}\0${targetScope}\0${targetArchived}`;
        if (!append) {
          setActiveIndex(0);
        }
      } catch (err) {
        if (reqSeq !== reqSeqRef.current) return;
        setError(err instanceof Error ? err.message : String(err));
        if (!append) {
          setResults([]);
          setTotal(0);
          setHasMore(false);
        }
      } finally {
        if (reqSeq === reqSeqRef.current) {
          setLoading(false);
          setLoadingMore(false);
        }
      }
    },
    [searchSessions]
  );

  // 打开搜索框且已有关键词时执行检索：文本输入防抖 200ms，切换范围/归档过滤立即触发
  useEffect(() => {
    if (!searchModalOpen) {
      reqSeqRef.current += 1;
      setLoading(false);
      setLoadingMore(false);
      setError(null);
      return;
    }

    if (!trimmedQuery) {
      prevQueryRef.current = "";
      reqSeqRef.current += 1;
      setResults([]);
      setTotal(0);
      setHasMore(false);
      setLoading(false);
      setLoadingMore(false);
      setError(null);
      setSearchedQuery("");
      setActiveIndex(0);
      lastSearchKeyRef.current = "";
      return;
    }

    const queryChanged = trimmedQuery !== prevQueryRef.current;
    prevQueryRef.current = trimmedQuery;
    const delayMs = queryChanged ? 200 : 0;

    const timer = setTimeout(() => {
      void executeSearch(trimmedQuery, scope, includeArchived, 0, false);
    }, delayMs);
    return () => clearTimeout(timer);
  }, [searchModalOpen, trimmedQuery, scope, includeArchived, executeSearch]);

  if (!searchModalOpen) return null;

  const recentSessions = sessions
    .filter((s) => includeArchived || !s.isArchived)
    .slice(0, PAGE_SIZE);

  const navigateToResult = (sessionId: string, target?: SessionLocateTarget) => {
    setModalOpen("search", false);
    void selectSession(sessionId, true, target);
  };

  const handleInputKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.nativeEvent.isComposing) return;
    const listLen = trimmedQuery ? results.length : recentSessions.length;

    if (e.key === "ArrowDown") {
      if (listLen === 0) return;
      e.preventDefault();
      setActiveIndex((prev) => (prev + 1) % listLen);
      return;
    }
    if (e.key === "ArrowUp") {
      if (listLen === 0) return;
      e.preventDefault();
      setActiveIndex((prev) => (prev - 1 + listLen) % listLen);
      return;
    }
    if (e.key === "Enter") {
      e.preventDefault();
      if (!trimmedQuery) {
        const recent = recentSessions[activeIndex] ?? recentSessions[0];
        if (recent) navigateToResult(recent.id);
        return;
      }
      const expectedKey = `${trimmedQuery}\0${scope}\0${includeArchived}`;
      if (lastSearchKeyRef.current !== expectedKey || loading) {
        void executeSearch(trimmedQuery, scope, includeArchived, 0, false);
        return;
      }
      const picked = results[activeIndex] ?? results[0];
      if (picked) {
        navigateToResult(picked.sessionId, {
          hitKind: picked.hitKind,
          messageId: picked.messageId,
          artifactId: picked.artifactId,
          toolCallId: picked.toolCallId,
          query: searchedQuery || trimmedQuery
        });
      }
    }
  };

  const renderSubHitButton = (
    item: SessionSearchResultItem,
    sub: SessionSearchSubHit,
    idx: number
  ) => {
    const meta = HIT_KIND_META[sub.hitKind];
    const SubIcon = meta.Icon;
    const label =
      sub.hitKind === "artifact" && sub.artifactTitle
        ? sub.artifactTitle
        : sub.hitKind === "tool_output" && sub.toolName
          ? sub.toolName
          : meta.label;
    return (
      <button
        key={`${item.sessionId}-sub-${idx}`}
        type="button"
        onClick={() =>
          navigateToResult(item.sessionId, {
            hitKind: sub.hitKind,
            messageId: sub.messageId,
            artifactId: sub.artifactId,
            toolCallId: sub.toolCallId,
            query: searchedQuery || trimmedQuery
          })
        }
        className="inline-flex max-w-full items-center gap-1 rounded-md px-2 py-0.5 text-[11px] transition hover:bg-[var(--bg-hover)]"
        style={{
          backgroundColor: "var(--bg-sidebar)",
          border: "1px solid var(--border-subtle)",
          color: "var(--text-secondary)"
        }}
        title={`Jump to ${meta.label}: ${sub.snippet}`}
      >
        <SubIcon className="h-3 w-3 shrink-0" style={{ color: "var(--accent)" }} />
        <span className="truncate">{label}</span>
      </button>
    );
  };

  return (
    <ModalBackdrop title="Search Conversations" onClose={() => setModalOpen("search", false)}>
      <div className="relative mb-2.5">
        <Search
          className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2"
          style={{ color: "var(--text-muted)" }}
          aria-hidden="true"
        />
        <input
          ref={inputRef}
          data-testid="search-modal-input"
          type="text"
          autoFocus
          aria-label="Search conversations"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={handleInputKeyDown}
          placeholder="Search conversations, messages, tools, or artifacts..."
          className="w-full rounded-xl py-2 pl-9 pr-8 text-xs outline-none"
          style={{
            backgroundColor: "var(--bg-composer)",
            border: "1px solid var(--border-subtle)",
            color: "var(--text-primary)"
          }}
        />
        {query.length > 0 && (
          <button
            type="button"
            aria-label="Clear search"
            title="Clear search"
            onClick={() => {
              setQuery("");
              inputRef.current?.focus();
            }}
            className="absolute right-2 top-1/2 -translate-y-1/2 rounded-md p-1 transition hover:bg-[var(--bg-hover)]"
            style={{ color: "var(--text-muted)" }}
          >
            <X className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
        )}
      </div>

      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <div role="group" aria-label="Search scope" className="flex flex-wrap items-center gap-1">
          {SEARCH_SCOPE_OPTIONS.map((opt) => {
            const active = scope === opt.id;
            return (
              <button
                key={opt.id}
                type="button"
                aria-pressed={active}
                data-search-scope={opt.id}
                onClick={() => setScope(opt.id)}
                className="rounded-full px-2.5 py-1 text-[11px] font-medium transition"
                style={{
                  backgroundColor: active ? "var(--accent-soft)" : "var(--bg-sidebar)",
                  color: active ? "var(--accent)" : "var(--text-secondary)",
                  border: active
                    ? "1px solid var(--accent)"
                    : "1px solid var(--border-subtle)"
                }}
              >
                {opt.label}
              </button>
            );
          })}
        </div>

        <button
          type="button"
          aria-pressed={includeArchived}
          title="Include archived conversations in search"
          onClick={() => setIncludeArchived((v) => !v)}
          className="inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-[11px] transition"
          style={{
            backgroundColor: includeArchived ? "var(--bg-hover)" : "transparent",
            color: includeArchived ? "var(--text-primary)" : "var(--text-muted)",
            border: "1px solid var(--border-subtle)"
          }}
        >
          <Archive className="h-3 w-3" aria-hidden="true" />
          <span>Archived</span>
        </button>
      </div>

      {trimmedQuery && (
        <div
          className="mb-2 flex items-center justify-between text-[11px]"
          style={{ color: "var(--text-muted)" }}
        >
          <span role="status" aria-live="polite">
            {loading
              ? "Searching conversations..."
              : error
                ? "Search unavailable"
                : `${total} matching ${total === 1 ? "conversation" : "conversations"}`}
          </span>
          {loading && <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />}
        </div>
      )}

      {error && (
        <div
          role="alert"
          className="mb-3 flex items-center justify-between gap-2 rounded-xl px-3 py-2 text-xs"
          style={{
            backgroundColor: "var(--diff-del-bg)",
            border: "1px solid var(--diff-del-fg)",
            color: "var(--diff-del-fg)"
          }}
        >
          <span className="min-w-0 break-words">{error}</span>
          <button
            type="button"
            onClick={() => void executeSearch(trimmedQuery, scope, includeArchived, 0, false)}
            className="shrink-0 rounded-lg px-2 py-1 text-[11px] font-medium hover:opacity-85"
            style={{ backgroundColor: "var(--bg-elevated)", color: "var(--text-primary)" }}
          >
            Retry
          </button>
        </div>
      )}

      {!trimmedQuery ? (
        <div className="space-y-1">
          <div
            className="mb-1.5 flex items-center justify-between px-1 text-[11px]"
            style={{ color: "var(--text-muted)" }}
          >
            <span>Recent conversations</span>
            <span>Search titles, messages, tools & artifacts</span>
          </div>
          {recentSessions.length === 0 ? (
            <div
              className="rounded-xl px-3 py-6 text-center text-xs"
              style={{ color: "var(--text-muted)" }}
            >
              No conversations yet.
            </div>
          ) : (
            recentSessions.map((s, idx) => (
              <button
                key={s.id}
                type="button"
                onClick={() => navigateToResult(s.id)}
                className="flex w-full items-center justify-between gap-2 rounded-xl px-3 py-2 text-left transition hover:bg-[var(--bg-hover)]"
                style={{
                  backgroundColor: idx === activeIndex ? "var(--bg-hover)" : "transparent"
                }}
              >
                <div className="flex min-w-0 items-center gap-2">
                  <MessageSquare
                    className="h-3.5 w-3.5 shrink-0"
                    style={{ color: "var(--text-muted)" }}
                    aria-hidden="true"
                  />
                  <span className="truncate font-medium" style={{ color: "var(--text-primary)" }}>
                    {s.title}
                  </span>
                  {s.isArchived && (
                    <span
                      className="shrink-0 rounded-full px-1.5 py-0.5 text-[10px]"
                      style={{
                        backgroundColor: "var(--bg-sidebar)",
                        color: "var(--text-muted)"
                      }}
                    >
                      Archived
                    </span>
                  )}
                </div>
                <span className="font-code shrink-0 text-[11px]" style={{ color: "var(--text-muted)" }}>
                  {s.workbenchMode}
                </span>
              </button>
            ))
          )}
        </div>
      ) : (
        <div className="space-y-2" data-testid="search-results-list">
          {!loading && !error && results.length === 0 && (
            <div
              data-testid="search-empty-state"
              className="rounded-xl px-3 py-6 text-center text-xs"
              style={{
                backgroundColor: "var(--bg-sidebar)",
                border: "1px solid var(--border-subtle)",
                color: "var(--text-muted)"
              }}
            >
              No matching conversations, messages, tools, or artifacts found for &ldquo;{trimmedQuery}&rdquo;.
            </div>
          )}

          {results.map((item, idx) => {
            const meta = HIT_KIND_META[item.hitKind];
            const HitIcon = meta.Icon;
            const titleRanges = findHighlightRanges(
              item.sessionTitle,
              searchedQuery || trimmedQuery
            );
            const extraHits = (item.hits ?? []).slice(1);
            const isSelected = idx === activeIndex;

            return (
              <div
                key={item.sessionId}
                data-testid={`search-result-${item.sessionId}`}
                className="rounded-xl transition"
                style={{
                  backgroundColor: isSelected ? "var(--bg-hover)" : "var(--bg-composer)",
                  border: isSelected
                    ? "1px solid var(--accent)"
                    : "1px solid var(--border-subtle)"
                }}
              >
                <button
                  type="button"
                  onClick={() =>
                    navigateToResult(item.sessionId, {
                      hitKind: item.hitKind,
                      messageId: item.messageId,
                      artifactId: item.artifactId,
                      toolCallId: item.toolCallId,
                      query: searchedQuery || trimmedQuery
                    })
                  }
                  className="flex w-full flex-col gap-1.5 rounded-xl px-3 py-2.5 text-left"
                >
                  <div className="flex w-full items-center justify-between gap-2">
                    <div className="flex min-w-0 items-center gap-2">
                      <HitIcon
                        className="h-3.5 w-3.5 shrink-0"
                        style={{ color: "var(--accent)" }}
                        aria-hidden="true"
                      />
                      <span
                        className="truncate text-xs font-semibold"
                        style={{ color: "var(--text-primary)" }}
                      >
                        {renderHighlightedSegments(item.sessionTitle, titleRanges)}
                      </span>
                    </div>

                    <div className="flex shrink-0 items-center gap-1.5">
                      <span
                        className="rounded-full px-1.5 py-0.5 text-[10px] font-medium"
                        style={{
                          backgroundColor: "var(--accent-soft)",
                          color: "var(--accent)"
                        }}
                      >
                        {meta.label}
                      </span>
                      {item.matchCount > 1 && (
                        <span
                          className="rounded-full px-1.5 py-0.5 text-[10px]"
                          style={{
                            backgroundColor: "var(--bg-sidebar)",
                            color: "var(--text-secondary)"
                          }}
                        >
                          {item.matchCount} hits
                        </span>
                      )}
                      {item.isArchived && (
                        <span
                          className="rounded-full px-1.5 py-0.5 text-[10px]"
                          style={{
                            backgroundColor: "var(--bg-sidebar)",
                            color: "var(--text-muted)"
                          }}
                        >
                          Archived
                        </span>
                      )}
                      <span
                        className="font-code text-[10px]"
                        style={{ color: "var(--text-muted)" }}
                      >
                        {item.workbenchMode}
                      </span>
                      <span className="text-[10px]" style={{ color: "var(--text-muted)" }}>
                        {formatSearchTimestamp(item.matchedAt || item.updatedAt)}
                      </span>
                    </div>
                  </div>

                  {item.snippet && (
                    <div
                      className="pl-5 text-[11.5px] leading-relaxed"
                      style={{ color: "var(--text-secondary)" }}
                    >
                      {item.hitKind === "artifact" && item.artifactTitle && (
                        <span
                          className="mr-1.5 inline-block rounded px-1.5 py-0.5 text-[10px] font-medium"
                          style={{
                            backgroundColor: "var(--bg-sidebar)",
                            border: "1px solid var(--border-subtle)",
                            color: "var(--text-primary)"
                          }}
                        >
                          {item.artifactTitle}
                        </span>
                      )}
                      {item.hitKind === "tool_output" && item.toolName && (
                        <span
                          className="font-code mr-1.5 inline-block rounded px-1.5 py-0.5 text-[10px]"
                          style={{
                            backgroundColor: "var(--bg-sidebar)",
                            border: "1px solid var(--border-subtle)",
                            color: "var(--text-primary)"
                          }}
                        >
                          {item.toolName}
                        </span>
                      )}
                      <span className="break-words">
                        {renderHighlightedSegments(item.snippet, item.matchRanges)}
                      </span>
                    </div>
                  )}
                </button>

                {extraHits.length > 0 && (
                  <div
                    className="flex flex-wrap items-center gap-1.5 px-3 pb-2 pl-8"
                    aria-label="Additional matches in this conversation"
                  >
                    {extraHits.map((sub, subIdx) => renderSubHitButton(item, sub, subIdx))}
                  </div>
                )}
              </div>
            );
          })}

          {hasMore && (
            <div className="pt-1 text-center">
              <button
                type="button"
                data-testid="search-load-more"
                disabled={loadingMore}
                onClick={() =>
                  void executeSearch(
                    searchedQuery || trimmedQuery,
                    scope,
                    includeArchived,
                    results.length,
                    true
                  )
                }
                className="rounded-xl px-3 py-1.5 text-xs font-medium transition hover:bg-[var(--bg-hover)] disabled:opacity-60"
                style={{
                  backgroundColor: "var(--bg-sidebar)",
                  border: "1px solid var(--border-subtle)",
                  color: "var(--text-primary)"
                }}
              >
                {loadingMore ? "Loading..." : `Load more (${total - results.length} remaining)`}
              </button>
            </div>
          )}
        </div>
      )}
    </ModalBackdrop>
  );
};

export const CustomizeModal: React.FC = () => {
  const {
    customizeModalOpen,
    setModalOpen,
    settings,
    updateSettings,
    refreshCustomizeAssets
  } = useHarnessStore();
  const savedInstructions = settings?.systemInstructions ?? "";
  const [instructions, setInstructions] = useState(savedInstructions);
  const [saving, setSaving] = useState(false);
  const [saveFeedback, setSaveFeedback] = useState<{ ok: boolean; text: string } | null>(null);

  // 组件常驻挂载，需在打开弹窗或服务端指令变化时回显最新已保存内容并刷新技能与记忆列表
  useEffect(() => {
    setInstructions(savedInstructions);
    if (customizeModalOpen) {
      void refreshCustomizeAssets();
    }
  }, [customizeModalOpen, savedInstructions, refreshCustomizeAssets]);

  if (!customizeModalOpen) return null;

  const handleSave = async () => {
    setSaving(true);
    setSaveFeedback(null);
    try {
      await updateSettings({ systemInstructions: instructions });
      setSaveFeedback({ ok: true, text: "Saved" });
    } catch (err) {
      setSaveFeedback({ ok: false, text: `Save failed: ${err instanceof Error ? err.message : String(err)}` });
    } finally {
      setSaving(false);
    }
  };

  return (
    <ModalBackdrop
      title="Customize Instructions, Skills & Memory"
      onClose={() => setModalOpen("customize", false)}
    >
      <div className="space-y-4">
        <div>
          <label className="mb-1.5 block font-semibold">Custom System Instructions</label>
          <textarea
            rows={4}
            value={instructions}
            onChange={(e) => {
              setInstructions(e.target.value);
              setSaveFeedback(null);
            }}
            placeholder="Define coding conventions, preferred tone, or domain constraints..."
            className="w-full rounded-xl p-3 outline-none"
            style={{ backgroundColor: "var(--bg-composer)", border: "1px solid var(--border-subtle)" }}
          />
          <div className="mt-2 flex items-center justify-end gap-2">
            {saveFeedback && (
              <span
                role="status"
                className="text-[12px]"
                style={{ color: saveFeedback.ok ? "var(--text-secondary)" : "rgb(239 68 68)" }}
              >
                {saveFeedback.text}
              </span>
            )}
            <button
              type="button"
              disabled={saving}
              onClick={() => void handleSave()}
              className="rounded-xl px-3 py-1.5 font-medium text-white disabled:opacity-60"
              style={{ backgroundColor: "var(--accent)" }}
            >
              {saving ? "Saving..." : "Save Instructions"}
            </button>
          </div>
        </div>

        <CustomizeSkillsSection modalOpen={customizeModalOpen} />

        <CustomizeMemorySection modalOpen={customizeModalOpen} />
      </div>
    </ModalBackdrop>
  );
};

function validateRoutineCronField(rawCron: string): string | null {
  const trimmed = rawCron.trim();
  if (!trimmed) return null;
  const result = validateCronExpression(trimmed);
  return result.valid ? null : (result.error ?? "Invalid cron expression.");
}

export const RoutinesModal: React.FC = () => {
  const {
    routinesModalOpen,
    setModalOpen,
    routines,
    activeWorkspaceId,
    client,
    upsertRoutine,
    deleteRoutine,
    triggerRoutine
  } = useHarnessStore();
  const [editingRoutine, setEditingRoutine] = useState<RoutineDefinition | null>(null);
  const [name, setName] = useState("");
  const [prompt, setPrompt] = useState("");
  const [cron, setCron] = useState("0 9 * * *");
  const [cronError, setCronError] = useState<string | null>(null);
  const [webhookEnabled, setWebhookEnabled] = useState(false);
  const [savingForm, setSavingForm] = useState(false);
  const [busyAction, setBusyAction] = useState<{
    id: string;
    kind: "run" | "toggle" | "delete";
  } | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{ ok: boolean; text: string } | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const nameInputRef = useRef<HTMLInputElement>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const resetFormState = () => {
    setEditingRoutine(null);
    setName("");
    setPrompt("");
    setCron("0 9 * * *");
    setWebhookEnabled(false);
    setCronError(null);
  };

  // 组件常驻挂载，弹窗关闭后重置 Webhook 开关、编辑状态与提示信息，避免再次打开时串态
  useEffect(() => {
    if (!routinesModalOpen) {
      resetFormState();
      setFeedback(null);
      setActionError(null);
      setCopiedId(null);
      setBusyAction(null);
    }
  }, [routinesModalOpen]);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    };
  }, []);

  if (!routinesModalOpen) return null;

  const handleClose = () => {
    resetFormState();
    setFeedback(null);
    setActionError(null);
    setCopiedId(null);
    setModalOpen("routines", false);
  };

  const handleStartEdit = (routine: RoutineDefinition) => {
    setEditingRoutine(routine);
    setName(routine.name);
    setPrompt(routine.prompt);
    setCron(routine.scheduleCron ?? "");
    setWebhookEnabled(routine.webhookEnabled);
    setCronError(null);
    setFeedback(null);
    setActionError(null);
    queueMicrotask(() => nameInputRef.current?.focus());
  };

  const handleSubmit = async () => {
    if (savingForm) return;
    const nextCronError = validateRoutineCronField(cron);
    setCronError(nextCronError);

    if (!name.trim() || !prompt.trim()) {
      setFeedback({ ok: false, text: "Routine name and prompt are required." });
      return;
    }
    if (nextCronError) {
      setFeedback(null);
      return;
    }

    setSavingForm(true);
    setActionError(null);
    const isEditing = Boolean(editingRoutine);
    try {
      const targetRoutine: RoutineDefinition = editingRoutine
        ? {
            ...editingRoutine,
            name: name.trim(),
            prompt: prompt.trim(),
            scheduleCron: cron.trim() || undefined,
            webhookEnabled
          }
        : {
            id: `rtn_${Date.now()}`,
            name: name.trim(),
            prompt: prompt.trim(),
            scheduleCron: cron.trim() || undefined,
            webhookEnabled,
            enabled: true,
            workspaceId: activeWorkspaceId || "default",
            lastStatus: "idle"
          };
      await upsertRoutine(targetRoutine);
      resetFormState();
      setFeedback({ ok: true, text: isEditing ? "Routine updated." : "Routine added." });
    } catch (err) {
      setFeedback({
        ok: false,
        text: `Failed to ${isEditing ? "update" : "add"} routine: ${err instanceof Error ? err.message : String(err)}`
      });
    } finally {
      setSavingForm(false);
    }
  };

  const handleToggleEnabled = async (routine: RoutineDefinition) => {
    if (busyAction || savingForm) return;
    setBusyAction({ id: routine.id, kind: "toggle" });
    setActionError(null);
    try {
      const updated = { ...routine, enabled: !routine.enabled };
      await upsertRoutine(updated);
      if (editingRoutine?.id === routine.id) {
        setEditingRoutine(updated);
      }
    } catch (err) {
      setActionError(
        `Failed to ${routine.enabled ? "pause" : "enable"} "${routine.name}": ${
          err instanceof Error ? err.message : String(err)
        }`
      );
    } finally {
      setBusyAction(null);
    }
  };

  const handleTrigger = async (routine: RoutineDefinition) => {
    if (busyAction || savingForm) return;
    setBusyAction({ id: routine.id, kind: "run" });
    setActionError(null);
    try {
      await triggerRoutine(routine.id);
    } catch (err) {
      setActionError(
        `Failed to run "${routine.name}": ${err instanceof Error ? err.message : String(err)}`
      );
    } finally {
      setBusyAction(null);
    }
  };

  const handleDelete = async (routine: RoutineDefinition) => {
    if (busyAction || savingForm) return;
    setBusyAction({ id: routine.id, kind: "delete" });
    setActionError(null);
    try {
      await deleteRoutine(routine.id);
      if (editingRoutine?.id === routine.id) {
        resetFormState();
      }
    } catch (err) {
      setActionError(
        `Failed to delete "${routine.name}": ${err instanceof Error ? err.message : String(err)}`
      );
    } finally {
      setBusyAction(null);
    }
  };

  const handleCopyWebhookUrl = async (routine: RoutineDefinition, url: string) => {
    setActionError(null);
    try {
      if (!navigator.clipboard?.writeText) {
        throw new Error("Clipboard API unavailable.");
      }
      await navigator.clipboard.writeText(url);
      setCopiedId(routine.id);
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => {
        setCopiedId((cur) => (cur === routine.id ? null : cur));
      }, 1800);
    } catch (err) {
      setActionError(
        `Failed to copy webhook URL for "${routine.name}": ${
          err instanceof Error ? err.message : String(err)
        }`
      );
    }
  };

  const baseUrl =
    typeof client?.getBaseUrl === "function" ? client.getBaseUrl().trim().replace(/\/+$/, "") : "";

  return (
    <ModalBackdrop title="Background Routines & Automations" onClose={handleClose}>
      <div className="space-y-4">
        <div
          className="space-y-2 rounded-xl p-3"
          style={{ backgroundColor: "var(--bg-sidebar)", border: "1px solid var(--border-subtle)" }}
        >
          <div className="flex items-center justify-between gap-2">
            <div className="font-semibold">{editingRoutine ? "Edit Routine" : "Create Routine"}</div>
            {editingRoutine && (
              <span className="font-code text-[11px]" style={{ color: "var(--text-muted)" }}>
                id: {editingRoutine.id}
              </span>
            )}
          </div>
          <div className="grid grid-cols-2 items-start gap-2">
            <input
              ref={nameInputRef}
              type="text"
              aria-label="Routine name"
              placeholder="Routine name (e.g. Daily Digest)"
              value={name}
              disabled={savingForm}
              onChange={(e) => {
                setName(e.target.value);
                if (feedback) setFeedback(null);
              }}
              className="w-full rounded-lg px-2.5 py-1.5 outline-none disabled:opacity-60"
              style={{
                backgroundColor: "var(--bg-elevated)",
                border: "1px solid var(--border-subtle)"
              }}
            />
            <div className="flex flex-col gap-1">
              <input
                type="text"
                aria-label="Cron expression"
                aria-invalid={Boolean(cronError)}
                aria-describedby={cronError ? "routine-cron-error" : undefined}
                placeholder="Cron expression (e.g. 0 9 * * *)"
                value={cron}
                disabled={savingForm}
                onChange={(e) => {
                  const next = e.target.value;
                  setCron(next);
                  if (cronError) {
                    setCronError(validateRoutineCronField(next));
                  }
                  if (feedback?.ok) setFeedback(null);
                }}
                onBlur={() => setCronError(validateRoutineCronField(cron))}
                className="font-code w-full rounded-lg px-2.5 py-1.5 outline-none disabled:opacity-60"
                style={{
                  backgroundColor: "var(--bg-elevated)",
                  border: cronError ? "1px solid var(--diff-del-fg)" : "1px solid var(--border-subtle)"
                }}
              />
              {cronError && (
                <p
                  id="routine-cron-error"
                  role="alert"
                  data-testid="routine-cron-error"
                  className="text-[11px] leading-snug"
                  style={{ color: "var(--diff-del-fg)" }}
                >
                  {cronError}
                </p>
              )}
            </div>
          </div>
          <textarea
            rows={2}
            aria-label="Routine prompt"
            placeholder="Autonomous prompt executed by persistent agent..."
            value={prompt}
            disabled={savingForm}
            onChange={(e) => {
              setPrompt(e.target.value);
              if (feedback) setFeedback(null);
            }}
            className="w-full rounded-lg px-2.5 py-1.5 outline-none disabled:opacity-60"
            style={{
              backgroundColor: "var(--bg-elevated)",
              border: "1px solid var(--border-subtle)"
            }}
          />
          <div className="flex items-center justify-between gap-2">
            <label className="flex cursor-pointer items-center gap-1.5">
              <input
                type="checkbox"
                checked={webhookEnabled}
                disabled={savingForm}
                onChange={(e) => setWebhookEnabled(e.target.checked)}
              />
              <span>Enable Webhook Trigger</span>
            </label>
            <div className="flex items-center gap-2">
              {feedback && (
                <span
                  role={feedback.ok ? "status" : "alert"}
                  className="text-[12px]"
                  style={{ color: feedback.ok ? "var(--text-secondary)" : "var(--diff-del-fg)" }}
                >
                  {feedback.text}
                </span>
              )}
              {editingRoutine && (
                <button
                  type="button"
                  aria-label="Cancel editing routine"
                  disabled={savingForm}
                  onClick={() => {
                    resetFormState();
                    setFeedback(null);
                  }}
                  className="rounded-lg px-2.5 py-1.5 text-xs transition hover:bg-[var(--bg-hover)] disabled:opacity-50"
                  style={{ color: "var(--text-secondary)" }}
                >
                  Cancel
                </button>
              )}
              <button
                type="button"
                disabled={savingForm}
                aria-busy={savingForm || undefined}
                onClick={() => void handleSubmit()}
                className="flex items-center gap-1 rounded-lg px-3 py-1.5 font-medium text-white disabled:cursor-not-allowed disabled:opacity-60"
                style={{ backgroundColor: "var(--accent)" }}
              >
                {savingForm ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : editingRoutine ? (
                  <Check className="h-3.5 w-3.5" />
                ) : (
                  <Plus className="h-3.5 w-3.5" />
                )}
                <span>{savingForm ? "Saving..." : editingRoutine ? "Save Changes" : "Add Routine"}</span>
              </button>
            </div>
          </div>
        </div>

        {actionError && (
          <div
            role="alert"
            data-testid="routine-action-error"
            className="flex items-center justify-between gap-2 rounded-xl px-3 py-2 text-xs"
            style={{
              backgroundColor: "var(--diff-del-bg)",
              border: "1px solid var(--diff-del-fg)",
              color: "var(--diff-del-fg)"
            }}
          >
            <span className="min-w-0 break-words">{actionError}</span>
            <button
              type="button"
              aria-label="Dismiss routine error"
              onClick={() => setActionError(null)}
              className="shrink-0 rounded p-0.5 hover:bg-[var(--bg-hover)]"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        )}

        <div className="space-y-2">
          {routines.map((r) => {
            const promptSummary = r.prompt.replace(/\s+/g, " ").trim();
            const isRowBusy = busyAction?.id === r.id;
            const isRunning = isRowBusy && busyAction?.kind === "run";
            const isToggling = isRowBusy && busyAction?.kind === "toggle";
            const isDeleting = isRowBusy && busyAction?.kind === "delete";
            const isPaused = !r.enabled;
            const isCopied = copiedId === r.id;
            const wsId = r.workspaceId || activeWorkspaceId || "default";
            const webhookUrl = `${baseUrl}/webhooks/${encodeURIComponent(r.id)}?workspaceId=${encodeURIComponent(wsId)}`;

            return (
              <div
                key={r.id}
                data-testid={`routine-item-${r.id}`}
                data-enabled={r.enabled ? "true" : "false"}
                className="space-y-2 rounded-xl px-3 py-2.5 transition"
                style={{
                  backgroundColor: "var(--bg-sidebar)",
                  border:
                    editingRoutine?.id === r.id
                      ? "1px solid var(--accent)"
                      : "1px solid var(--border-subtle)",
                  opacity: isPaused ? 0.72 : 1
                }}
              >
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0 flex-1">
                    <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                      <span className="truncate font-medium">{r.name}</span>
                      {isPaused && (
                        <span
                          data-testid="routine-paused-badge"
                          className="font-code shrink-0 rounded px-1.5 py-0.5 text-[10px] font-medium"
                          style={{
                            backgroundColor: "var(--bg-elevated)",
                            color: "var(--text-muted)",
                            border: "1px solid var(--border-subtle)"
                          }}
                        >
                          paused
                        </span>
                      )}
                      {r.webhookEnabled && (
                        <span
                          data-testid="routine-webhook-badge"
                          className="font-code shrink-0 rounded px-1.5 py-0.5 text-[10px] font-medium"
                          style={{
                            backgroundColor: "var(--accent-soft)",
                            color: "var(--accent)"
                          }}
                        >
                          webhook on
                        </span>
                      )}
                    </div>
                    {promptSummary && (
                      <div
                        data-testid="routine-prompt-summary"
                        title={promptSummary}
                        className="mt-0.5 truncate text-[11px]"
                        style={{ color: "var(--text-secondary)" }}
                      >
                        {promptSummary}
                      </div>
                    )}
                    <div
                      className="font-code mt-0.5 truncate text-[11px]"
                      style={{ color: r.lastStatus === "error" ? "var(--diff-del-fg)" : "var(--text-muted)" }}
                    >
                      cron: {r.scheduleCron ?? "manual"} · status: {r.lastStatus}
                    </div>
                  </div>
                  <div className="flex shrink-0 items-center gap-1">
                    <button
                      type="button"
                      disabled={isRowBusy || savingForm}
                      aria-busy={isToggling || undefined}
                      aria-label={r.enabled ? `Pause routine ${r.name}` : `Enable routine ${r.name}`}
                      title={r.enabled ? "Pause routine" : "Enable routine"}
                      onClick={() => void handleToggleEnabled(r)}
                      className="inline-flex items-center gap-1 rounded-lg px-2 py-1 text-[11px] font-medium transition hover:bg-[var(--bg-hover)] disabled:cursor-not-allowed disabled:opacity-50"
                      style={{
                        color: r.enabled ? "var(--text-secondary)" : "var(--accent)",
                        backgroundColor: "var(--bg-elevated)"
                      }}
                    >
                      {isToggling ? (
                        <Loader2 className="h-3 w-3 animate-spin" />
                      ) : r.enabled ? (
                        <Pause className="h-3 w-3" />
                      ) : (
                        <Play className="h-3 w-3" />
                      )}
                      <span>{r.enabled ? "Pause" : "Enable"}</span>
                    </button>
                    <button
                      type="button"
                      disabled={isRowBusy || savingForm}
                      aria-label={`Edit routine ${r.name}`}
                      title="Edit routine"
                      onClick={() => handleStartEdit(r)}
                      className="rounded-lg p-1.5 transition hover:bg-[var(--bg-hover)] disabled:cursor-not-allowed disabled:opacity-50"
                      style={{ color: "var(--text-secondary)" }}
                    >
                      <Pencil className="h-3.5 w-3.5" />
                    </button>
                    <button
                      type="button"
                      disabled={isRowBusy || savingForm}
                      aria-busy={isRunning || undefined}
                      aria-label={`Run routine ${r.name}`}
                      title="Run now"
                      onClick={() => void handleTrigger(r)}
                      className="rounded-lg p-1.5 text-white transition disabled:cursor-not-allowed disabled:opacity-50"
                      style={{ backgroundColor: "var(--accent)" }}
                    >
                      {isRunning ? <Loader2 className="h-3 w-3 animate-spin" /> : <Play className="h-3 w-3" />}
                    </button>
                    <button
                      type="button"
                      disabled={isRowBusy || savingForm}
                      aria-busy={isDeleting || undefined}
                      aria-label={`Delete routine ${r.name}`}
                      title="Delete"
                      onClick={() => void handleDelete(r)}
                      className="rounded-lg p-1.5 transition hover:bg-[var(--bg-hover)] disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      {isDeleting ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      ) : (
                        <Trash2 className="h-3.5 w-3.5" />
                      )}
                    </button>
                  </div>
                </div>

                {r.webhookEnabled && (
                  <div
                    className="flex items-center gap-1.5 rounded-lg px-2 py-1"
                    style={{
                      backgroundColor: "var(--bg-elevated)",
                      border: "1px solid var(--border-subtle)"
                    }}
                  >
                    <code
                      data-testid="routine-webhook-url"
                      title={webhookUrl}
                      className="font-code min-w-0 flex-1 truncate text-[11px]"
                      style={{ color: "var(--text-secondary)" }}
                    >
                      {webhookUrl}
                    </code>
                    <button
                      type="button"
                      aria-label={`Copy webhook URL for ${r.name}`}
                      title="Copy webhook URL"
                      onClick={() => void handleCopyWebhookUrl(r, webhookUrl)}
                      className="inline-flex shrink-0 items-center gap-1 rounded px-1.5 py-0.5 text-[10px] font-medium transition hover:bg-[var(--bg-hover)]"
                      style={{ color: isCopied ? "var(--accent)" : "var(--text-secondary)" }}
                    >
                      {isCopied ? <Check className="h-3 w-3" /> : <Copy className="h-3 w-3" />}
                      <span>{isCopied ? "Copied" : "Copy"}</span>
                    </button>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      </div>
    </ModalBackdrop>
  );
};

const PROVIDER_TYPE_META: Record<
  LlmProviderId,
  { label: string; defaultName: string; baseUrlPlaceholder: string }
> = {
  openai: {
    label: "OpenAI / Compatible",
    defaultName: "OpenAI",
    baseUrlPlaceholder: "https://api.openai.com/v1"
  },
  anthropic: {
    label: "Anthropic",
    defaultName: "Anthropic",
    baseUrlPlaceholder: "https://api.anthropic.com"
  },
  "google-genai": {
    label: "Google Gemini",
    defaultName: "Google Gemini",
    baseUrlPlaceholder: "https://generativelanguage.googleapis.com"
  },
  deepseek: {
    label: "DeepSeek",
    defaultName: "DeepSeek",
    baseUrlPlaceholder: "https://api.deepseek.com"
  },
  mock: {
    label: "Mock (Offline Test)",
    defaultName: "Mock Offline",
    baseUrlPlaceholder: "Offline mock (no URL required)"
  }
};

type McpTransport = McpServerConfig["transport"];

const MCP_TRANSPORT_META: Record<
  McpTransport,
  { label: string; shortLabel: string; urlPlaceholder?: string }
> = {
  stdio: {
    label: "Stdio (Local Process)",
    shortLabel: "stdio"
  },
  streamable_http: {
    label: "Streamable HTTP",
    shortLabel: "HTTP",
    urlPlaceholder: "https://mcp.example.com/mcp"
  },
  sse: {
    label: "SSE (Server-Sent Events)",
    shortLabel: "SSE",
    urlPlaceholder: "https://mcp.example.com/sse"
  }
};

/**
 * 解析命令行空格分隔参数，支持单双引号包裹含空格的片段（保留 Windows 路径反斜杠）。
 * @author ding.shichen
 */
function parseMcpArgs(raw: string): string[] {
  const out: string[] = [];
  let current = "";
  let quote: '"' | "'" | null = null;
  let hasToken = false;

  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      hasToken = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (hasToken) {
        out.push(current);
        current = "";
        hasToken = false;
      }
      continue;
    }
    current += ch;
    hasToken = true;
  }
  if (hasToken) {
    out.push(current);
  }
  return out;
}

function formatMcpArgs(args?: string[]): string {
  if (!args || args.length === 0) return "";
  return args
    .map((arg) => (/[\s"']/.test(arg) ? `"${arg.replace(/"/g, "'")}"` : arg))
    .join(" ");
}

function validateMcpHttpUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) {
    return "Server URL is required for HTTP/SSE transport.";
  }
  if (!/^https?:\/\//i.test(trimmed)) {
    return "Server URL must start with http:// or https://.";
  }
  try {
    const parsed = new URL(trimmed);
    if (!parsed.hostname) {
      return "Please enter a valid http(s):// URL.";
    }
  } catch {
    return "Please enter a valid http(s):// URL.";
  }
  return null;
}

function createMcpServerId(name: string, existingIds: Set<string>): string {
  const base =
    name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 24) || "mcp";
  let candidate = base;
  let idx = 2;
  while (existingIds.has(candidate)) {
    candidate = `${base}-${idx}`;
    idx += 1;
  }
  return candidate;
}

export const SettingsModal: React.FC = () => {
  const {
    settingsModalOpen,
    settingsFocusSection,
    setModalOpen,
    clearSettingsFocusSection,
    settings,
    modelCatalog,
    modelCatalogSyncStatus,
    modelCatalogSyncing,
    loadModelCatalog,
    syncModelCatalog,
    authStatus,
    currentUser,
    activeOrg,
    workspaces,
    activeWorkspaceId,
    controlCenterUrl,
    executionMode,
    platformBridge,
    setServerUrl,
    setActiveModel,
    upsertProvider,
    deleteProvider,
    toggleProviderEnabled,
    fetchAndSyncProviderModels,
    addCustomModel,
    toggleModelEnabled,
    updateModelConfig,
    deleteModel,
    upsertMcpServer,
    deleteMcpServer,
    toggleMcpServer,
    updateSettings
  } = useHarnessStore();
  const isControlCenterMode = authStatus === "authenticated" && Boolean(currentUser);

  const [gatewayInput, setGatewayInput] = useState("");
  const [formOpen, setFormOpen] = useState(false);
  const [editingProviderId, setEditingProviderId] = useState<string | null>(null);
  const [providerType, setProviderType] = useState<LlmProviderId>("openai");
  const [providerName, setProviderName] = useState("");
  const [baseUrl, setBaseUrl] = useState("");
  const [apiKey, setApiKey] = useState("");
  const [showApiKey, setShowApiKey] = useState(false);
  const [formBusy, setFormBusy] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  const [expandedProviders, setExpandedProviders] = useState<Record<string, boolean>>({});
  const [fetchingByProvider, setFetchingByProvider] = useState<Record<string, boolean>>({});
  const [feedbackByProvider, setFeedbackByProvider] = useState<
    Record<string, { ok: boolean; text: string }>
  >({});
  const [modelFilterByProvider, setModelFilterByProvider] = useState<Record<string, string>>({});
  const [onlyEnabledByProvider, setOnlyEnabledByProvider] = useState<Record<string, boolean>>({});
  const [editingModelId, setEditingModelId] = useState<string | null>(null);
  const [gatewayBusy, setGatewayBusy] = useState(false);
  const [gatewayFeedback, setGatewayFeedback] = useState<{ ok: boolean; text: string } | null>(null);

  const [mcpFormOpen, setMcpFormOpen] = useState(false);
  const [editingMcpId, setEditingMcpId] = useState<string | null>(null);
  const [mcpName, setMcpName] = useState("");
  const [mcpDescription, setMcpDescription] = useState("");
  const [mcpTransport, setMcpTransport] = useState<McpTransport>("stdio");
  const [mcpCommand, setMcpCommand] = useState("");
  const [mcpArgsInput, setMcpArgsInput] = useState("");
  const [mcpUrl, setMcpUrl] = useState("");
  const [mcpEnabled, setMcpEnabled] = useState(true);
  const [mcpFormBusy, setMcpFormBusy] = useState(false);
  const [mcpFormError, setMcpFormError] = useState<string | null>(null);
  const [mcpFeedback, setMcpFeedback] = useState<{ ok: boolean; text: string } | null>(null);

  const mcpSectionRef = useRef<HTMLElement>(null);
  const compactionSectionRef = useRef<HTMLElement>(null);
  const appearanceSectionRef = useRef<HTMLElement>(null);
  const thresholdSliderRef = useRef<HTMLInputElement>(null);
  const addMcpButtonRef = useRef<HTMLButtonElement>(null);
  const mcpNameInputRef = useRef<HTMLInputElement>(null);
  const pendingFocusMcpNameRef = useRef(false);
  // 表单世代计数：防止上一次保存收尾在用户已切入新增/编辑表单后误重置当前表单 (@author ding.shichen)
  const mcpFormEpochRef = useRef(0);

  const [thresholdPctDraft, setThresholdPctDraft] = useState(82);
  const [bufferPctDraft, setBufferPctDraft] = useState(15);
  const [compactionBusy, setCompactionBusy] = useState(false);
  const [compactionFeedback, setCompactionFeedback] = useState<{
    ok: boolean;
    text: string;
  } | null>(null);

  const resetMcpForm = () => {
    mcpFormEpochRef.current += 1;
    setMcpFormBusy(false);
    setMcpFormOpen(false);
    setEditingMcpId(null);
    setMcpName("");
    setMcpDescription("");
    setMcpTransport("stdio");
    setMcpCommand("");
    setMcpArgsInput("");
    setMcpUrl("");
    setMcpEnabled(true);
    setMcpFormError(null);
    pendingFocusMcpNameRef.current = false;
  };

  const openAddMcpForm = () => {
    mcpFormEpochRef.current += 1;
    setMcpFormBusy(false);
    setEditingMcpId(null);
    setMcpName("");
    setMcpDescription("");
    setMcpTransport("stdio");
    setMcpCommand("");
    setMcpArgsInput("");
    setMcpUrl("");
    setMcpEnabled(true);
    setMcpFormError(null);
    pendingFocusMcpNameRef.current = true;
    setMcpFormOpen(true);
  };

  const openEditMcpForm = (srv: McpServerConfig) => {
    mcpFormEpochRef.current += 1;
    setMcpFormBusy(false);
    setEditingMcpId(srv.id);
    setMcpName(srv.name);
    setMcpDescription(srv.description ?? "");
    setMcpTransport(srv.transport);
    setMcpCommand(srv.command ?? "");
    setMcpArgsInput(formatMcpArgs(srv.args));
    setMcpUrl(srv.url ?? "");
    setMcpEnabled(srv.enabled);
    setMcpFormError(null);
    pendingFocusMcpNameRef.current = true;
    setMcpFormOpen(true);
  };

  // 组件常驻挂载，弹窗关闭时重置 MCP 表单，从外部入口跳转时自动滚动并聚焦到 MCP 区域
  useEffect(() => {
    if (!settingsModalOpen) {
      resetMcpForm();
      setMcpFeedback(null);
      setCompactionFeedback(null);
      return;
    }
    if (settingsFocusSection === "mcp") {
      clearSettingsFocusSection();
      mcpSectionRef.current?.scrollIntoView?.({ block: "nearest" });
      if ((settings?.mcpServers ?? []).length === 0) {
        openAddMcpForm();
      } else {
        addMcpButtonRef.current?.focus();
      }
    } else if (settingsFocusSection === "compaction") {
      clearSettingsFocusSection();
      compactionSectionRef.current?.scrollIntoView?.({ block: "nearest" });
      thresholdSliderRef.current?.focus();
    } else if (settingsFocusSection === "appearance") {
      clearSettingsFocusSection();
      appearanceSectionRef.current?.scrollIntoView?.({ block: "nearest" });
      appearanceSectionRef.current?.focus();
    }
  }, [settingsModalOpen, settingsFocusSection, settings?.mcpServers?.length, clearSettingsFocusSection]);

  useEffect(() => {
    if (!settings) return;
    setThresholdPctDraft(Math.round((settings.autocompactThresholdRatio ?? 0.82) * 100));
    setBufferPctDraft(Math.round((settings.autocompactBufferRatio ?? 0.15) * 100));
  }, [
    settingsModalOpen,
    settings?.autocompactThresholdRatio,
    settings?.autocompactBufferRatio
  ]);

  useEffect(() => {
    if (mcpFormOpen && pendingFocusMcpNameRef.current) {
      pendingFocusMcpNameRef.current = false;
      mcpNameInputRef.current?.focus();
    }
  }, [mcpFormOpen]);

  const safeModelCatalog = Array.isArray(modelCatalog) ? modelCatalog : [];
  const providerCount = settings?.providers?.length ?? 0;

  useEffect(() => {
    if (
      settingsModalOpen &&
      !isControlCenterMode &&
      providerCount > 0 &&
      safeModelCatalog.length === 0
    ) {
      void loadModelCatalog();
    }
  }, [settingsModalOpen, isControlCenterMode, providerCount, safeModelCatalog.length, loadModelCatalog]);

  if (!settingsModalOpen) return null;

  // 未连接时 settings 为空，但网关输入区仍需可见，便于用户修正地址
  const providers = settings?.providers ?? [];
  const allModels = settings?.models ?? [];
  const mcpServers = settings?.mcpServers ?? [];
  const shouldShowForm = formOpen || providers.length === 0;

  // init() 内部吞掉连接错误，这里通过 store 的 connected / connectionError 判定结果
  const handleConnectGateway = async () => {
    const url = gatewayInput.trim();
    if (!url) return;
    setGatewayBusy(true);
    setGatewayFeedback(null);
    await setServerUrl(url);
    setGatewayBusy(false);
    const { connected, connectionError } = useHarnessStore.getState();
    if (connected) {
      setGatewayFeedback({ ok: true, text: `Connected to ${url}` });
      setGatewayInput("");
    } else {
      setGatewayFeedback({ ok: false, text: `Failed to connect: ${connectionError ?? "unknown error"}` });
    }
  };

  const resetForm = () => {
    setFormOpen(false);
    setEditingProviderId(null);
    setProviderType("openai");
    setProviderName("");
    setBaseUrl("");
    setApiKey("");
    setShowApiKey(false);
    setFormError(null);
  };

  const openAddForm = () => {
    setEditingProviderId(null);
    setProviderType("openai");
    setProviderName("");
    setBaseUrl("");
    setApiKey("");
    setShowApiKey(false);
    setFormError(null);
    setFormOpen(true);
  };

  const openEditForm = (prov: ProviderConfig) => {
    setEditingProviderId(prov.id);
    setProviderType(prov.type);
    setProviderName(prov.name);
    setBaseUrl(prov.baseUrl ?? "");
    setApiKey(prov.apiKey ?? "");
    setShowApiKey(false);
    setFormError(null);
    setFormOpen(true);
  };

  const handleFetchModels = async (providerId: string) => {
    setFetchingByProvider((prev) => ({ ...prev, [providerId]: true }));
    setExpandedProviders((prev) => ({ ...prev, [providerId]: true }));
    setFeedbackByProvider((prev) => {
      const next = { ...prev };
      delete next[providerId];
      return next;
    });
    try {
      const count = await fetchAndSyncProviderModels(providerId);
      setFeedbackByProvider((prev) => ({
        ...prev,
        [providerId]: {
          ok: true,
          text:
            count > 0
              ? `Fetched ${count} models. Toggle specific models below to show them in the chat selector.`
              : "Provider returned 0 models. You can add a model ID manually below."
        }
      }));
    } catch (err) {
      setFeedbackByProvider((prev) => ({
        ...prev,
        [providerId]: {
          ok: false,
          text: err instanceof Error ? err.message : String(err)
        }
      }));
    } finally {
      setFetchingByProvider((prev) => ({ ...prev, [providerId]: false }));
    }
  };

  const handleSaveProvider = async (fetchAfter: boolean) => {
    setFormBusy(true);
    setFormError(null);
    try {
      const existing = editingProviderId
        ? providers.find((p) => p.id === editingProviderId)
        : undefined;
      const id = existing?.id ?? `prov_${providerType}_${Date.now()}`;
      const nextProvider: ProviderConfig = {
        id,
        name: providerName.trim() || PROVIDER_TYPE_META[providerType].defaultName,
        type: providerType,
        baseUrl: baseUrl.trim() || undefined,
        apiKey: apiKey.trim() || undefined,
        apiKeyEnv: existing?.apiKeyEnv,
        enabled: existing?.enabled ?? true
      };
      await upsertProvider(nextProvider);
      resetForm();
      setExpandedProviders((prev) => ({ ...prev, [id]: true }));
      if (fetchAfter) {
        await handleFetchModels(id);
      }
    } catch (err) {
      setFormError(err instanceof Error ? err.message : String(err));
    } finally {
      setFormBusy(false);
    }
  };

  const handleSaveMcpServer = async () => {
    const trimmedName = mcpName.trim();
    if (!trimmedName) {
      setMcpFormError("Connector name is required.");
      return;
    }

    if (mcpTransport === "stdio") {
      if (!mcpCommand.trim()) {
        setMcpFormError("Command is required for stdio transport.");
        return;
      }
    } else {
      const urlErr = validateMcpHttpUrl(mcpUrl);
      if (urlErr) {
        setMcpFormError(urlErr);
        return;
      }
    }

    const submitEpoch = mcpFormEpochRef.current;
    setMcpFormBusy(true);
    setMcpFormError(null);
    setMcpFeedback(null);
    try {
      const existing = editingMcpId
        ? mcpServers.find((s) => s.id === editingMcpId)
        : undefined;
      const existingIds = new Set(mcpServers.map((s) => s.id));
      const id = existing?.id ?? createMcpServerId(trimmedName, existingIds);
      const parsedArgs = mcpTransport === "stdio" ? parseMcpArgs(mcpArgsInput) : [];
      const nextServer: McpServerConfig = {
        id,
        name: trimmedName,
        description: mcpDescription.trim() || undefined,
        transport: mcpTransport,
        command: mcpTransport === "stdio" ? mcpCommand.trim() : undefined,
        args: mcpTransport === "stdio" && parsedArgs.length > 0 ? parsedArgs : undefined,
        env: mcpTransport === "stdio" ? existing?.env : undefined,
        url: mcpTransport !== "stdio" ? mcpUrl.trim() : undefined,
        headers: mcpTransport !== "stdio" ? existing?.headers : undefined,
        enabled: mcpEnabled,
        toolCount: existing?.toolCount ?? 0
      };
      await upsertMcpServer(nextServer);
      if (mcpFormEpochRef.current === submitEpoch) {
        resetMcpForm();
      }
      setMcpFeedback({
        ok: true,
        text: existing ? `Updated connector "${nextServer.name}".` : `Added connector "${nextServer.name}".`
      });
    } catch (err) {
      if (mcpFormEpochRef.current === submitEpoch) {
        setMcpFormError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (mcpFormEpochRef.current === submitEpoch) {
        setMcpFormBusy(false);
      }
    }
  };

  const handleToggleMcpServer = async (srv: McpServerConfig, enabled: boolean) => {
    setMcpFeedback(null);
    try {
      await toggleMcpServer(srv.id, enabled);
    } catch (err) {
      setMcpFeedback({
        ok: false,
        text: `Failed to toggle "${srv.name}": ${err instanceof Error ? err.message : String(err)}`
      });
    }
  };

  const handleDeleteMcpServer = async (srv: McpServerConfig) => {
    setMcpFeedback(null);
    try {
      if (editingMcpId === srv.id) resetMcpForm();
      await deleteMcpServer(srv.id);
      setMcpFeedback({ ok: true, text: `Removed connector "${srv.name}".` });
    } catch (err) {
      setMcpFeedback({
        ok: false,
        text: `Failed to remove "${srv.name}": ${err instanceof Error ? err.message : String(err)}`
      });
    }
  };

  return (
    <ModalBackdrop
      title="Settings · Providers & Gateway"
      maxWidthClass="max-w-3xl"
      onClose={() => setModalOpen("settings", false)}
    >
      <div className="space-y-5">
        {/* 1. Model Providers Section (Control Center Managed + BYOK vs Local Standalone) */}
        {isControlCenterMode ? (
          <ControlCenterProvidersSection />
        ) : settings && (
        <section className="space-y-3">
          <div className="flex items-center justify-between gap-3">
            <div>
              <h3 className="text-sm font-semibold">Model Providers</h3>
              <p className="mt-0.5 text-[11px]" style={{ color: "var(--text-secondary)" }}>
                Add LLM providers, fetch their model lists in one click, and enable only the models you want in the chat selector.
              </p>
            </div>
            {!shouldShowForm && (
              <button
                type="button"
                onClick={openAddForm}
                className="flex shrink-0 items-center gap-1 rounded-lg px-3 py-1.5 font-medium text-white"
                style={{ backgroundColor: "var(--accent)" }}
              >
                <Plus className="h-3.5 w-3.5" />
                <span>Add Provider</span>
              </button>
            )}
          </div>

          {shouldShowForm && (
            <div
              className="space-y-2.5 rounded-xl p-3.5"
              style={{
                backgroundColor: "var(--bg-sidebar)",
                border: "1px solid var(--border-strong)"
              }}
            >
              <div className="flex items-center justify-between">
                <div className="font-semibold">
                  {editingProviderId ? "Edit Provider" : "Add Model Provider"}
                </div>
                {providers.length > 0 && (
                  <button
                    type="button"
                    onClick={resetForm}
                    className="rounded px-2 py-0.5 text-[11px] hover:bg-[var(--bg-hover)]"
                    style={{ color: "var(--text-secondary)" }}
                  >
                    Cancel
                  </button>
                )}
              </div>

              <div className="grid grid-cols-2 gap-2">
                <div>
                  <label
                    className="mb-1 block text-[11px]"
                    style={{ color: "var(--text-secondary)" }}
                  >
                    Protocol Type
                  </label>
                  <select
                    aria-label="Provider Protocol"
                    value={providerType}
                    onChange={(e) => setProviderType(e.target.value as LlmProviderId)}
                    className="w-full rounded-lg px-2.5 py-1.5 outline-none"
                    style={{ backgroundColor: "var(--bg-elevated)" }}
                  >
                    {(Object.keys(PROVIDER_TYPE_META) as LlmProviderId[]).map((key) => (
                      <option key={key} value={key}>
                        {PROVIDER_TYPE_META[key].label}
                      </option>
                    ))}
                  </select>
                </div>

                <div>
                  <label
                    className="mb-1 block text-[11px]"
                    style={{ color: "var(--text-secondary)" }}
                  >
                    Provider Name
                  </label>
                  <input
                    type="text"
                    aria-label="Provider Name"
                    placeholder={PROVIDER_TYPE_META[providerType].defaultName}
                    value={providerName}
                    onChange={(e) => setProviderName(e.target.value)}
                    className="w-full rounded-lg px-2.5 py-1.5 outline-none"
                    style={{ backgroundColor: "var(--bg-elevated)" }}
                  />
                </div>
              </div>

              {providerType !== "mock" && (
                <>
                  <div>
                    <label
                      className="mb-1 block text-[11px]"
                      style={{ color: "var(--text-secondary)" }}
                    >
                      Base URL (optional for official endpoint)
                    </label>
                    <input
                      type="text"
                      aria-label="Provider Base URL"
                      placeholder={PROVIDER_TYPE_META[providerType].baseUrlPlaceholder}
                      value={baseUrl}
                      onChange={(e) => setBaseUrl(e.target.value)}
                      className="font-code w-full rounded-lg px-2.5 py-1.5 outline-none"
                      style={{ backgroundColor: "var(--bg-elevated)" }}
                    />
                  </div>

                  <div>
                    <label
                      className="mb-1 block text-[11px]"
                      style={{ color: "var(--text-secondary)" }}
                    >
                      API Key
                    </label>
                    <div className="flex items-center gap-1.5">
                      <input
                        type={showApiKey ? "text" : "password"}
                        aria-label="Provider API Key"
                        placeholder="sk-..."
                        value={apiKey}
                        onChange={(e) => setApiKey(e.target.value)}
                        className="font-code flex-1 rounded-lg px-2.5 py-1.5 outline-none"
                        style={{ backgroundColor: "var(--bg-elevated)" }}
                      />
                      <button
                        type="button"
                        aria-label={showApiKey ? "Hide API key" : "Show API key"}
                        onClick={() => setShowApiKey((v) => !v)}
                        className="rounded-lg p-1.5 hover:bg-[var(--bg-hover)]"
                        style={{ backgroundColor: "var(--bg-elevated)" }}
                      >
                        {showApiKey ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
                      </button>
                    </div>
                  </div>
                </>
              )}

              {formError && (
                <div className="rounded-lg bg-red-500/10 px-2.5 py-1.5 text-[11px] text-red-500">
                  {formError}
                </div>
              )}

              <div className="flex justify-end gap-2 pt-1">
                <button
                  type="button"
                  disabled={formBusy}
                  onClick={() => void handleSaveProvider(false)}
                  className="rounded-lg px-3 py-1.5 font-medium hover:bg-[var(--bg-hover)]"
                  style={{
                    backgroundColor: "var(--bg-elevated)",
                    border: "1px solid var(--border-subtle)"
                  }}
                >
                  Save Provider
                </button>
                <button
                  type="button"
                  disabled={formBusy}
                  onClick={() => void handleSaveProvider(true)}
                  className="flex items-center gap-1.5 rounded-lg px-3 py-1.5 font-medium text-white disabled:opacity-50"
                  style={{ backgroundColor: "var(--accent)" }}
                >
                  {formBusy ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <RefreshCw className="h-3.5 w-3.5" />
                  )}
                  <span>Save & Fetch Models</span>
                </button>
              </div>
            </div>
          )}

          {/* Configured Providers & Model Lists */}
          {providers.length > 0 && (
            <ModelCatalogSyncBar
              catalogCount={safeModelCatalog.length}
              syncStatus={modelCatalogSyncStatus}
              syncing={modelCatalogSyncing}
              onSync={async () => {
                await syncModelCatalog();
              }}
            />
          )}
          <div className="space-y-3">
            {providers.map((prov) => {
              const provModels = allModels.filter((m) => m.providerId === prov.id);
              const enabledCount = provModels.filter((m) => m.enabled !== false).length;
              const isExpanded = expandedProviders[prov.id] ?? true;
              const isFetching = Boolean(fetchingByProvider[prov.id]);
              const feedback = feedbackByProvider[prov.id];
              const query = (modelFilterByProvider[prov.id] ?? "").trim().toLowerCase();
              const onlyEnabled = Boolean(onlyEnabledByProvider[prov.id]);
              const filteredModels = provModels.filter((m) => {
                if (onlyEnabled && m.enabled === false) return false;
                if (!query) return true;
                return (
                  m.model.toLowerCase().includes(query) ||
                  m.label.toLowerCase().includes(query)
                );
              });

              return (
                <div
                  key={prov.id}
                  className="rounded-xl p-3"
                  style={{
                    backgroundColor: "var(--bg-sidebar)",
                    border: "1px solid var(--border-subtle)"
                  }}
                >
                  {/* Provider Header */}
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex min-w-0 items-center gap-2">
                      <button
                        type="button"
                        aria-label={
                          isExpanded
                            ? `Collapse provider ${prov.name}`
                            : `Expand provider ${prov.name}`
                        }
                        title={isExpanded ? "Collapse provider" : "Expand provider"}
                        onClick={() =>
                          setExpandedProviders((prev) => ({
                            ...prev,
                            [prov.id]: !isExpanded
                          }))
                        }
                        className="rounded p-0.5 hover:bg-[var(--bg-hover)]"
                      >
                        {isExpanded ? (
                          <ChevronDown className="h-3.5 w-3.5" />
                        ) : (
                          <ChevronRight className="h-3.5 w-3.5" />
                        )}
                      </button>

                      <input
                        type="checkbox"
                        aria-label={`Enable provider ${prov.name}`}
                        checked={prov.enabled !== false}
                        onChange={(e) => void toggleProviderEnabled(prov.id, e.target.checked)}
                      />

                      <span className="truncate font-semibold">{prov.name}</span>

                      <span
                        className="font-code rounded px-1.5 py-0.5 text-[10px]"
                        style={{
                          backgroundColor: "var(--bg-elevated)",
                          color: "var(--text-secondary)"
                        }}
                      >
                        {PROVIDER_TYPE_META[prov.type].label}
                      </span>

                      <span
                        className="font-code text-[11px]"
                        style={{
                          color: enabledCount > 0 ? "var(--accent)" : "var(--text-muted)"
                        }}
                      >
                        {enabledCount}/{provModels.length} enabled
                      </span>
                    </div>

                    <div className="flex items-center gap-1.5">
                      <button
                        type="button"
                        aria-label={`Fetch models for ${prov.name}`}
                        disabled={isFetching}
                        onClick={() => void handleFetchModels(prov.id)}
                        className="flex items-center gap-1 rounded-lg px-2.5 py-1 text-[11px] font-medium text-white disabled:opacity-50"
                        style={{ backgroundColor: "var(--accent)" }}
                      >
                        {isFetching ? (
                          <Loader2 className="h-3 w-3 animate-spin" />
                        ) : (
                          <RefreshCw className="h-3 w-3" />
                        )}
                        <span>{isFetching ? "Fetching..." : "Fetch Models"}</span>
                      </button>

                      <button
                        type="button"
                        title="Edit provider"
                        aria-label={`Edit provider ${prov.name}`}
                        onClick={() => openEditForm(prov)}
                        className="rounded-lg p-1.5 hover:bg-[var(--bg-hover)]"
                      >
                        <Pencil className="h-3.5 w-3.5" />
                      </button>

                      <button
                        type="button"
                        title="Delete provider"
                        aria-label={`Delete provider ${prov.name}`}
                        onClick={() => {
                          if (editingProviderId === prov.id) resetForm();
                          void deleteProvider(prov.id);
                        }}
                        className="rounded-lg p-1.5 hover:bg-[var(--bg-hover)]"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  </div>

                  {prov.baseUrl && (
                    <div
                      className="font-code mt-1 truncate pl-6 text-[11px]"
                      style={{ color: "var(--text-muted)" }}
                    >
                      {prov.baseUrl}
                    </div>
                  )}

                  {feedback && (
                    <div
                      className={`mt-2 rounded-lg px-2.5 py-1.5 text-[11px] ${
                        feedback.ok ? "" : "bg-red-500/10 text-red-500"
                      }`}
                      style={
                        feedback.ok
                          ? {
                              backgroundColor: "var(--accent-soft)",
                              color: "var(--text-primary)"
                            }
                          : undefined
                      }
                    >
                      {feedback.text}
                    </div>
                  )}

                  {isExpanded && (
                    <div className="mt-3 space-y-2 pt-2" style={{ borderTop: "1px solid var(--border-subtle)" }}>
                      {/* Filter & Manual Model Add Bar */}
                      <div className="flex flex-wrap items-center gap-2">
                        {provModels.length > 0 && (
                          <>
                            <input
                              type="text"
                              placeholder="Filter models..."
                              value={modelFilterByProvider[prov.id] ?? ""}
                              onChange={(e) =>
                                setModelFilterByProvider((prev) => ({
                                  ...prev,
                                  [prov.id]: e.target.value
                                }))
                              }
                              className="flex-1 rounded-lg px-2.5 py-1 text-[11px] outline-none"
                              style={{ backgroundColor: "var(--bg-elevated)" }}
                            />
                            <label
                              className="flex items-center gap-1 text-[11px]"
                              style={{ color: "var(--text-secondary)" }}
                            >
                              <input
                                type="checkbox"
                                checked={onlyEnabled}
                                onChange={(e) =>
                                  setOnlyEnabledByProvider((prev) => ({
                                    ...prev,
                                    [prov.id]: e.target.checked
                                  }))
                                }
                              />
                              <span>Enabled only</span>
                            </label>
                          </>
                        )}
                      </div>

                      {/* Manual Model ID Adder */}
                      <CustomModelEditorForm
                        mode="create"
                        providerName={prov.name}
                        providerType={prov.type}
                        catalog={safeModelCatalog}
                        onSubmit={async (payload) => {
                          await addCustomModel(prov.id, payload);
                        }}
                      />

                      {/* Models List */}
                      {filteredModels.length === 0 ? (
                        <div className="py-2 text-[11px]" style={{ color: "var(--text-muted)" }}>
                          {provModels.length === 0
                            ? 'No models yet. Click "Fetch Models" or enter a model ID manually.'
                            : "No models match your current filter."}
                        </div>
                      ) : (
                        <div className="slim-scroll max-h-64 space-y-1.5 overflow-y-auto pr-1">
                          {filteredModels.map((m) => {
                            const isEnabled = m.enabled !== false;
                            const isActive = settings.activeModelId === m.id;
                            const isEditingModel = editingModelId === m.id;
                            const effortOptions: ReasoningEffort[] =
                              m.supportedReasoningEfforts && m.supportedReasoningEfforts.length > 0
                                ? m.supportedReasoningEfforts
                                : ["low", "medium", "high", "xhigh"];
                            return (
                              <div
                                key={m.id}
                                className="space-y-1.5 rounded-lg px-2.5 py-1.5"
                                style={{ backgroundColor: "var(--bg-elevated)" }}
                              >
                                <div className="flex items-center justify-between gap-2">
                                  <label className="flex min-w-0 flex-1 cursor-pointer items-center gap-2">
                                    <input
                                      type="checkbox"
                                      aria-label={`Enable model ${m.model}`}
                                      checked={isEnabled}
                                      onChange={(e) =>
                                        void toggleModelEnabled(m.id, e.target.checked)
                                      }
                                    />
                                    <div className="min-w-0 space-y-0.5">
                                      <div className="truncate font-medium">{m.label}</div>
                                      {m.label !== m.model && (
                                        <div
                                          className="font-code truncate text-[10px]"
                                          style={{ color: "var(--text-muted)" }}
                                        >
                                          {m.model}
                                        </div>
                                      )}
                                      <ModelCapabilityBadges
                                        supportsVision={m.supportsVision}
                                        contextWindowTokens={m.contextWindowTokens}
                                        maxOutputTokens={m.maxOutputTokens}
                                        supportsReasoning={m.supportsReasoning}
                                        supportedReasoningEfforts={m.supportedReasoningEfforts}
                                        catalogModelId={m.catalogModelId}
                                      />
                                    </div>
                                  </label>

                                  <div className="flex shrink-0 items-center gap-1.5">
                                    {isEnabled && (
                                      <>
                                        {m.supportsReasoning && (
                                          <select
                                            aria-label={`Reasoning effort for ${m.model}`}
                                            value={
                                              effortOptions.includes(m.reasoningEffort)
                                                ? m.reasoningEffort
                                                : effortOptions[effortOptions.length - 1]
                                            }
                                            onChange={(e) =>
                                              void updateModelConfig(m.id, {
                                                reasoningEffort: e.target.value as ReasoningEffort
                                              })
                                            }
                                            className="rounded px-1.5 py-0.5 text-[11px] outline-none"
                                            style={{ backgroundColor: "var(--bg-sidebar)" }}
                                          >
                                            {effortOptions.map((eff) => (
                                              <option key={eff} value={eff}>
                                                {eff}
                                              </option>
                                            ))}
                                          </select>
                                        )}

                                        {isActive ? (
                                          <span
                                            className="flex items-center gap-0.5 rounded px-1.5 py-0.5 text-[10px] font-medium"
                                            style={{
                                              backgroundColor: "var(--accent-soft)",
                                              color: "var(--accent)"
                                            }}
                                          >
                                            <Check className="h-2.5 w-2.5" />
                                            <span>Active</span>
                                          </span>
                                        ) : (
                                          <button
                                            type="button"
                                            onClick={() => void setActiveModel(m.id)}
                                            className="rounded px-1.5 py-0.5 text-[10px] hover:bg-[var(--bg-hover)]"
                                            style={{ color: "var(--text-secondary)" }}
                                          >
                                            Use
                                          </button>
                                        )}
                                      </>
                                    )}

                                    <button
                                      type="button"
                                      title="Edit model metadata"
                                      aria-label={`Edit model ${m.model}`}
                                      onClick={() => setEditingModelId(isEditingModel ? null : m.id)}
                                      className="rounded p-1 hover:bg-[var(--bg-hover)]"
                                      style={{ color: "var(--text-muted)" }}
                                    >
                                      <Pencil className="h-3 w-3" />
                                    </button>

                                    <button
                                      type="button"
                                      title="Remove model"
                                      aria-label={`Delete model ${m.model}`}
                                      onClick={() => void deleteModel(m.id)}
                                      className="rounded p-1 hover:bg-[var(--bg-hover)]"
                                      style={{ color: "var(--text-muted)" }}
                                    >
                                      <Trash2 className="h-3 w-3" />
                                    </button>
                                  </div>
                                </div>

                                {isEditingModel && (
                                  <CustomModelEditorForm
                                    mode="edit"
                                    providerName={prov.name}
                                    providerType={prov.type}
                                    catalog={safeModelCatalog}
                                    initialModel={m}
                                    onSubmit={async (payload) => {
                                      await updateModelConfig(m.id, {
                                        label: payload.label,
                                        catalogModelId: payload.catalogModelId,
                                        supportsVision: payload.supportsVision,
                                        contextWindowTokens: payload.contextWindowTokens,
                                        maxOutputTokens: payload.maxOutputTokens,
                                        supportsReasoning: payload.supportsReasoning,
                                        supportedReasoningEfforts: payload.supportedReasoningEfforts,
                                        reasoningEffort: payload.reasoningEffort
                                      });
                                      setEditingModelId(null);
                                    }}
                                    onCancel={() => setEditingModelId(null)}
                                  />
                                )}
                              </div>
                            );
                          })}
                        </div>
                      )}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </section>
        )}

        {/* 2. MCP Connectors Section */}
        {settings && (
        <section
          ref={mcpSectionRef}
          tabIndex={-1}
          data-testid="settings-mcp-section"
          className="space-y-3 pt-4 outline-none"
          style={{ borderTop: "1px solid var(--border-subtle)" }}
        >
          <div className="flex items-center justify-between gap-3">
            <div>
              <h3 className="flex items-center gap-1.5 text-sm font-semibold">
                <Plug className="h-3.5 w-3.5" style={{ color: "var(--accent)" }} />
                <span>MCP Connectors</span>
              </h3>
              <p className="mt-0.5 text-[11px]" style={{ color: "var(--text-secondary)" }}>
                Connect local stdio commands or remote SSE / Streamable HTTP MCP servers to expose external tools.
              </p>
            </div>
            {!mcpFormOpen && (
              <button
                ref={addMcpButtonRef}
                type="button"
                onClick={openAddMcpForm}
                className="flex shrink-0 items-center gap-1 rounded-lg px-3 py-1.5 font-medium text-white"
                style={{ backgroundColor: "var(--accent)" }}
              >
                <Plus className="h-3.5 w-3.5" />
                <span>Add Connector</span>
              </button>
            )}
          </div>

          {mcpFormOpen && (
            <div
              className="space-y-2.5 rounded-xl p-3.5"
              style={{
                backgroundColor: "var(--bg-sidebar)",
                border: "1px solid var(--border-strong)"
              }}
            >
              <div className="flex items-center justify-between">
                <div className="font-semibold">
                  {editingMcpId ? "Edit MCP Connector" : "Add MCP Connector"}
                </div>
                <button
                  type="button"
                  onClick={resetMcpForm}
                  className="rounded px-2 py-0.5 text-[11px] hover:bg-[var(--bg-hover)]"
                  style={{ color: "var(--text-secondary)" }}
                >
                  Cancel
                </button>
              </div>

              <div className="grid grid-cols-2 gap-2">
                <div>
                  <label
                    className="mb-1 block text-[11px]"
                    style={{ color: "var(--text-secondary)" }}
                  >
                    Connector Name
                  </label>
                  <input
                    ref={mcpNameInputRef}
                    type="text"
                    aria-label="MCP Connector Name"
                    placeholder="e.g. Context7 or Filesystem"
                    value={mcpName}
                    onChange={(e) => {
                      setMcpName(e.target.value);
                      if (mcpFormError) setMcpFormError(null);
                    }}
                    className="w-full rounded-lg px-2.5 py-1.5 outline-none"
                    style={{
                      backgroundColor: "var(--bg-elevated)",
                      color: "var(--text-primary)",
                      border: "1px solid var(--border-subtle)"
                    }}
                  />
                </div>

                <div>
                  <label
                    className="mb-1 block text-[11px]"
                    style={{ color: "var(--text-secondary)" }}
                  >
                    Transport
                  </label>
                  <select
                    aria-label="MCP Transport"
                    value={mcpTransport}
                    onChange={(e) => {
                      setMcpTransport(e.target.value as McpTransport);
                      if (mcpFormError) setMcpFormError(null);
                    }}
                    className="w-full rounded-lg px-2.5 py-1.5 outline-none"
                    style={{
                      backgroundColor: "var(--bg-elevated)",
                      color: "var(--text-primary)",
                      border: "1px solid var(--border-subtle)"
                    }}
                  >
                    {(Object.keys(MCP_TRANSPORT_META) as McpTransport[]).map((key) => (
                      <option key={key} value={key}>
                        {MCP_TRANSPORT_META[key].label}
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              <div>
                <label
                  className="mb-1 block text-[11px]"
                  style={{ color: "var(--text-secondary)" }}
                >
                  Description (optional)
                </label>
                <input
                  type="text"
                  aria-label="MCP Description"
                  placeholder="Optional note about what tools this connector provides"
                  value={mcpDescription}
                  onChange={(e) => setMcpDescription(e.target.value)}
                  className="w-full rounded-lg px-2.5 py-1.5 outline-none"
                  style={{
                    backgroundColor: "var(--bg-elevated)",
                    color: "var(--text-primary)",
                    border: "1px solid var(--border-subtle)"
                  }}
                />
              </div>

              {mcpTransport === "stdio" ? (
                <div className="grid grid-cols-2 gap-2">
                  <div>
                    <label
                      className="mb-1 block text-[11px]"
                      style={{ color: "var(--text-secondary)" }}
                    >
                      Command
                    </label>
                    <input
                      type="text"
                      aria-label="MCP Command"
                      placeholder="e.g. npx, uvx, node"
                      value={mcpCommand}
                      onChange={(e) => {
                        setMcpCommand(e.target.value);
                        if (mcpFormError) setMcpFormError(null);
                      }}
                      className="font-code w-full rounded-lg px-2.5 py-1.5 outline-none"
                      style={{
                        backgroundColor: "var(--bg-elevated)",
                        color: "var(--text-primary)",
                        border: "1px solid var(--border-subtle)"
                      }}
                    />
                  </div>

                  <div>
                    <label
                      className="mb-1 block text-[11px]"
                      style={{ color: "var(--text-secondary)" }}
                    >
                      Arguments (optional)
                    </label>
                    <input
                      type="text"
                      aria-label="MCP Arguments"
                      placeholder="e.g. -y @upstash/context7-mcp"
                      value={mcpArgsInput}
                      onChange={(e) => setMcpArgsInput(e.target.value)}
                      className="font-code w-full rounded-lg px-2.5 py-1.5 outline-none"
                      style={{
                        backgroundColor: "var(--bg-elevated)",
                        color: "var(--text-primary)",
                        border: "1px solid var(--border-subtle)"
                      }}
                    />
                  </div>
                </div>
              ) : (
                <div>
                  <label
                    className="mb-1 block text-[11px]"
                    style={{ color: "var(--text-secondary)" }}
                  >
                    Server URL
                  </label>
                  <input
                    type="url"
                    aria-label="MCP Server URL"
                    placeholder={MCP_TRANSPORT_META[mcpTransport].urlPlaceholder}
                    value={mcpUrl}
                    onChange={(e) => {
                      setMcpUrl(e.target.value);
                      if (mcpFormError) setMcpFormError(null);
                    }}
                    className="font-code w-full rounded-lg px-2.5 py-1.5 outline-none"
                    style={{
                      backgroundColor: "var(--bg-elevated)",
                      color: "var(--text-primary)",
                      border: "1px solid var(--border-subtle)"
                    }}
                  />
                </div>
              )}

              <label className="flex cursor-pointer items-center gap-1.5 text-[11px]">
                <input
                  type="checkbox"
                  aria-label="Enable MCP Connector"
                  checked={mcpEnabled}
                  onChange={(e) => setMcpEnabled(e.target.checked)}
                />
                <span>Enable connector</span>
              </label>

              {mcpFormError && (
                <div
                  role="alert"
                  data-testid="mcp-form-error"
                  className="rounded-lg bg-red-500/10 px-2.5 py-1.5 text-[11px]"
                  style={{ color: "var(--diff-del-fg)" }}
                >
                  {mcpFormError}
                </div>
              )}

              <div className="flex justify-end gap-2 pt-1">
                <button
                  type="button"
                  onClick={resetMcpForm}
                  className="rounded-lg px-3 py-1.5 font-medium hover:bg-[var(--bg-hover)]"
                  style={{
                    backgroundColor: "var(--bg-elevated)",
                    border: "1px solid var(--border-subtle)"
                  }}
                >
                  Cancel
                </button>
                <button
                  type="button"
                  disabled={mcpFormBusy}
                  onClick={() => void handleSaveMcpServer()}
                  className="flex items-center gap-1.5 rounded-lg px-3 py-1.5 font-medium text-white disabled:opacity-50"
                  style={{ backgroundColor: "var(--accent)" }}
                >
                  {mcpFormBusy && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                  <span>{editingMcpId ? "Update Connector" : "Save Connector"}</span>
                </button>
              </div>
            </div>
          )}

          {mcpFeedback && (
            <div
              role="status"
              className={`rounded-lg px-2.5 py-1.5 text-[11px] ${
                mcpFeedback.ok ? "" : "bg-red-500/10"
              }`}
              style={
                mcpFeedback.ok
                  ? { backgroundColor: "var(--accent-soft)", color: "var(--text-primary)" }
                  : { color: "var(--diff-del-fg)" }
              }
            >
              {mcpFeedback.text}
            </div>
          )}

          {mcpServers.length === 0 ? (
            !mcpFormOpen && (
              <div
                className="rounded-xl px-3.5 py-3 text-[11px]"
                style={{
                  backgroundColor: "var(--bg-sidebar)",
                  border: "1px dashed var(--border-strong)",
                  color: "var(--text-muted)"
                }}
              >
                No MCP connectors configured yet. Click &quot;Add Connector&quot; to connect local stdio or remote HTTP/SSE servers.
              </div>
            )
          ) : (
            <div className="space-y-2">
              {mcpServers.map((srv) => {
                const detailLine =
                  srv.transport === "stdio"
                    ? [srv.command, formatMcpArgs(srv.args)].filter(Boolean).join(" ")
                    : (srv.url ?? "");
                return (
                  <div
                    key={srv.id}
                    data-testid={`mcp-item-${srv.id}`}
                    className="flex items-center justify-between gap-2 rounded-xl px-3 py-2.5"
                    style={{
                      backgroundColor: "var(--bg-sidebar)",
                      border: "1px solid var(--border-subtle)"
                    }}
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <input
                          type="checkbox"
                          aria-label={`Enable connector ${srv.name}`}
                          checked={srv.enabled}
                          onChange={(e) => void handleToggleMcpServer(srv, e.target.checked)}
                        />
                        <span className="truncate font-semibold">{srv.name}</span>
                        <span
                          className="font-code rounded px-1.5 py-0.5 text-[10px]"
                          style={{
                            backgroundColor: "var(--bg-elevated)",
                            color: "var(--text-secondary)"
                          }}
                        >
                          {MCP_TRANSPORT_META[srv.transport].shortLabel}
                        </span>
                        <span
                          className="rounded px-1.5 py-0.5 text-[10px] font-medium"
                          style={
                            srv.enabled
                              ? { backgroundColor: "var(--accent-soft)", color: "var(--accent)" }
                              : { backgroundColor: "var(--bg-elevated)", color: "var(--text-muted)" }
                          }
                        >
                          {srv.enabled ? "Active" : "Off"}
                        </span>
                      </div>
                      {srv.description && (
                        <div
                          className="mt-1 truncate pl-6 text-[11px]"
                          style={{ color: "var(--text-secondary)" }}
                        >
                          {srv.description}
                        </div>
                      )}
                      {detailLine && (
                        <div
                          title={detailLine}
                          className="font-code mt-0.5 truncate pl-6 text-[11px]"
                          style={{ color: "var(--text-muted)" }}
                        >
                          {detailLine}
                        </div>
                      )}
                    </div>

                    <div className="flex shrink-0 items-center gap-1">
                      <button
                        type="button"
                        title="Edit connector"
                        aria-label={`Edit connector ${srv.name}`}
                        onClick={() => openEditMcpForm(srv)}
                        className="rounded-lg p-1.5 hover:bg-[var(--bg-hover)]"
                      >
                        <Pencil className="h-3.5 w-3.5" />
                      </button>
                      <button
                        type="button"
                        title="Delete connector"
                        aria-label={`Delete connector ${srv.name}`}
                        onClick={() => void handleDeleteMcpServer(srv)}
                        className="rounded-lg p-1.5 hover:bg-[var(--bg-hover)]"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </section>
        )}

        {/* 2b. Context Compaction Settings Section */}
        {settings && (() => {
          const savedThresholdPct = Math.round((settings.autocompactThresholdRatio ?? 0.82) * 100);
          const savedBufferPct = Math.round((settings.autocompactBufferRatio ?? 0.15) * 100);
          const clampedThresholdPct = Number.isFinite(thresholdPctDraft)
            ? Math.min(95, Math.max(40, Math.round(thresholdPctDraft)))
            : savedThresholdPct;
          const clampedBufferPct = Number.isFinite(bufferPctDraft)
            ? Math.min(30, Math.max(5, Math.round(bufferPctDraft)))
            : savedBufferPct;
          const hasCompactionChanges =
            clampedThresholdPct !== savedThresholdPct ||
            clampedBufferPct !== savedBufferPct;
          const isDefaultCompaction =
            clampedThresholdPct === 82 && clampedBufferPct === 15;

          const handleSaveCompactionSettings = async () => {
            setCompactionBusy(true);
            setCompactionFeedback(null);
            try {
              const nextThresholdRatio = Number((clampedThresholdPct / 100).toFixed(2));
              const nextBufferRatio = Number((clampedBufferPct / 100).toFixed(2));
              setThresholdPctDraft(clampedThresholdPct);
              setBufferPctDraft(clampedBufferPct);
              await updateSettings({
                autocompactThresholdRatio: nextThresholdRatio,
                autocompactBufferRatio: nextBufferRatio
              });
              setCompactionFeedback({
                ok: true,
                text: `Compaction policy updated: auto-compact at ${clampedThresholdPct}%, buffer ${clampedBufferPct}%.`
              });
            } catch (err) {
              setCompactionFeedback({
                ok: false,
                text: err instanceof Error ? err.message : String(err)
              });
            } finally {
              setCompactionBusy(false);
            }
          };

          const handleResetCompactionDefaults = async () => {
            setThresholdPctDraft(82);
            setBufferPctDraft(15);
            if (savedThresholdPct === 82 && savedBufferPct === 15) {
              setCompactionFeedback({ ok: true, text: "Already using default thresholds (82% / 15%)." });
              return;
            }
            setCompactionBusy(true);
            setCompactionFeedback(null);
            try {
              await updateSettings({
                autocompactThresholdRatio: 0.82,
                autocompactBufferRatio: 0.15
              });
              setCompactionFeedback({
                ok: true,
                text: "Restored default compaction policy (82% threshold / 15% buffer)."
              });
            } catch (err) {
              setCompactionFeedback({
                ok: false,
                text: err instanceof Error ? err.message : String(err)
              });
            } finally {
              setCompactionBusy(false);
            }
          };

          return (
            <section
              ref={compactionSectionRef}
              tabIndex={-1}
              data-testid="settings-compaction-section"
              className="space-y-3 pt-4 outline-none"
              style={{ borderTop: "1px solid var(--border-subtle)" }}
            >
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div>
                  <h3 className="flex items-center gap-1.5 text-sm font-semibold">
                    <SlidersHorizontal className="h-3.5 w-3.5" style={{ color: "var(--accent)" }} />
                    <span>Context Compaction</span>
                  </h3>
                  <p className="mt-0.5 text-[11px]" style={{ color: "var(--text-secondary)" }}>
                    Configure automatic summarization threshold and reserved buffer ratio for the context window.
                  </p>
                </div>
                <div className="flex shrink-0 items-center gap-2">
                  <button
                    type="button"
                    disabled={compactionBusy || isDefaultCompaction}
                    onClick={() => void handleResetCompactionDefaults()}
                    className="rounded-lg px-2.5 py-1.5 text-[11px] font-medium hover:bg-[var(--bg-hover)] disabled:cursor-not-allowed disabled:opacity-45"
                    style={{
                      backgroundColor: "var(--bg-elevated)",
                      border: "1px solid var(--border-subtle)",
                      color: "var(--text-secondary)"
                    }}
                  >
                    Reset Defaults
                  </button>
                  <button
                    type="button"
                    data-testid="save-compaction-settings-btn"
                    disabled={compactionBusy || !hasCompactionChanges}
                    onClick={() => void handleSaveCompactionSettings()}
                    className="flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-[11px] font-medium text-white disabled:cursor-not-allowed disabled:opacity-45"
                    style={{ backgroundColor: "var(--accent)" }}
                  >
                    {compactionBusy && <Loader2 className="h-3 w-3 animate-spin" />}
                    <span>Save Compaction Settings</span>
                  </button>
                </div>
              </div>

              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div
                  className="space-y-2 rounded-xl p-3"
                  style={{
                    backgroundColor: "var(--bg-sidebar)",
                    border: "1px solid var(--border-subtle)"
                  }}
                >
                  <div className="flex items-center justify-between gap-2">
                    <label
                      htmlFor="compaction-threshold-input"
                      className="text-xs font-medium"
                      style={{ color: "var(--text-primary)" }}
                    >
                      Autocompact Threshold
                    </label>
                    <div className="flex items-center gap-1">
                      <input
                        id="compaction-threshold-input"
                        type="number"
                        aria-label="Autocompact Threshold Value (%)"
                        min={40}
                        max={95}
                        step={1}
                        value={thresholdPctDraft}
                        onChange={(e) => {
                          setThresholdPctDraft(Number(e.target.value));
                          if (compactionFeedback) setCompactionFeedback(null);
                        }}
                        onBlur={() => setThresholdPctDraft(clampedThresholdPct)}
                        className="font-code w-14 rounded-md px-1.5 py-0.5 text-right text-xs outline-none"
                        style={{
                          backgroundColor: "var(--bg-elevated)",
                          border: "1px solid var(--border-subtle)",
                          color: "var(--text-primary)"
                        }}
                      />
                      <span className="font-code text-xs" style={{ color: "var(--text-muted)" }}>
                        %
                      </span>
                    </div>
                  </div>
                  <input
                    ref={thresholdSliderRef}
                    type="range"
                    aria-label="Autocompact Threshold (%)"
                    min={40}
                    max={95}
                    step={1}
                    value={clampedThresholdPct}
                    onChange={(e) => {
                      setThresholdPctDraft(Number(e.target.value));
                      if (compactionFeedback) setCompactionFeedback(null);
                    }}
                    className="w-full accent-[var(--accent)]"
                  />
                  <p className="text-[10.5px] leading-snug" style={{ color: "var(--text-muted)" }}>
                    Triggers automatic summary compaction when active context usage reaches {clampedThresholdPct}% (range 40%–95%).
                  </p>
                </div>

                <div
                  className="space-y-2 rounded-xl p-3"
                  style={{
                    backgroundColor: "var(--bg-sidebar)",
                    border: "1px solid var(--border-subtle)"
                  }}
                >
                  <div className="flex items-center justify-between gap-2">
                    <label
                      htmlFor="compaction-buffer-input"
                      className="text-xs font-medium"
                      style={{ color: "var(--text-primary)" }}
                    >
                      Autocompact Buffer
                    </label>
                    <div className="flex items-center gap-1">
                      <input
                        id="compaction-buffer-input"
                        type="number"
                        aria-label="Autocompact Buffer Value (%)"
                        min={5}
                        max={30}
                        step={1}
                        value={bufferPctDraft}
                        onChange={(e) => {
                          setBufferPctDraft(Number(e.target.value));
                          if (compactionFeedback) setCompactionFeedback(null);
                        }}
                        onBlur={() => setBufferPctDraft(clampedBufferPct)}
                        className="font-code w-14 rounded-md px-1.5 py-0.5 text-right text-xs outline-none"
                        style={{
                          backgroundColor: "var(--bg-elevated)",
                          border: "1px solid var(--border-subtle)",
                          color: "var(--text-primary)"
                        }}
                      />
                      <span className="font-code text-xs" style={{ color: "var(--text-muted)" }}>
                        %
                      </span>
                    </div>
                  </div>
                  <input
                    type="range"
                    aria-label="Autocompact Buffer (%)"
                    min={5}
                    max={30}
                    step={1}
                    value={clampedBufferPct}
                    onChange={(e) => {
                      setBufferPctDraft(Number(e.target.value));
                      if (compactionFeedback) setCompactionFeedback(null);
                    }}
                    className="w-full accent-[var(--accent)]"
                  />
                  <p className="text-[10.5px] leading-snug" style={{ color: "var(--text-muted)" }}>
                    Reserves {clampedBufferPct}% headroom in Context Monitor for summarization &amp; reply generation (range 5%–30%).
                  </p>
                </div>
              </div>

              {clampedThresholdPct + clampedBufferPct > 100 && (
                <div
                  className="rounded-lg px-2.5 py-1.5 text-[11px]"
                  style={{
                    backgroundColor: "var(--bg-sidebar)",
                    border: "1px solid var(--border-strong)",
                    color: "var(--text-secondary)"
                  }}
                >
                  Tip: Threshold ({clampedThresholdPct}%) + Buffer ({clampedBufferPct}%) exceeds 100%. Consider lowering threshold below {100 - clampedBufferPct}% so auto-compaction fires before entering the reserved buffer.
                </div>
              )}

              {compactionFeedback && (
                <div
                  role="status"
                  data-testid="compaction-settings-feedback"
                  className={`rounded-lg px-2.5 py-1.5 text-[11px] ${
                    compactionFeedback.ok ? "" : "bg-red-500/10"
                  }`}
                  style={
                    compactionFeedback.ok
                      ? { backgroundColor: "var(--accent-soft)", color: "var(--text-primary)" }
                      : { color: "var(--diff-del-fg)" }
                  }
                >
                  {compactionFeedback.text}
                </div>
              )}
            </section>
          );
        })()}

        {/* 2c. Appearance & Preferences Section */}
        <AppearancePreferencesSection sectionRef={appearanceSectionRef} />

        {/* 3. Remote Gateway / Control Center Connection Section */}
        {isControlCenterMode ? (
          <section
            className="space-y-2 rounded-xl p-3 text-xs"
            style={{ backgroundColor: "var(--bg-sidebar)" }}
          >
            <div className="font-semibold">
              {executionMode === "local-daemon"
                ? "Local Daemon & Control Center Auth"
                : "Control Center Connection (Cloud Sandbox)"}
            </div>
            <div className="grid grid-cols-2 gap-2 text-[11px]" style={{ color: "var(--text-secondary)" }}>
              <div>
                Organization: <strong style={{ color: "var(--text-primary)" }}>{activeOrg?.name}</strong>
              </div>
              {executionMode === "cloud" ? (
                <div>
                  Workspace:{" "}
                  <strong style={{ color: "var(--text-primary)" }}>
                    {workspaces.find((w) => w.id === activeWorkspaceId)?.name ?? activeWorkspaceId}
                  </strong>
                </div>
              ) : (
                <div>
                  Runtime: <strong style={{ color: "var(--text-primary)" }}>Local Daemon</strong>
                </div>
              )}
              <div className="col-span-2 truncate font-code">
                Control Center: {controlCenterUrl}
              </div>
              {executionMode === "local-daemon" && (
                <div className="col-span-2 truncate font-code">
                  Local Daemon: {platformBridge?.localDaemonUrl || platformBridge?.defaultServerUrl}
                </div>
              )}
            </div>
          </section>
        ) : (
        <section
          className="space-y-2 rounded-xl p-3"
          style={{ backgroundColor: "var(--bg-sidebar)" }}
        >
          <div className="font-semibold">Connect Remote Gateway / Local Daemon</div>
          <div className="flex gap-2">
            <input
              type="text"
              value={gatewayInput}
              onChange={(e) => {
                setGatewayInput(e.target.value);
                setGatewayFeedback(null);
              }}
              placeholder="http://127.0.0.1:14310 or https://cloud-control-plane..."
              className="font-code flex-1 rounded-lg px-2.5 py-1.5 outline-none"
              style={{ backgroundColor: "var(--bg-elevated)" }}
            />
            <button
              type="button"
              disabled={gatewayBusy}
              onClick={() => void handleConnectGateway()}
              className="rounded-lg px-3 py-1.5 font-medium text-white disabled:opacity-60"
              style={{ backgroundColor: "var(--accent)" }}
            >
              {gatewayBusy ? "Connecting..." : "Connect"}
            </button>
          </div>
          {gatewayFeedback && (
            <div
              role="status"
              className="text-[12px]"
              style={{ color: gatewayFeedback.ok ? "var(--text-secondary)" : "rgb(239 68 68)" }}
            >
              {gatewayFeedback.text}
            </div>
          )}
        </section>
        )}
      </div>
    </ModalBackdrop>
  );
};
