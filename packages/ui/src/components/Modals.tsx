import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  Archive,
  Bookmark,
  Bot,
  Check,
  CheckSquare,
  Cloud,
  Copy,
  FileDiff,
  FileText,
  Filter,
  ListTodo,
  Loader2,
  MessageSquare,
  Pause,
  Pencil,
  Play,
  Plus,
  Search,
  Sparkles,
  Terminal,
  Trash2,
  User,
  X
} from "lucide-react";
import {
  findHighlightRanges,
  formatRoutineTimezoneLabel,
  resolveRoutineTimezone,
  validateCronExpression,
  type RoutineDefinition,
  type SearchMatchRange,
  type SessionSearchDateRange,
  type SessionSearchHitKind,
  type SessionSearchOutcome,
  type SessionSearchResultItem,
  type SessionSearchScope,
  type SessionSearchSubHit,
  type SessionStatus
} from "@tracking-harness/protocol";
import {
  buildSavedSearchDefaultLabel,
  loadSavedSearches,
  persistSavedSearches,
  upsertSavedSearch,
  type SavedSearchPreset
} from "../utils/saved-searches.js";
import {
  isUnifiedDesktopMode,
  resolveSessionOrigin,
  useHarnessStore,
  type SearchSourceFilter,
  type SessionLocateTarget
} from "../store/useHarnessStore.js";
import { ConfigScopeSwitch, useScopedConfigData } from "./ConfigScopeSwitch.js";
import { Switch } from "../primitives/index.js";
import {
  buildEditableContextMenuItems,
  isTextEditableElement,
  useOptionalContextMenu
} from "./ContextMenu.js";
import {
  CustomizeBotsSection,
  CustomizeMemorySection,
  CustomizeSkillsSection
} from "./CustomizeSections.js";

export { SettingsModal } from "./settings/SettingsModal.js";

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
    if (
      child === topModal ||
      child.hasAttribute("data-context-menu-portal") ||
      child.hasAttribute("data-floating-portal")
    ) {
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
  dialogClassName?: string;
  bodyClassName?: string;
  headerActions?: React.ReactNode;
  children: React.ReactNode;
}> = ({
  title,
  onClose,
  maxWidthClass = "max-w-2xl",
  dialogClassName = "",
  bodyClassName = "slim-scroll flex-1 overflow-y-auto p-5 text-xs",
  headerActions,
  children
}) => {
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
      if (e.defaultPrevented || e.isComposing) return;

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
          target.closest('[data-context-menu-portal="true"], [data-floating-portal="true"]')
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
        className={`flex max-h-[85vh] w-full ${maxWidthClass} flex-col overflow-hidden rounded-2xl outline-none bg-elevated text-fg border border-strong shadow-popover ${dialogClassName}`}
      >
        <header
          className="flex shrink-0 items-center justify-between gap-2 px-5 py-3.5 border-b border-subtle"
        >
          <h2 className="min-w-0 flex-1 truncate text-sm font-semibold" title={title}>{title}</h2>
          {headerActions && <div className="flex shrink-0 items-center gap-1">{headerActions}</div>}
          <button
            type="button"
            aria-label="关闭弹窗"
            onClick={onClose}
            className="shrink-0 rounded-lg p-1 hover:bg-hover"
          >
            <X className="h-4 w-4" />
          </button>
        </header>
        <div ref={bodyRef} className={bodyClassName}>
          {children}
        </div>
      </div>
    </div>
  );

  return typeof document !== "undefined" ? createPortal(overlay, document.body) : overlay;
};

const SEARCH_SCOPE_OPTIONS: ReadonlyArray<{ id: SessionSearchScope; label: string }> = [
  { id: "all", label: "全部" },
  { id: "messages", label: "消息" },
  { id: "plans", label: "计划" },
  { id: "tasks", label: "任务" },
  { id: "artifacts", label: "产物" },
  { id: "diffs", label: "Diff" },
  { id: "tools", label: "工具" },
  { id: "title", label: "标题" }
];

const HIT_KIND_META: Record<
  SessionSearchHitKind,
  { label: string; Icon: React.FC<{ className?: string; style?: React.CSSProperties }> }
> = {
  title: { label: "标题", Icon: FileText },
  user_message: { label: "用户", Icon: User },
  assistant_message: { label: "助手", Icon: Bot },
  plan: { label: "计划", Icon: ListTodo },
  task: { label: "任务", Icon: CheckSquare },
  artifact: { label: "产物", Icon: Sparkles },
  diff: { label: "Diff", Icon: FileDiff },
  tool_output: { label: "工具", Icon: Terminal }
};

const SEARCH_DATE_OPTIONS: ReadonlyArray<{ id: SessionSearchDateRange; label: string }> = [
  { id: "all", label: "全部时间" },
  { id: "today", label: "今天" },
  { id: "7d", label: "近 7 天" },
  { id: "30d", label: "近 30 天" }
];

const SEARCH_STATUS_OPTIONS: ReadonlyArray<{ id: "all" | SessionStatus; label: string }> = [
  { id: "all", label: "全部状态" },
  { id: "idle", label: "空闲" },
  { id: "running", label: "运行中" },
  { id: "awaiting_approval", label: "待审批" },
  { id: "awaiting_clarification", label: "待澄清" },
  { id: "error", label: "异常" }
];

const SEARCH_OUTCOME_OPTIONS: ReadonlyArray<{ id: SessionSearchOutcome; label: string }> = [
  { id: "all", label: "全部结果" },
  { id: "completed", label: "已完成" },
  { id: "in_progress", label: "进行中" },
  { id: "blocked", label: "受阻" },
  { id: "failed", label: "失败" }
];

function formatSearchOutcomeLabel(
  outcome?: "completed" | "in_progress" | "blocked" | "failed"
): { label: string; badgeClass: string } | null {
  switch (outcome) {
    case "completed":
      return { label: "已完成", badgeClass: "bg-status-success-bg text-status-success-fg" };
    case "in_progress":
      return { label: "进行中", badgeClass: "bg-status-accent-bg text-status-accent-fg" };
    case "blocked":
      return { label: "受阻", badgeClass: "bg-status-warn-bg text-status-warn-fg" };
    case "failed":
      return { label: "失败", badgeClass: "bg-status-danger-bg text-status-danger-fg" };
    default:
      return null;
  }
}

function stripMarkdownForSnippet(raw: string): string {
  if (!raw) return "";
  return raw
    .replace(/```[\s\S]*?```/g, (block) =>
      block.replace(/^```[^\n]*\n?/, "").replace(/```$/, "")
    )
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/(^|\s)#{1,6}\s+/g, "$1")
    .replace(/(^|\s)>\s+/g, "$1")
    .replace(/(^|\s)[-*+]\s+(?=\S)/g, "$1")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/__([^_]+)__/g, "$1")
    .replace(/(?<!\w)\*([^*\n]+)\*(?!\w)/g, "$1")
    .replace(/(?<!\w)_([^_\n]+)_(?!\w)/g, "$1")
    .replace(/~~([^~]+)~~/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
}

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
          className="rounded-sm px-0.5 font-medium bg-accent-soft text-accent"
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
  if (diffMs >= 0 && diffMs < 60_000) return "刚刚";
  const d = new Date(ts);
  const now = new Date();
  if (d.toDateString() === now.toDateString()) {
    return d.toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" });
  }
  return d.toLocaleDateString("zh-CN", { month: "numeric", day: "numeric" });
}

const SEARCH_SOURCE_OPTIONS: ReadonlyArray<{ id: SearchSourceFilter; label: string }> = [
  { id: "all", label: "全部" },
  { id: "local", label: "本机" },
  { id: "cloud", label: "云端" }
];

export const SearchModal: React.FC = () => {
  const {
    searchModalOpen,
    setModalOpen,
    sessions,
    projects,
    bots,
    localSessions,
    cloudSessions,
    sessionOriginById,
    platformBridge,
    currentUser,
    authStatus,
    executionMode,
    selectSession,
    openTicketDetail,
    searchSessions,
    showToast
  } = useHarnessStore();
  const isUnifiedDesktop = isUnifiedDesktopMode({
    platformBridge,
    currentUser,
    authStatus
  });
  const [query, setQuery] = useState("");
  const [scope, setScope] = useState<SessionSearchScope>("all");
  const [sourceFilter, setSourceFilter] = useState<SearchSourceFilter>("all");
  const [projectFilter, setProjectFilter] = useState<string>("all");
  const [botFilter, setBotFilter] = useState<string>("all");
  const [dateRange, setDateRange] = useState<SessionSearchDateRange>("all");
  const [sessionStatusFilter, setSessionStatusFilter] = useState<"all" | SessionStatus>("all");
  const [outcomeFilter, setOutcomeFilter] = useState<SessionSearchOutcome>("all");
  const [filtersExpanded, setFiltersExpanded] = useState(false);
  const [includeArchived, setIncludeArchived] = useState(true);
  const [savedSearches, setSavedSearches] = useState<SavedSearchPreset[]>(() =>
    loadSavedSearches()
  );
  const [results, setResults] = useState<SessionSearchResultItem[]>([]);
  const [total, setTotal] = useState(0);
  const [hasMore, setHasMore] = useState(false);
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [activeIndex, setActiveIndex] = useState(0);
  const resultsContainerRef = useRef<HTMLDivElement | null>(null);
  const [searchedQuery, setSearchedQuery] = useState("");
  const inputRef = useRef<HTMLInputElement>(null);
  const reqSeqRef = useRef(0);
  const lastSearchKeyRef = useRef<string>("");
  const prevQueryRef = useRef<string>("");

  const trimmedQuery = query.trim();
  const PAGE_SIZE = 20;

  const projectNameById = React.useMemo(
    () => new Map(projects.map((p) => [p.id, p.name])),
    [projects]
  );
  const botNameById = React.useMemo(
    () => new Map(bots.map((b) => [b.id, b.name])),
    [bots]
  );

  const activeAdvancedFilterCount =
    (projectFilter !== "all" ? 1 : 0) +
    (botFilter !== "all" ? 1 : 0) +
    (dateRange !== "all" ? 1 : 0) +
    (sessionStatusFilter !== "all" ? 1 : 0) +
    (outcomeFilter !== "all" ? 1 : 0);

  useEffect(() => {
    setActiveIndex(0);
  }, [
    scope,
    includeArchived,
    sourceFilter,
    projectFilter,
    botFilter,
    dateRange,
    sessionStatusFilter,
    outcomeFilter,
    trimmedQuery
  ]);

  useEffect(() => {
    const container = resultsContainerRef.current;
    if (!container) return;
    const activeEl = container.querySelector<HTMLElement>(`[data-search-index="${activeIndex}"]`);
    activeEl?.scrollIntoView?.({ block: "nearest" });
  }, [activeIndex]);

  const effectiveSourceFilter: SearchSourceFilter = isUnifiedDesktop ? sourceFilter : "all";

  const buildSearchSignature = (
    targetQuery: string,
    targetScope: SessionSearchScope,
    targetArchived: boolean,
    targetSource: SearchSourceFilter
  ) =>
    [
      targetQuery,
      targetScope,
      targetArchived,
      targetSource,
      projectFilter,
      botFilter,
      dateRange,
      sessionStatusFilter,
      outcomeFilter
    ].join("\0");

  const executeSearch = React.useCallback(
    async (
      targetQuery: string,
      targetScope: SessionSearchScope,
      targetArchived: boolean,
      targetSource: SearchSourceFilter,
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
        const res = await searchSessions(
          {
            query: clean,
            scope: targetScope,
            includeArchived: targetArchived,
            ...(projectFilter !== "all" ? { projectId: projectFilter } : {}),
            ...(botFilter !== "all" ? { botId: botFilter } : {}),
            ...(dateRange !== "all" ? { dateRange } : {}),
            ...(sessionStatusFilter !== "all" ? { sessionStatus: sessionStatusFilter } : {}),
            ...(outcomeFilter !== "all" ? { outcome: outcomeFilter } : {}),
            limit: PAGE_SIZE,
            offset
          },
          isUnifiedDesktop ? { sourceFilter: targetSource } : undefined
        );
        if (reqSeq !== reqSeqRef.current) return;
        const nextItems = Array.isArray(res?.items) ? res.items : [];
        setResults((prev) => (append ? [...prev, ...nextItems] : nextItems));
        setTotal(typeof res?.total === "number" ? res.total : nextItems.length);
        setHasMore(Boolean(res?.hasMore));
        setSearchedQuery(clean);
        lastSearchKeyRef.current = [
          clean,
          targetScope,
          targetArchived,
          targetSource,
          projectFilter,
          botFilter,
          dateRange,
          sessionStatusFilter,
          outcomeFilter
        ].join("\0");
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
    [
      botFilter,
      dateRange,
      isUnifiedDesktop,
      outcomeFilter,
      projectFilter,
      searchSessions,
      sessionStatusFilter
    ]
  );

  // 打开搜索框且已有关键词时执行检索：文本输入防抖 200ms，切换范围/归档/来源/高级筛选立即触发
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
      void executeSearch(trimmedQuery, scope, includeArchived, effectiveSourceFilter, 0, false);
    }, delayMs);
    return () => clearTimeout(timer);
  }, [
    searchModalOpen,
    trimmedQuery,
    scope,
    includeArchived,
    effectiveSourceFilter,
    projectFilter,
    botFilter,
    dateRange,
    sessionStatusFilter,
    outcomeFilter,
    executeSearch
  ]);

  if (!searchModalOpen) return null;

  const isCloudSessionId = (sessionId: string): boolean => {
    if (!isUnifiedDesktop) return false;
    return (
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
        sessionId
      ) === "cloud"
    );
  };

  const recentSessions = sessions
    .filter((s) => {
      if (s.isEphemeral) return false;
      if (!includeArchived && s.isArchived) return false;
      if (projectFilter !== "all" && s.projectId !== projectFilter) return false;
      if (botFilter !== "all" && s.botId !== botFilter) return false;
      if (sessionStatusFilter !== "all" && s.status !== sessionStatusFilter) return false;
      if (effectiveSourceFilter === "local") return !isCloudSessionId(s.id);
      if (effectiveSourceFilter === "cloud") return isCloudSessionId(s.id);
      return true;
    })
    .slice(0, PAGE_SIZE);

  const navigateToResult = (sessionId: string, target?: SessionLocateTarget) => {
    setModalOpen("search", false);
    void Promise.resolve(selectSession(sessionId, true, target)).then(() => {
      if (target?.ticketId && target?.botId) {
        void openTicketDetail(target.botId, target.ticketId);
      }
    });
  };

  const handleSaveCurrentSearch = () => {
    if (!trimmedQuery && activeAdvancedFilterCount === 0 && scope === "all") return;
    const scopeLabel = SEARCH_SCOPE_OPTIONS.find((s) => s.id === scope)?.label;
    const outcomeLabel = SEARCH_OUTCOME_OPTIONS.find((o) => o.id === outcomeFilter)?.label;
    const label = buildSavedSearchDefaultLabel({
      query: trimmedQuery,
      scopeLabel,
      projectName: projectFilter !== "all" ? projectNameById.get(projectFilter) : undefined,
      botName: botFilter !== "all" ? botNameById.get(botFilter) : undefined,
      outcomeLabel
    });
    const next = upsertSavedSearch(savedSearches, {
      label,
      query: trimmedQuery,
      scope,
      projectId: projectFilter,
      botId: botFilter,
      dateRange,
      sessionStatus: sessionStatusFilter,
      outcome: outcomeFilter,
      includeArchived,
      sourceFilter
    });
    setSavedSearches(next);
    persistSavedSearches(next);
    showToast(`已保存搜索条件「${label}」`);
  };

  const handleApplySavedSearch = (preset: SavedSearchPreset) => {
    setQuery(preset.query);
    setScope(preset.scope);
    setProjectFilter(preset.projectId);
    setBotFilter(preset.botId);
    setDateRange(preset.dateRange);
    setSessionStatusFilter(preset.sessionStatus);
    setOutcomeFilter(preset.outcome);
    setIncludeArchived(preset.includeArchived);
    setSourceFilter(preset.sourceFilter);
    if (
      preset.projectId !== "all" ||
      preset.botId !== "all" ||
      preset.dateRange !== "all" ||
      preset.sessionStatus !== "all" ||
      preset.outcome !== "all"
    ) {
      setFiltersExpanded(true);
    }
    inputRef.current?.focus();
  };

  const handleDeleteSavedSearch = (presetId: string) => {
    const next = savedSearches.filter((item) => item.id !== presetId);
    setSavedSearches(next);
    persistSavedSearches(next);
  };

  const handleResetFilters = () => {
    setQuery("");
    setScope("all");
    setIncludeArchived(true);
    setSourceFilter("all");
    setProjectFilter("all");
    setBotFilter("all");
    setDateRange("all");
    setSessionStatusFilter("all");
    setOutcomeFilter("all");
    setActiveIndex(0);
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
      const expectedKey = buildSearchSignature(
        trimmedQuery,
        scope,
        includeArchived,
        effectiveSourceFilter
      );
      if (lastSearchKeyRef.current !== expectedKey || loading) {
        void executeSearch(trimmedQuery, scope, includeArchived, effectiveSourceFilter, 0, false);
        return;
      }
      const picked = results[activeIndex] ?? results[0];
      if (picked) {
        navigateToResult(picked.sessionId, {
          hitKind: picked.hitKind,
          targetSeq: picked.seq,
          messageId: picked.messageId,
          artifactId: picked.artifactId,
          toolCallId: picked.toolCallId,
          ticketId: picked.ticketId,
          botId: picked.botId,
          planId: picked.planId,
          diffId: picked.diffId,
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
    const meta = HIT_KIND_META[sub.hitKind] ?? HIT_KIND_META.user_message;
    const SubIcon = meta.Icon;
    const cleanSubSnippet = stripMarkdownForSnippet(sub.snippet);
    const label =
      sub.hitKind === "artifact" && sub.artifactTitle
        ? sub.artifactTitle
        : sub.hitKind === "plan" && sub.planTitle
          ? sub.planTitle
          : sub.hitKind === "diff" && sub.filePath
            ? sub.filePath
            : sub.hitKind === "task" && sub.decisionSummary
              ? `${meta.label}：${sub.decisionSummary}`
              : sub.hitKind === "tool_output" && sub.toolName
                ? sub.toolName
                : (sub.hitKind === "user_message" || sub.hitKind === "assistant_message") &&
                    cleanSubSnippet
                  ? `${meta.label}：${cleanSubSnippet}`
                  : meta.label;
    return (
      <button
        key={`${item.sessionId}-sub-${idx}`}
        type="button"
        onClick={() =>
          navigateToResult(item.sessionId, {
            hitKind: sub.hitKind,
            targetSeq: sub.seq,
            messageId: sub.messageId,
            artifactId: sub.artifactId,
            toolCallId: sub.toolCallId,
            ticketId: sub.ticketId,
            botId: sub.botId ?? item.botId,
            planId: sub.planId,
            diffId: sub.diffId,
            query: searchedQuery || trimmedQuery
          })
        }
        className="inline-flex max-w-[260px] items-center gap-1 rounded-md px-2 py-0.5 text-[11px] transition hover:bg-hover bg-sidebar border border-subtle text-fg-secondary"
        title={`跳转到 ${meta.label}：${cleanSubSnippet}`}
      >
        <SubIcon className="h-3 w-3 shrink-0 text-accent" />
        <span className="truncate">{label}</span>
      </button>
    );
  };

  return (
    <ModalBackdrop title="搜索对话" onClose={() => setModalOpen("search", false)}>
      <div className="relative mb-2.5 flex items-center gap-1.5">
        <div className="relative min-w-0 flex-1">
          <Search
            className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-fg-muted"
            aria-hidden="true"
          />
          <input
            ref={inputRef}
            data-testid="search-modal-input"
            type="text"
            autoFocus
            aria-label="搜索对话"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={handleInputKeyDown}
            placeholder="搜索"
            className="w-full rounded-xl py-2 pl-9 pr-8 text-xs outline-none bg-composer border border-subtle text-fg"
          />
          {query.length > 0 && (
            <button
              type="button"
              aria-label="清空搜索"
              title="清空搜索"
              onClick={() => {
                setQuery("");
                inputRef.current?.focus();
              }}
              className="absolute right-2 top-1/2 -translate-y-1/2 rounded-md p-1 transition hover:bg-hover text-fg-muted"
            >
              <X className="h-3.5 w-3.5" aria-hidden="true" />
            </button>
          )}
        </div>
        <button
          type="button"
          data-testid="search-filters-toggle-btn"
          aria-expanded={filtersExpanded}
          onClick={() => setFiltersExpanded((v) => !v)}
          className={`inline-flex shrink-0 items-center gap-1 rounded-xl border px-2.5 py-2 text-[11px] font-medium transition ${
            filtersExpanded || activeAdvancedFilterCount > 0
              ? "border-accent bg-accent-soft text-accent"
              : "border-subtle bg-sidebar text-fg-secondary hover:bg-hover hover:text-fg"
          }`}
        >
          <Filter className="h-3.5 w-3.5" aria-hidden="true" />
          <span>筛选{activeAdvancedFilterCount > 0 ? `（${activeAdvancedFilterCount}）` : ""}</span>
        </button>
        {(trimmedQuery || activeAdvancedFilterCount > 0 || scope !== "all") && (
          <button
            type="button"
            data-testid="search-save-preset-btn"
            title="保存当前搜索条件"
            aria-label="保存当前搜索条件"
            onClick={handleSaveCurrentSearch}
            className="inline-flex shrink-0 items-center gap-1 rounded-xl border border-subtle bg-sidebar px-2.5 py-2 text-[11px] font-medium text-fg-secondary transition hover:bg-hover hover:text-fg"
          >
            <Bookmark className="h-3.5 w-3.5" aria-hidden="true" />
            <span>保存</span>
          </button>
        )}
      </div>

      {savedSearches.length > 0 && (
        <div
          data-testid="search-saved-presets"
          className="mb-2.5 flex flex-wrap items-center gap-1.5"
        >
          <span className="text-[10.5px] text-fg-muted">已保存：</span>
          {savedSearches.map((preset) => (
            <span
              key={preset.id}
              data-testid={`saved-search-chip-${preset.id}`}
              className="inline-flex max-w-[200px] items-center gap-1 rounded-full border border-subtle bg-sidebar pl-2 pr-1 py-0.5 text-[11px] text-fg-secondary"
            >
              <button
                type="button"
                onClick={() => handleApplySavedSearch(preset)}
                className="min-w-0 truncate hover:text-fg"
              >
                {preset.label}
              </button>
              <button
                type="button"
                aria-label={`删除已保存搜索 ${preset.label}`}
                onClick={() => handleDeleteSavedSearch(preset.id)}
                className="rounded-full p-0.5 text-fg-muted hover:bg-hover hover:text-fg"
              >
                <X className="h-2.5 w-2.5" aria-hidden="true" />
              </button>
            </span>
          ))}
        </div>
      )}

      {filtersExpanded && (
        <div
          data-testid="search-advanced-filters"
          className="mb-2.5 grid grid-cols-2 gap-1.5 rounded-xl border border-subtle bg-sidebar p-2.5 text-[11px] sm:grid-cols-3"
        >
          <select
            aria-label="按项目筛选"
            data-testid="search-filter-project"
            value={projectFilter}
            onChange={(e) => setProjectFilter(e.target.value)}
            className="rounded-lg border border-subtle bg-elevated px-2 py-1 text-[11px] text-fg outline-none"
          >
            <option value="all">全部项目</option>
            {projects.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>

          <select
            aria-label="按 Bot 筛选"
            data-testid="search-filter-bot"
            value={botFilter}
            onChange={(e) => setBotFilter(e.target.value)}
            className="rounded-lg border border-subtle bg-elevated px-2 py-1 text-[11px] text-fg outline-none"
          >
            <option value="all">全部 Bot</option>
            {bots.map((b) => (
              <option key={b.id} value={b.id}>
                {b.name}
              </option>
            ))}
          </select>

          <select
            aria-label="按日期筛选"
            data-testid="search-filter-date"
            value={dateRange}
            onChange={(e) => setDateRange(e.target.value as SessionSearchDateRange)}
            className="rounded-lg border border-subtle bg-elevated px-2 py-1 text-[11px] text-fg outline-none"
          >
            {SEARCH_DATE_OPTIONS.map((opt) => (
              <option key={opt.id} value={opt.id}>
                {opt.label}
              </option>
            ))}
          </select>

          <select
            aria-label="按状态筛选"
            data-testid="search-filter-status"
            value={sessionStatusFilter}
            onChange={(e) => setSessionStatusFilter(e.target.value as "all" | SessionStatus)}
            className="rounded-lg border border-subtle bg-elevated px-2 py-1 text-[11px] text-fg outline-none"
          >
            {SEARCH_STATUS_OPTIONS.map((opt) => (
              <option key={opt.id} value={opt.id}>
                {opt.label}
              </option>
            ))}
          </select>

          <select
            aria-label="按结果筛选"
            data-testid="search-filter-outcome"
            value={outcomeFilter}
            onChange={(e) => setOutcomeFilter(e.target.value as SessionSearchOutcome)}
            className="rounded-lg border border-subtle bg-elevated px-2 py-1 text-[11px] text-fg outline-none"
          >
            {SEARCH_OUTCOME_OPTIONS.map((opt) => (
              <option key={opt.id} value={opt.id}>
                {opt.label}
              </option>
            ))}
          </select>

          {activeAdvancedFilterCount > 0 && (
            <button
              type="button"
              data-testid="search-clear-advanced-filters-btn"
              onClick={() => {
                setProjectFilter("all");
                setBotFilter("all");
                setDateRange("all");
                setSessionStatusFilter("all");
                setOutcomeFilter("all");
              }}
              className="rounded-lg border border-subtle bg-elevated px-2 py-1 text-[11px] text-fg-secondary transition hover:bg-hover hover:text-fg"
            >
              清空筛选
            </button>
          )}
        </div>
      )}

      {isUnifiedDesktop && (
        <div
          role="group"
          aria-label="来源筛选"
          data-testid="search-source-filter"
          className="mb-2 flex flex-wrap items-center gap-1"
        >
          {SEARCH_SOURCE_OPTIONS.map((opt) => {
            const active = sourceFilter === opt.id;
            return (
              <button
                key={opt.id}
                type="button"
                aria-pressed={active}
                data-testid={`search-source-${opt.id}-btn`}
                onClick={() => setSourceFilter(opt.id)}
                className={`rounded-full px-2.5 py-0.5 text-[11px] font-medium transition border ${active ? "bg-accent-soft text-accent border-accent" : "bg-sidebar text-fg-secondary border-subtle hover:text-fg"}`}
              >
                {opt.label}
              </button>
            );
          })}
        </div>
      )}

      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        {trimmedQuery ? (
          <div role="group" aria-label="搜索范围" className="flex flex-wrap items-center gap-1">
            {SEARCH_SCOPE_OPTIONS.map((opt) => {
              const active = scope === opt.id;
              return (
                <button
                  key={opt.id}
                  type="button"
                  aria-pressed={active}
                  data-search-scope={opt.id}
                  onClick={() => setScope(opt.id)}
                  className={`rounded-full px-2.5 py-1 text-[11px] font-medium transition border ${active ? "bg-accent-soft" : "bg-sidebar"} ${active ? "text-accent" : "text-fg-secondary"} ${active ? "border-accent" : "border-subtle"}`}
                >
                  {opt.label}
                </button>
              );
            })}
          </div>
        ) : (
          <span className="text-[11px] text-fg-muted">最近对话</span>
        )}

        <button
          type="button"
          aria-pressed={includeArchived}
          title="搜索时包含已归档对话"
          onClick={() => setIncludeArchived((v) => !v)}
          className={`inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-[11px] font-medium transition border ${
            includeArchived
              ? "border-accent bg-accent-soft text-accent"
              : "border-subtle bg-transparent text-fg-muted"
          }`}
        >
          <Archive className="h-3 w-3" aria-hidden="true" />
          <span>含已归档</span>
        </button>
      </div>

      {trimmedQuery && (loading || error || total > 0) && (
        <div className="mb-2 flex items-center justify-between text-[11px] text-fg-muted">
          <span role="status" aria-live="polite">
            {loading
              ? "正在搜索对话..."
              : error
                ? "搜索暂不可用"
                : `找到 ${total} 条匹配对话`}
          </span>
          {loading && <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />}
        </div>
      )}

      {error && (
        <div
          role="alert"
          className="mb-3 flex items-center justify-between gap-2 rounded-xl px-3 py-2 text-xs bg-diff-del-bg border border-diff-del-fg text-diff-del-fg"
        >
          <span className="min-w-0 break-words">{error}</span>
          <button
            type="button"
            onClick={() =>
              void executeSearch(trimmedQuery, scope, includeArchived, effectiveSourceFilter, 0, false)
            }
            className="shrink-0 rounded-lg px-2 py-1 text-[11px] font-medium hover:opacity-85 bg-elevated text-fg"
          >
            重试
          </button>
        </div>
      )}

      {!trimmedQuery ? (
        recentSessions.length > 0 && (
          <div className="space-y-1">
            <div className="mb-1.5 px-1 text-[11px] text-fg-muted">最近对话</div>
            {recentSessions.map((s, idx) => (
              <button
                key={s.id}
                type="button"
                onClick={() => navigateToResult(s.id)}
                className={`flex w-full items-center justify-between gap-2 rounded-xl px-3 py-2 text-left transition hover:bg-hover ${idx === activeIndex ? "bg-hover" : "bg-transparent"}`}
              >
                <div className="flex min-w-0 items-center gap-2">
                  {isCloudSessionId(s.id) ? (
                    <Cloud
                      className="h-3.5 w-3.5 shrink-0 text-fg-muted"
                      aria-label="云端会话"
                    />
                  ) : (
                    <MessageSquare
                      className="h-3.5 w-3.5 shrink-0 text-fg-muted"
                      aria-hidden="true"
                    />
                  )}
                  <span className="truncate font-medium text-fg">
                    {s.title}
                  </span>
                  {s.projectId && projectNameById.get(s.projectId) && (
                    <span className="shrink-0 rounded px-1.5 py-0.5 text-[10px] bg-sidebar text-fg-muted">
                      {projectNameById.get(s.projectId)}
                    </span>
                  )}
                  {s.isArchived && (
                    <span
                      className="shrink-0 rounded-full px-1.5 py-0.5 text-[10px] bg-sidebar text-fg-muted"
                    >
                      已归档
                    </span>
                  )}
                </div>
              </button>
            ))}
          </div>
        )
      ) : (
        <div ref={resultsContainerRef} className="space-y-2" data-testid="search-results-list">
          {!loading && !error && searchedQuery === trimmedQuery && results.length === 0 && (
            <div
              data-testid="search-empty-state"
              role="status"
              className="flex flex-col items-center gap-2 rounded-xl px-3 py-6 text-center text-xs bg-sidebar border border-subtle text-fg-muted"
            >
              <span>未找到</span>
              {(scope !== "all" ||
                !includeArchived ||
                sourceFilter !== "all" ||
                activeAdvancedFilterCount > 0 ||
                trimmedQuery) && (
                <button
                  type="button"
                  onClick={handleResetFilters}
                  className="rounded-lg border border-subtle bg-elevated px-2.5 py-1 text-[11px] font-medium text-fg hover:bg-hover"
                >
                  重置筛选
                </button>
              )}
            </div>
          )}

          {results.map((item, idx) => {
            const meta = HIT_KIND_META[item.hitKind] ?? HIT_KIND_META.user_message;
            const HitIcon = meta.Icon;
            const titleRanges = findHighlightRanges(
              item.sessionTitle,
              searchedQuery || trimmedQuery
            );
            const extraHits = (item.hits ?? []).slice(1);
            const isSelected = idx === activeIndex;
            const outcomeBadge = formatSearchOutcomeLabel(item.taskOutcome);
            const matchedProjectName = item.projectId
              ? projectNameById.get(item.projectId)
              : undefined;
            const matchedBotName =
              item.botName || (item.botId ? botNameById.get(item.botId) : undefined);

            return (
              <div
                key={item.sessionId}
                data-search-index={idx}
                data-testid={`search-result-${item.sessionId}`}
                className={`rounded-xl transition border ${isSelected ? "bg-hover" : "bg-composer"} ${isSelected ? "border-accent" : "border-subtle"}`}
              >
                <button
                  type="button"
                  onClick={() =>
                    navigateToResult(item.sessionId, {
                      hitKind: item.hitKind,
                      targetSeq: item.seq,
                      messageId: item.messageId,
                      artifactId: item.artifactId,
                      toolCallId: item.toolCallId,
                      ticketId: item.ticketId,
                      botId: item.botId,
                      planId: item.planId,
                      diffId: item.diffId,
                      query: searchedQuery || trimmedQuery
                    })
                  }
                  className="flex w-full flex-col gap-1.5 rounded-xl px-3 py-2.5 text-left"
                >
                  <div className="flex w-full items-center justify-between gap-2">
                    <div className="flex min-w-0 items-center gap-2">
                      <HitIcon
                        className="h-3.5 w-3.5 shrink-0 text-accent"
                        aria-hidden="true"
                      />
                      {isCloudSessionId(item.sessionId) && (
                        <Cloud
                          data-testid={`search-result-cloud-icon-${item.sessionId}`}
                          className="h-3 w-3 shrink-0 text-fg-muted"
                          aria-label="云端会话"
                        />
                      )}
                      <span className="truncate text-xs font-semibold text-fg">
                        {renderHighlightedSegments(item.sessionTitle, titleRanges)}
                      </span>
                      {matchedProjectName && (
                        <span className="shrink-0 rounded px-1.5 py-0.5 text-[10px] bg-sidebar text-fg-muted border border-subtle">
                          {matchedProjectName}
                        </span>
                      )}
                      {matchedBotName && (
                        <span className="shrink-0 rounded px-1.5 py-0.5 text-[10px] bg-sidebar text-fg-secondary border border-subtle">
                          {matchedBotName}
                        </span>
                      )}
                    </div>

                    <div className="flex shrink-0 items-center gap-1.5">
                      <span
                        className="rounded-full px-1.5 py-0.5 text-[10px] font-medium bg-accent-soft text-accent"
                      >
                        {meta.label}
                      </span>
                      {outcomeBadge && (item.hitKind === "task" || item.hitKind === "plan") && (
                        <span
                          className={`rounded-full px-1.5 py-0.5 text-[10px] font-medium ${outcomeBadge.badgeClass}`}
                        >
                          {outcomeBadge.label}
                        </span>
                      )}
                      {item.matchCount > 1 && (
                        <span
                          className="rounded-full px-1.5 py-0.5 text-[10px] bg-sidebar text-fg-secondary"
                        >
                          {item.matchCount} 处命中
                        </span>
                      )}
                      {item.isArchived && (
                        <span
                          className="rounded-full px-1.5 py-0.5 text-[10px] bg-sidebar text-fg-muted"
                        >
                          已归档
                        </span>
                      )}
                      <span className="text-[10px] text-fg-muted">
                        {formatSearchTimestamp(item.matchedAt || item.updatedAt)}
                      </span>
                    </div>
                  </div>

                  {item.decisionSummary && (
                    <div
                      data-testid={`search-result-decision-${item.sessionId}`}
                      className="ml-5 rounded-lg border border-subtle bg-sidebar px-2 py-1 text-[11px] text-fg-secondary"
                    >
                      <span className="font-medium text-fg">结论：</span>
                      {item.decisionSummary}
                    </div>
                  )}

                  {item.snippet && (() => {
                    const cleanSnippet = stripMarkdownForSnippet(item.snippet);
                    const activeQuery = searchedQuery || trimmedQuery;
                    const snippetRanges = activeQuery
                      ? findHighlightRanges(cleanSnippet, activeQuery)
                      : item.matchRanges;
                    return (
                      <div
                        className="pl-5 text-[11.5px] leading-relaxed text-fg-secondary"
                      >
                        {item.hitKind === "artifact" && item.artifactTitle && (
                          <span
                            className="mr-1.5 inline-block rounded px-1.5 py-0.5 text-[10px] font-medium bg-sidebar border border-subtle text-fg"
                          >
                            {item.artifactTitle}
                          </span>
                        )}
                        {item.hitKind === "plan" && item.planTitle && (
                          <span
                            className="mr-1.5 inline-block rounded px-1.5 py-0.5 text-[10px] font-medium bg-sidebar border border-subtle text-fg"
                          >
                            {item.planTitle}
                          </span>
                        )}
                        {item.hitKind === "diff" && item.filePath && (
                          <span
                            className="font-code mr-1.5 inline-block rounded px-1.5 py-0.5 text-[10px] bg-sidebar border border-subtle text-fg"
                          >
                            {item.filePath}
                          </span>
                        )}
                        {item.hitKind === "tool_output" && item.toolName && (
                          <span
                            className="font-code mr-1.5 inline-block rounded px-1.5 py-0.5 text-[10px] bg-sidebar border border-subtle text-fg"
                          >
                            {item.toolName}
                          </span>
                        )}
                        <span data-testid={`search-result-snippet-${item.sessionId}`} className="break-words">
                          {renderHighlightedSegments(cleanSnippet, snippetRanges)}
                        </span>
                      </div>
                    );
                  })()}
                </button>

                {extraHits.length > 0 && (
                  <div
                    className="flex flex-wrap items-center gap-1.5 px-3 pb-2 pl-8"
                    aria-label="该对话中的其他命中结果"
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
                    effectiveSourceFilter,
                    results.length,
                    true
                  )
                }
                className="rounded-xl px-3 py-1.5 text-xs font-medium transition hover:bg-hover disabled:opacity-60 bg-sidebar border border-subtle text-fg"
              >
                {loadingMore ? "加载中..." : `加载更多（剩余 ${total - results.length} 条）`}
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
    updateSettings,
    refreshCustomizeAssets,
    showToast
  } = useHarnessStore();
  const { settings, effectiveMode } = useScopedConfigData();
  const savedInstructions = settings?.systemInstructions ?? "";
  const [instructions, setInstructions] = useState(savedInstructions);
  const [saving, setSaving] = useState(false);
  const [saveFeedback, setSaveFeedback] = useState<{ ok: boolean; text: string } | null>(null);
  const [skillsDirty, setSkillsDirty] = useState(false);
  const [memoryDirty, setMemoryDirty] = useState(false);
  const [confirmDiscardOpen, setConfirmDiscardOpen] = useState(false);

  const isInstructionsDirty = instructions !== savedInstructions;
  const hasUnsavedChanges = isInstructionsDirty || skillsDirty || memoryDirty;

  // 组件常驻挂载，需在打开弹窗、切换配置环境或服务端指令变化时回显最新已保存内容并刷新技能与记忆列表
  useEffect(() => {
    setInstructions(savedInstructions);
    setConfirmDiscardOpen(false);
    if (customizeModalOpen) {
      void refreshCustomizeAssets();
    }
  }, [customizeModalOpen, effectiveMode, savedInstructions, refreshCustomizeAssets]);

  if (!customizeModalOpen) return null;

  const requestClose = () => {
    if (hasUnsavedChanges) {
      setConfirmDiscardOpen(true);
      return;
    }
    setModalOpen("customize", false);
  };

  const handleSave = async () => {
    setSaving(true);
    setSaveFeedback(null);
    try {
      await updateSettings({ systemInstructions: instructions });
      setSaveFeedback(null);
      showToast("已保存自定义系统指令");
    } catch (err) {
      setSaveFeedback({ ok: false, text: `保存失败：${err instanceof Error ? err.message : String(err)}` });
    } finally {
      setSaving(false);
    }
  };

  return (
    <ModalBackdrop
      title="自定义指令、Skills 与记忆"
      headerActions={<ConfigScopeSwitch />}
      onClose={requestClose}
    >
      <div className="space-y-4">
        {confirmDiscardOpen && (
          <div
            role="alert"
            data-testid="customize-discard-confirm"
            className="flex items-center justify-between gap-2 rounded-xl border border-strong bg-status-warn-bg px-3 py-2 text-xs text-status-warn-fg"
          >
            <span>有未保存的更改，确定放弃并关闭吗？</span>
            <div className="flex shrink-0 items-center gap-1.5">
              <button
                type="button"
                onClick={() => setConfirmDiscardOpen(false)}
                className="rounded-lg border border-subtle bg-elevated px-2.5 py-1 text-[11px] text-fg"
              >
                继续编辑
              </button>
              <button
                type="button"
                onClick={() => {
                  setConfirmDiscardOpen(false);
                  setModalOpen("customize", false);
                }}
                className="rounded-lg bg-danger px-2.5 py-1 text-[11px] font-medium text-on-solid"
              >
                放弃更改
              </button>
            </div>
          </div>
        )}
        <div>
          <label className="mb-1.5 block font-semibold">自定义系统指令</label>
          <textarea
            rows={4}
            value={instructions}
            onChange={(e) => {
              setInstructions(e.target.value);
              setSaveFeedback(null);
            }}
            placeholder="定义编码规范、回复风格或领域约束..."
            className="w-full rounded-xl p-3 outline-none bg-composer border border-subtle"
          />
          <div className="mt-2 flex items-center justify-end gap-2">
            {saveFeedback && (
              <span
                role="status"
                className={`text-[12px] ${saveFeedback.ok ? "text-fg-secondary" : "text-danger"}`}
              >
                {saveFeedback.text}
              </span>
            )}
            <button
              type="button"
              disabled={saving || !isInstructionsDirty}
              onClick={() => void handleSave()}
              className="rounded-xl px-3 py-1.5 font-medium text-on-solid disabled:opacity-60 bg-accent"
            >
              {saving ? "正在保存..." : "保存指令"}
            </button>
          </div>
        </div>

        <CustomizeSkillsSection modalOpen={customizeModalOpen} onDirtyChange={setSkillsDirty} />

        <CustomizeMemorySection modalOpen={customizeModalOpen} onDirtyChange={setMemoryDirty} />

        <CustomizeBotsSection modalOpen={customizeModalOpen} />
      </div>
    </ModalBackdrop>
  );
};

const ROUTINE_CRON_ERROR_MESSAGE =
  "Cron 表达式格式无效，请填写 5 段表达式（例如 0 9 * * *），或留空仅支持手动/Webhook 触发。";

function validateRoutineCronField(rawCron: string): string | null {
  const trimmed = rawCron.trim();
  if (!trimmed) return null;
  const result = validateCronExpression(trimmed);
  return result.valid ? null : ROUTINE_CRON_ERROR_MESSAGE;
}

export const RoutinesModal: React.FC = () => {
  const {
    routinesModalOpen,
    setModalOpen,
    activeWorkspaceId,
    client,
    localClient,
    cloudClient,
    upsertRoutine,
    deleteRoutine,
    triggerRoutine,
    showToast
  } = useHarnessStore();
  const { isUnifiedDesktop, effectiveMode, routines } = useScopedConfigData();
  const activeRoutineClient = isUnifiedDesktop
    ? effectiveMode === "cloud"
      ? (cloudClient ?? client)
      : (localClient ?? client)
    : client;
  const [editingRoutine, setEditingRoutine] = useState<RoutineDefinition | null>(null);
  const [userFormOpen, setUserFormOpen] = useState<boolean | null>(null);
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
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [issuedSecret, setIssuedSecret] = useState<{
    routineId: string;
    routineName: string;
    secret: string;
  } | null>(null);
  const [copiedSecret, setCopiedSecret] = useState(false);
  const [feedback, setFeedback] = useState<{ ok: boolean; text: string } | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const nameInputRef = useRef<HTMLInputElement>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const secretCopyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const formOpen = Boolean(editingRoutine) || (userFormOpen ?? routines.length === 0);

  const resetFormState = () => {
    setEditingRoutine(null);
    setName("");
    setPrompt("");
    setCron("0 9 * * *");
    setWebhookEnabled(false);
    setCronError(null);
  };

  // 组件常驻挂载，弹窗关闭后重置 Webhook 开关、编辑状态、一次性密钥、表单展开覆盖态与提示信息，避免再次打开时串态 (#555)
  useEffect(() => {
    if (!routinesModalOpen) {
      resetFormState();
      setUserFormOpen(null);
      setFeedback(null);
      setActionError(null);
      setCopiedId(null);
      setIssuedSecret(null);
      setCopiedSecret(false);
      setBusyAction(null);
    }
  }, [routinesModalOpen]);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
      if (secretCopyTimerRef.current) clearTimeout(secretCopyTimerRef.current);
    };
  }, []);

  if (!routinesModalOpen) return null;

  const handleClose = () => {
    resetFormState();
    setFeedback(null);
    setActionError(null);
    setCopiedId(null);
    setIssuedSecret(null);
    setCopiedSecret(false);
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
    setUserFormOpen(true);
    queueMicrotask(() => nameInputRef.current?.focus());
  };

  const handleToggleCreateForm = () => {
    if (formOpen) {
      resetFormState();
      setUserFormOpen(false);
      setFeedback(null);
    } else {
      resetFormState();
      setUserFormOpen(true);
      setFeedback(null);
      queueMicrotask(() => nameInputRef.current?.focus());
    }
  };

  const handleSubmit = async () => {
    if (savingForm) return;
    const nextCronError = validateRoutineCronField(cron);
    setCronError(nextCronError);

    if (!name.trim() || !prompt.trim()) {
      setFeedback({ ok: false, text: "例行任务名称与提示词不能为空。" });
      return;
    }
    if (nextCronError) {
      setFeedback(null);
      return;
    }

    setSavingForm(true);
    setActionError(null);
    const isEditing = Boolean(editingRoutine);
    const trimmedCron = cron.trim() || undefined;
    const scheduleTimezone = trimmedCron ? activeScheduleTimezone : undefined;
    try {
      const targetRoutine: RoutineDefinition = editingRoutine
        ? {
            ...editingRoutine,
            name: name.trim(),
            prompt: prompt.trim(),
            scheduleCron: trimmedCron,
            scheduleTimezone,
            webhookEnabled
          }
        : {
            id: `rtn_${Date.now()}`,
            name: name.trim(),
            prompt: prompt.trim(),
            scheduleCron: trimmedCron,
            scheduleTimezone,
            webhookEnabled,
            enabled: true,
            workspaceId: activeWorkspaceId || "default",
            lastStatus: "idle"
          };
      const saved = await upsertRoutine(targetRoutine);
      if (saved?.webhookSecret) {
        setIssuedSecret({
          routineId: saved.id,
          routineName: saved.name,
          secret: saved.webhookSecret
        });
        setCopiedSecret(false);
      } else if (
        editingRoutine &&
        !webhookEnabled &&
        issuedSecret?.routineId === editingRoutine.id
      ) {
        setIssuedSecret(null);
        setCopiedSecret(false);
      }
      resetFormState();
      setUserFormOpen(false);
      setFeedback(null);
      showToast(isEditing ? "例行任务已更新。" : "例行任务已添加。");
    } catch (err) {
      setFeedback({
        ok: false,
        text: `${isEditing ? "更新" : "添加"}例行任务失败：${err instanceof Error ? err.message : String(err)}`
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
        `${routine.enabled ? "暂停" : "启用"}「${routine.name}」失败：${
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
        `运行「${routine.name}」失败：${err instanceof Error ? err.message : String(err)}`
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
      setConfirmDeleteId(null);
      if (editingRoutine?.id === routine.id) {
        resetFormState();
      }
      if (issuedSecret?.routineId === routine.id) {
        setIssuedSecret(null);
        setCopiedSecret(false);
      }
      showToast(`已删除例行任务「${routine.name}」。`);
    } catch (err) {
      setActionError(
        `删除「${routine.name}」失败：${err instanceof Error ? err.message : String(err)}`
      );
    } finally {
      setBusyAction(null);
    }
  };

  const handleCopyWebhookUrl = async (routine: RoutineDefinition, url: string) => {
    setActionError(null);
    try {
      if (!navigator.clipboard?.writeText) {
        throw new Error("剪贴板 API 不可用。");
      }
      await navigator.clipboard.writeText(url);
      setCopiedId(routine.id);
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => {
        setCopiedId((cur) => (cur === routine.id ? null : cur));
      }, 1800);
    } catch (err) {
      setActionError(
        `复制「${routine.name}」的 Webhook URL 失败：${
          err instanceof Error ? err.message : String(err)
        }`
      );
    }
  };

  const handleCopyIssuedSecret = async (secret: string) => {
    setActionError(null);
    try {
      if (!navigator.clipboard?.writeText) {
        throw new Error("剪贴板 API 不可用。");
      }
      await navigator.clipboard.writeText(secret);
      setCopiedSecret(true);
      if (secretCopyTimerRef.current) clearTimeout(secretCopyTimerRef.current);
      secretCopyTimerRef.current = setTimeout(() => {
        setCopiedSecret(false);
      }, 1800);
    } catch (err) {
      setActionError(
        `复制 Webhook 密钥失败：${err instanceof Error ? err.message : String(err)}`
      );
    }
  };

  const baseUrl =
    typeof activeRoutineClient?.getBaseUrl === "function"
      ? activeRoutineClient.getBaseUrl().trim().replace(/\/+$/, "")
      : "";
  const activeScheduleTimezone = resolveRoutineTimezone(editingRoutine?.scheduleTimezone);
  const activeTimezoneLabel = formatRoutineTimezoneLabel(activeScheduleTimezone);

  return (
    <ModalBackdrop
      title="后台例行任务与自动化"
      onClose={handleClose}
      headerActions={
        <div className="flex items-center gap-2">
          <ConfigScopeSwitch
            onChange={() => {
              resetFormState();
              setUserFormOpen(null);
              setFeedback(null);
              setActionError(null);
              setIssuedSecret(null);
              setCopiedSecret(false);
              setCopiedId(null);
              setConfirmDeleteId(null);
            }}
          />
          {!formOpen && (
            <button
              type="button"
              data-testid="routine-toggle-form-btn"
              aria-expanded={false}
              aria-controls="routine-editor-form"
              disabled={savingForm}
              onClick={handleToggleCreateForm}
              className="inline-flex items-center gap-1 rounded-lg bg-accent px-2.5 py-1 text-xs font-medium text-on-solid transition hover:opacity-90 disabled:opacity-50"
            >
              <Plus className="h-3.5 w-3.5" />
              <span>新建例行任务</span>
            </button>
          )}
        </div>
      }
    >
      <div className="space-y-4">
        {formOpen && (
        <div
          id="routine-editor-form"
          data-testid="routine-editor-form"
          className="space-y-2 rounded-xl border border-subtle bg-sidebar p-3"
        >
          <div className="flex items-center justify-between gap-2">
            <div className="font-semibold">{editingRoutine ? "编辑例行任务" : "创建例行任务"}</div>
          </div>
          <div className="space-y-1.5">
            <div className="grid grid-cols-2 items-start gap-2">
              <div className="min-w-0 space-y-1">
                <label
                  htmlFor="routine-name-input"
                  className="block text-[11px] font-medium text-fg-secondary"
                >
                  任务名称
                </label>
                <input
                  id="routine-name-input"
                  ref={nameInputRef}
                  type="text"
                  aria-label="例行任务名称"
                  placeholder="任务名称（例如：每日总结）"
                  value={name}
                  disabled={savingForm}
                  onChange={(e) => {
                    setName(e.target.value);
                    if (feedback) setFeedback(null);
                  }}
                  className="w-full rounded-lg px-2.5 py-1.5 outline-none disabled:opacity-60 bg-elevated border border-subtle"
                />
              </div>
              <div className="min-w-0 space-y-1">
                <div className="flex items-center justify-between gap-2">
                  <label
                    htmlFor="routine-cron-input"
                    className="block text-[11px] font-medium text-fg-secondary"
                  >
                    定时 Cron（可选）
                  </label>
                  <span
                    data-testid="routine-cron-timezone"
                    className="shrink-0 text-[11px] text-fg-muted"
                  >
                    {activeTimezoneLabel}
                  </span>
                </div>
                <input
                  id="routine-cron-input"
                  type="text"
                  aria-label="Cron 表达式"
                  aria-invalid={Boolean(cronError)}
                  aria-describedby={cronError ? "routine-cron-error" : undefined}
                  placeholder="Cron 表达式（例如 0 9 * * *）"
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
                  className={`font-code w-full rounded-lg px-2.5 py-1.5 outline-none disabled:opacity-60 bg-elevated border ${cronError ? "border-diff-del-fg" : "border-subtle"}`}
                />
                {cronError && (
                  <p
                    id="routine-cron-error"
                    role="alert"
                    data-testid="routine-cron-error"
                    className="w-full break-words text-[11px] leading-snug text-diff-del-fg"
                  >
                    {cronError}
                  </p>
                )}
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
              {[
                { label: "每天 09:00", value: "0 9 * * *" },
                { label: "工作日 09:00", value: "0 9 * * 1-5" },
                { label: "每小时", value: "0 * * * *" },
                { label: "仅手动", value: "" }
              ].map((preset) => (
                <button
                  key={preset.label}
                  type="button"
                  disabled={savingForm}
                  onClick={() => {
                    setCron(preset.value);
                    setCronError(validateRoutineCronField(preset.value));
                  }}
                  className={`rounded-full border px-2 py-0.5 transition ${
                    cron.trim() === preset.value
                      ? "border-accent bg-accent-soft text-accent"
                      : "border-subtle bg-elevated text-fg-secondary hover:bg-hover"
                  }`}
                >
                  {preset.label}
                </button>
              ))}
              {!cronError && cron.trim() && (
                <span className="text-fg-muted">
                  {cron.trim() === "0 9 * * *"
                    ? "每天 09:00 执行"
                    : cron.trim() === "0 9 * * 1-5"
                      ? "周一至周五 09:00 执行"
                      : cron.trim() === "0 * * * *"
                        ? "每小时整点执行"
                        : `按 Cron「${cron.trim()}」调度`}
                </span>
              )}
            </div>
          </div>
          <div className="space-y-1">
            <label
              htmlFor="routine-prompt-input"
              className="block text-[11px] font-medium text-fg-secondary"
            >
              任务提示词
            </label>
            <textarea
              id="routine-prompt-input"
              rows={2}
              aria-label="例行任务提示词"
              placeholder="由后台助手自动执行的任务提示词..."
              value={prompt}
              disabled={savingForm}
              onChange={(e) => {
                setPrompt(e.target.value);
                if (feedback) setFeedback(null);
              }}
              className="w-full rounded-lg px-2.5 py-1.5 outline-none disabled:opacity-60 bg-elevated border border-subtle"
            />
          </div>
          <div className="flex items-center justify-between gap-2">
            <label
              htmlFor="routine-webhook-enabled"
              className="flex cursor-pointer items-center gap-2"
            >
              <Switch
                id="routine-webhook-enabled"
                aria-label="启用 Webhook 触发"
                checked={webhookEnabled}
                disabled={savingForm}
                onCheckedChange={setWebhookEnabled}
              />
              <span>启用 Webhook 触发</span>
            </label>
            <div className="flex items-center gap-2">
              {feedback && (
                <span
                  role={feedback.ok ? "status" : "alert"}
                  className={`text-[12px] ${feedback.ok ? "text-fg-secondary" : "text-diff-del-fg"}`}
                >
                  {feedback.text}
                </span>
              )}
              <button
                type="button"
                aria-label={editingRoutine ? "取消编辑例行任务" : "取消新建例行任务"}
                disabled={savingForm}
                onClick={() => {
                  resetFormState();
                  setUserFormOpen(false);
                  setFeedback(null);
                }}
                className="rounded-lg px-2.5 py-1.5 text-xs text-fg-secondary transition hover:bg-hover disabled:opacity-50"
              >
                取消
              </button>
              <button
                type="button"
                disabled={savingForm || Boolean(cronError) || !name.trim() || !prompt.trim()}
                aria-busy={savingForm || undefined}
                onClick={() => void handleSubmit()}
                className="flex items-center gap-1 rounded-lg px-3 py-1.5 font-medium text-on-solid disabled:cursor-not-allowed disabled:opacity-50 bg-accent"
              >
                {savingForm ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : editingRoutine ? (
                  <Check className="h-3.5 w-3.5" />
                ) : (
                  <Plus className="h-3.5 w-3.5" />
                )}
                <span>{savingForm ? "正在保存..." : editingRoutine ? "保存修改" : "添加例行任务"}</span>
              </button>
            </div>
          </div>
        </div>
        )}

        {!formOpen && feedback && (
          <div
            role={feedback.ok ? "status" : "alert"}
            data-testid="routine-feedback-banner"
            className={`flex items-center justify-between gap-2 rounded-xl border px-3 py-2 text-xs ${
              feedback.ok
                ? "border-subtle bg-sidebar text-fg-secondary"
                : "border-diff-del-fg bg-diff-del-bg text-diff-del-fg"
            }`}
          >
            <span>{feedback.text}</span>
            <button
              type="button"
              aria-label="关闭例行任务提示"
              onClick={() => setFeedback(null)}
              className="shrink-0 rounded p-0.5 hover:bg-hover"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        )}

        {issuedSecret && (
          <div
            role="status"
            data-testid="routine-webhook-secret-banner"
            className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-subtle bg-elevated px-3 py-2 text-xs text-fg"
          >
            <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
              <span className="font-medium text-accent">
                「{issuedSecret.routineName}」Webhook 密钥（仅展示一次，请妥善保存）：
              </span>
              <code
                data-testid="routine-webhook-secret-value"
                className="font-code min-w-0 break-all rounded-lg bg-sidebar px-2 py-0.5 text-[11px] text-fg"
              >
                {issuedSecret.secret}
              </code>
            </div>
            <div className="flex shrink-0 items-center gap-1.5">
              <button
                type="button"
                data-testid="routine-copy-webhook-secret-btn"
                aria-label="复制 Webhook 密钥"
                onClick={() => void handleCopyIssuedSecret(issuedSecret.secret)}
                className="inline-flex items-center gap-1 rounded-lg border border-subtle bg-sidebar px-2 py-1 text-[11px] text-fg-secondary transition hover:bg-hover"
              >
                {copiedSecret ? <Check className="h-3 w-3 text-accent" /> : <Copy className="h-3 w-3" />}
                <span>{copiedSecret ? "已复制" : "复制密钥"}</span>
              </button>
              <button
                type="button"
                data-testid="routine-dismiss-webhook-secret-btn"
                aria-label="隐藏 Webhook 密钥"
                onClick={() => {
                  setIssuedSecret(null);
                  setCopiedSecret(false);
                }}
                className="inline-flex items-center gap-1 rounded-lg border border-subtle bg-sidebar px-2 py-1 text-[11px] text-fg-secondary transition hover:bg-hover"
              >
                <X className="h-3 w-3" />
                <span>隐藏</span>
              </button>
            </div>
          </div>
        )}

        {actionError && (
          <div
            role="alert"
            data-testid="routine-action-error"
            className="flex items-center justify-between gap-2 rounded-xl px-3 py-2 text-xs bg-diff-del-bg border border-diff-del-fg text-diff-del-fg"
          >
            <span className="min-w-0 break-words">{actionError}</span>
            <button
              type="button"
              aria-label="关闭例行任务错误提示"
              onClick={() => setActionError(null)}
              className="shrink-0 rounded p-0.5 hover:bg-hover"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        )}

        <div className="space-y-2">
          {routines.length === 0 && !formOpen && (
            <div
              data-testid="routines-empty-state"
              className="flex flex-col items-center justify-center gap-2 rounded-xl border border-dashed border-subtle px-4 py-6 text-center text-xs text-fg-muted"
            >
              <span>暂无例行任务</span>
              <button
                type="button"
                onClick={handleToggleCreateForm}
                className="inline-flex items-center gap-1 rounded-lg bg-accent px-3 py-1.5 text-xs font-medium text-on-solid hover:opacity-90"
              >
                <Plus className="h-3.5 w-3.5" />
                <span>新建例行任务</span>
              </button>
            </div>
          )}
          {routines.map((r) => {
            const promptSummary = r.prompt.replace(/\s+/g, " ").trim();
            const isRowBusy = busyAction?.id === r.id;
            const isRunning = isRowBusy && busyAction?.kind === "run";
            const isToggling = isRowBusy && busyAction?.kind === "toggle";
            const isDeleting = isRowBusy && busyAction?.kind === "delete";
            const isPaused = !r.enabled;
            const isCopied = copiedId === r.id;
            const authSnapshot = useHarnessStore.getState();
            const isCloud =
              effectiveMode === "cloud" &&
              (authSnapshot.authStatus === "authenticated" || Boolean(authSnapshot.currentUser));
            const wsId = r.workspaceId || activeWorkspaceId || "default";
            const webhookUrl = isCloud
              ? `${baseUrl}/webhooks/${encodeURIComponent(r.id)}`
              : `${baseUrl}/webhooks/${encodeURIComponent(r.id)}?workspaceId=${encodeURIComponent(wsId)}`;

            return (
              <div
                key={r.id}
                data-testid={`routine-item-${r.id}`}
                data-enabled={r.enabled ? "true" : "false"}
                className={`space-y-2 rounded-xl px-3 py-2.5 transition bg-sidebar border ${editingRoutine?.id === r.id ? "border-accent" : "border-subtle"}`}
                style={{ opacity: isPaused ? 0.72 : 1 }}
              >
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0 flex-1">
                    <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                      <span className="truncate font-medium">{r.name}</span>
                      {isPaused && (
                        <span
                          data-testid="routine-paused-badge"
                          className="font-code shrink-0 rounded px-1.5 py-0.5 text-[10px] font-medium bg-elevated text-fg-muted border border-subtle"
                        >
                          已暂停
                        </span>
                      )}
                      {r.webhookEnabled && (
                        <span
                          data-testid="routine-webhook-badge"
                          className="font-code shrink-0 rounded px-1.5 py-0.5 text-[10px] font-medium bg-accent-soft text-accent"
                        >
                          Webhook 已启用
                        </span>
                      )}
                    </div>
                    {promptSummary && (
                      <div
                        data-testid="routine-prompt-summary"
                        title={promptSummary}
                        className="mt-0.5 truncate text-[11px] text-fg-secondary"
                      >
                        {promptSummary}
                      </div>
                    )}
                    <div
                      className={`font-code mt-0.5 truncate text-[11px] ${r.lastStatus === "error" ? "text-diff-del-fg" : "text-fg-muted"}`}
                    >
                      Cron：
                      {r.scheduleCron
                        ? `${r.scheduleCron}（${formatRoutineTimezoneLabel(r.scheduleTimezone)}）`
                        : "手动触发"}{" "}
                      · 状态：
                      {r.lastStatus === "success"
                        ? "成功"
                        : r.lastStatus === "error"
                          ? "失败"
                          : r.lastStatus === "running"
                            ? "运行中"
                            : "空闲"}
                    </div>
                  </div>
                  <div className="flex shrink-0 items-center gap-1.5">
                    {confirmDeleteId === r.id ? (
                      <>
                        <button
                          type="button"
                          disabled={isRowBusy || savingForm}
                          aria-label={`确认删除例行任务 ${r.name}`}
                          onClick={() => void handleDelete(r)}
                          className="rounded-lg bg-danger px-2 py-1 text-[11px] font-medium text-on-solid disabled:opacity-50"
                        >
                          {isDeleting ? "删除中..." : "确认删除"}
                        </button>
                        <button
                          type="button"
                          onClick={() => setConfirmDeleteId(null)}
                          className="rounded-lg border border-subtle bg-elevated px-2 py-1 text-[11px] text-fg-secondary hover:bg-hover"
                        >
                          取消
                        </button>
                      </>
                    ) : (
                      <>
                        <Switch
                          checked={r.enabled}
                          disabled={isRowBusy || savingForm}
                          aria-busy={isToggling || undefined}
                          aria-label={r.enabled ? `暂停例行任务 ${r.name}` : `启用例行任务 ${r.name}`}
                          title={r.enabled ? "暂停例行任务" : "启用例行任务"}
                          onCheckedChange={() => void handleToggleEnabled(r)}
                        />
                        <button
                          type="button"
                          disabled={isRowBusy || savingForm}
                          aria-label={`编辑例行任务 ${r.name}`}
                          title="编辑例行任务"
                          onClick={() => handleStartEdit(r)}
                          className="rounded-lg p-1.5 transition hover:bg-hover disabled:cursor-not-allowed disabled:opacity-50 text-fg-secondary"
                        >
                          <Pencil className="h-3.5 w-3.5" />
                        </button>
                        <button
                          type="button"
                          disabled={isRowBusy || savingForm}
                          aria-busy={isRunning || undefined}
                          aria-label={`运行例行任务 ${r.name}`}
                          title="立即运行"
                          onClick={() => void handleTrigger(r)}
                          className="inline-flex items-center gap-1 rounded-lg bg-accent px-2 py-1 text-[11px] font-medium text-on-solid transition hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50"
                        >
                          {isRunning ? <Loader2 className="h-3 w-3 animate-spin" /> : null}
                          <span>运行</span>
                        </button>
                        <button
                          type="button"
                          disabled={isRowBusy || savingForm}
                          aria-busy={isDeleting || undefined}
                          aria-label={`删除例行任务 ${r.name}`}
                          title="删除"
                          onClick={() => setConfirmDeleteId(r.id)}
                          className="rounded-lg p-1.5 transition hover:bg-hover disabled:cursor-not-allowed disabled:opacity-50 text-fg-muted hover:text-danger"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      </>
                    )}
                  </div>
                </div>

                {r.webhookEnabled && (
                  <div
                    className="flex items-center gap-1.5 rounded-lg px-2 py-1 bg-elevated border border-subtle"
                  >
                    <code
                      data-testid="routine-webhook-url"
                      title={webhookUrl}
                      className="font-code min-w-0 flex-1 truncate text-[11px] text-fg-secondary"
                    >
                      {webhookUrl}
                    </code>
                    <button
                      type="button"
                      aria-label={`复制 ${r.name} 的 Webhook URL`}
                      title="复制 Webhook URL"
                      onClick={() => void handleCopyWebhookUrl(r, webhookUrl)}
                      className={`inline-flex shrink-0 items-center gap-1 rounded px-1.5 py-0.5 text-[10px] font-medium transition hover:bg-hover ${isCopied ? "text-accent" : "text-fg-secondary"}`}
                    >
                      {isCopied ? <Check className="h-3 w-3" /> : <Copy className="h-3 w-3" />}
                      <span>{isCopied ? "已复制" : "复制"}</span>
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

