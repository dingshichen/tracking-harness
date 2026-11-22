import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ComposerPrimitive, useAui, useAuiState } from "@assistant-ui/react";
import {
  ArrowUp,
  ChevronRight,
  FolderPlus,
  ImagePlus,
  Plug,
  Plus,
  Puzzle,
  Send,
  Settings,
  Slash,
  Square,
  X
} from "lucide-react";
import {
  getEnabledModels,
  type ContextSnapshot,
  type ModelConfig,
  type PermissionMode,
  type WorkspaceTreeNode
} from "@tracking-harness/protocol";
import type { IPlatformBridge } from "../bridge/platform-bridge.js";
import { useHarnessStore } from "../store/useHarnessStore.js";
import {
  deriveContextMetrics,
  formatCompactTokens,
  formatContextPercent
} from "../utils/context-metrics.js";
import {
  buildEditableContextMenuItems,
  useOptionalContextMenu
} from "./ContextMenu.js";

function flattenTreePaths(nodes: WorkspaceTreeNode[]): string[] {
  const out: string[] = [];
  for (const n of nodes) {
    out.push(n.path);
    if (n.children) out.push(...flattenTreePaths(n.children));
  }
  return out;
}

const SLASH_COMMANDS = [
  { cmd: "/new", desc: "Start a fresh conversation" },
  { cmd: "/side ", desc: "Ask a zero-pollution Side Chat question (Ctrl+;)" },
  { cmd: "/mode ask", desc: "Switch execution permission to Ask" },
  { cmd: "/mode plan", desc: "Switch execution permission to Plan" },
  { cmd: "/mode code", desc: "Switch execution permission to Code" },
  { cmd: "/routines", desc: "Open background Routines manager" }
];

// + 菜单主项顺序即键盘导航顺序（与渲染顺序一致）
const PLUS_ITEMS = ["files", "folder", "slash", "connectors", "plugins"] as const;
type PlusItem = (typeof PLUS_ITEMS)[number];

export const ContextRingGauge: React.FC<{
  percent?: number;
  snapshot?: ContextSnapshot | null;
  rightInspectorOpen?: boolean;
  onClick?: () => void;
}> = ({ percent, snapshot, rightInspectorOpen = true, onClick }) => {
  const r = 7;
  const c = 2 * Math.PI * r;
  const metrics = snapshot ? deriveContextMetrics(snapshot) : null;

  const activePct = metrics ? metrics.usedPercent : Math.max(0, Math.min(100, percent ?? 0));
  const allocatedPct = metrics ? metrics.allocatedPercent : activePct;
  const activeTokens = metrics?.usedTokens ?? 0;

  const allocatedVisual = Math.min(
    100,
    Math.max(allocatedPct, metrics && metrics.allocatedTokens > 0 ? 2 : 0)
  );
  const activeVisual = Math.min(
    allocatedVisual,
    Math.max(activePct, activeTokens > 0 ? 3 : 0)
  );

  const allocatedOffset = c - (allocatedVisual / 100) * c;
  const activeOffset = c - (activeVisual / 100) * c;

  const allocatedText = metrics
    ? formatContextPercent(metrics.allocatedPercent, metrics.allocatedTokens)
    : formatContextPercent(activePct);
  const activeText = metrics
    ? formatContextPercent(metrics.usedPercent, metrics.usedTokens)
    : formatContextPercent(activePct);
  const bufferText = metrics
    ? formatContextPercent(metrics.reservedPercent, metrics.reservedTokens)
    : "0%";
  const freeText = metrics
    ? formatContextPercent(metrics.freePercent, metrics.freeTokens)
    : `${Math.max(0, Number((100 - activePct).toFixed(1)))}%`;

  const label = metrics
    ? `Context: ${allocatedText} allocated (${formatCompactTokens(metrics.allocatedTokens)} / ${formatCompactTokens(metrics.totalTokens)}) · Active ${formatCompactTokens(metrics.usedTokens)} (${activeText}) · Buffer ${formatCompactTokens(metrics.reservedTokens)} (${bufferText}) · Free ${formatCompactTokens(metrics.freeTokens)} (${freeText})`
    : `Context ${activeText} used`;

  return (
    <button
      type="button"
      onClick={onClick}
      aria-label={label}
      title={label}
      data-testid="context-ring-gauge"
      data-allocated-percent={allocatedPct}
      data-used-percent={activePct}
      className="group relative inline-flex items-center justify-center rounded-md p-0.5 transition hover:bg-[var(--bg-hover)]"
    >
      <svg width="18" height="18" viewBox="0 0 20 20" aria-hidden="true">
        <circle
          cx="10"
          cy="10"
          r={r}
          fill="none"
          stroke="var(--border-strong)"
          strokeWidth="2.5"
        />
        {allocatedVisual > 0 && (
          <circle
            cx="10"
            cy="10"
            r={r}
            fill="none"
            stroke="#A89F91"
            strokeOpacity="0.65"
            strokeWidth="2.5"
            strokeDasharray={c}
            strokeDashoffset={allocatedOffset}
            strokeLinecap="round"
            transform="rotate(-90 10 10)"
          />
        )}
        {activeVisual > 0 && (
          <circle
            cx="10"
            cy="10"
            r={r}
            fill="none"
            stroke="var(--accent)"
            strokeWidth="2.5"
            strokeDasharray={c}
            strokeDashoffset={activeOffset}
            strokeLinecap="round"
            transform="rotate(-90 10 10)"
          />
        )}
      </svg>

      {metrics && (
        <div
          role="tooltip"
          className="font-code pointer-events-none absolute right-0 bottom-full z-30 mb-2 hidden w-60 rounded-xl p-2.5 text-left text-[11px] group-hover:block group-focus-visible:block"
          style={{
            backgroundColor: "var(--bg-elevated)",
            border: "1px solid var(--border-strong)",
            color: "var(--text-primary)",
            boxShadow: "var(--shadow-popover)"
          }}
        >
          <div className="mb-1.5 flex items-baseline justify-between font-semibold">
            <span>Context Budget</span>
            <span>{allocatedText} allocated</span>
          </div>
          <div className="space-y-0.5 text-[10.5px]" style={{ color: "var(--text-secondary)" }}>
            <div className="flex justify-between">
              <span>Active used</span>
              <span>
                {formatCompactTokens(metrics.usedTokens)} ({activeText})
              </span>
            </div>
            <div className="flex justify-between">
              <span>Autocompact buffer</span>
              <span>
                {formatCompactTokens(metrics.reservedTokens)} ({bufferText})
              </span>
            </div>
            <div className="flex justify-between">
              <span>Free space</span>
              <span>
                {formatCompactTokens(metrics.freeTokens)} ({freeText})
              </span>
            </div>
          </div>
          <div
            className="mt-1.5 pt-1 text-[10px]"
            style={{ borderTop: "1px solid var(--border-subtle)", color: "var(--text-muted)" }}
          >
            {rightInspectorOpen ? "Click to collapse Context Inspector" : "Click to open Context Inspector"}
          </div>
        </div>
      )}
    </button>
  );
};

export const ComposerDock: React.FC<{ platformBridge: IPlatformBridge }> = ({
  platformBridge
}) => {
  const {
    activeSessionStatus,
    activeSessionId,
    sessions,
    settings,
    contextSnapshot,
    rightInspectorOpen,
    toggleRightInspector,
    pendingAttachments,
    addPendingAttachment,
    removePendingAttachment,
    workspaceTree,
    mountFolder,
    toggleMcpServer,
    setPermissionMode,
    setActiveModel,
    steerRun,
    abortRun,
    createNewSession,
    setModalOpen,
    openSettings,
    sendSideChat,
    pendingComposerInsertion,
    clearPendingComposerInsertion,
    showToast,
    client
  } = useHarnessStore();

  const ctxMenu = useOptionalContextMenu();
  const aui = useAui();
  const inputValue = useAuiState((s) => (s.composer.isEditing ? s.composer.text : ""));
  const [plusMenuOpen, setPlusMenuOpen] = useState(false);
  const [subMenu, setSubMenu] = useState<"connectors" | "plugins" | null>(null);
  const [steerInput, setSteerInput] = useState("");
  const [folderPromptOpen, setFolderPromptOpen] = useState(false);
  const [folderInput, setFolderInput] = useState("");
  const [modelWarning, setModelWarning] = useState(false);
  const [paletteDismissed, setPaletteDismissed] = useState(false);
  const [highlight, setHighlight] = useState(0);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);

  const focusComposerInput = useCallback((moveCaretToEnd = false) => {
    const applyFocus = () => {
      const el = inputRef.current;
      if (!el) return;
      el.focus({ preventScroll: true });
      if (moveCaretToEnd) {
        const len = el.value.length;
        el.setSelectionRange(len, len);
      }
    };
    applyFocus();
    queueMicrotask(() => {
      const el = inputRef.current;
      if (!el) return;
      if (document.activeElement !== el || moveCaretToEnd) {
        applyFocus();
      }
    });
  }, []);

  const setComposerText = useCallback(
    (next: string) => {
      aui.composer.setText(next);
    },
    [aui]
  );

  // 响应外部区域（对话引用、代码块、文件树 @路径）向输入框插入文本
  useEffect(() => {
    if (!pendingComposerInsertion) return;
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
    setComposerText,
    clearPendingComposerInsertion,
    focusComposerInput
  ]);

  const composerRef = useRef<HTMLDivElement>(null);

  const activeSession = sessions.find((s) => s.id === activeSessionId);
  const enabledModels = useMemo(() => getEnabledModels(settings), [settings]);
  const preferredModelId =
    activeSession?.modelId && enabledModels.some((m) => m.id === activeSession.modelId)
      ? activeSession.modelId
      : settings?.activeModelId;
  const activeModel =
    enabledModels.find((m) => m.id === preferredModelId) ?? enabledModels[0];

  const modelGroups = useMemo(() => {
    const providers = settings?.providers ?? [];
    const providerNameMap = new Map(providers.map((p) => [p.id, p.name]));
    const groups = new Map<string, { label: string; models: ModelConfig[] }>();
    for (const m of enabledModels) {
      const groupKey = m.providerId ?? "__default__";
      const groupLabel = m.providerId
        ? (providerNameMap.get(m.providerId) ?? m.provider)
        : "Configured Models";
      const bucket = groups.get(groupKey) ?? { label: groupLabel, models: [] };
      bucket.models.push(m);
      groups.set(groupKey, bucket);
    }
    return Array.from(groups.values());
  }, [enabledModels, settings?.providers]);

  const showModelWarning = modelWarning && enabledModels.length === 0;

  const allPaths = useMemo(() => flattenTreePaths(workspaceTree), [workspaceTree]);
  const atMatch = inputValue.match(/@([^\s@]*)$/);
  const slashMode = inputValue.startsWith("/");
  const atCandidates = useMemo(() => {
    if (!atMatch) return [];
    const q = (atMatch[1] ?? "").toLowerCase();
    return allPaths.filter((p) => p.toLowerCase().includes(q)).slice(0, 8);
  }, [atMatch, allPaths]);

  const slashItems = slashMode ? SLASH_COMMANDS.filter((c) => c.cmd.startsWith(inputValue)) : [];
  // 键盘可导航的浮层：+ 菜单优先，其次 @ 补全，再次 / 命令面板；无条目则不接管按键
  const activeMenu: "plus" | "at" | "slash" | null = plusMenuOpen
    ? "plus"
    : !paletteDismissed && atCandidates.length > 0
      ? "at"
      : !paletteDismissed && !plusMenuOpen && slashItems.length > 0
        ? "slash"
        : null;
  const menuLength =
    activeMenu === "plus" ? PLUS_ITEMS.length : activeMenu === "at" ? atCandidates.length : activeMenu === "slash" ? slashItems.length : 0;
  const hl = menuLength > 0 ? Math.min(highlight, menuLength - 1) : 0;

  // 输入变化或开关 + 菜单时，重新打开被 Esc/外部点击收起的浮层并回到首项
  useEffect(() => {
    setPaletteDismissed(false);
    setHighlight(0);
  }, [inputValue, plusMenuOpen]);

  // 浮层激活时：外部点击收起
  useEffect(() => {
    if (!activeMenu) return;
    const onMouseDown = (e: MouseEvent) => {
      if (composerRef.current?.contains(e.target as Node)) return;
      setPlusMenuOpen(false);
      setSubMenu(null);
      setPaletteDismissed(true);
    };
    document.addEventListener("mousedown", onMouseDown);
    return () => document.removeEventListener("mousedown", onMouseDown);
  }, [activeMenu]);

  const handlePickFiles = async () => {
    setPlusMenuOpen(false);
    if (platformBridge.pickFiles) {
      const picked = await platformBridge.pickFiles();
      for (const f of picked) {
        const ref = await client.uploadFile({
          name: f.name,
          contentBase64: f.contentBase64,
          mimeType: f.mimeType
        });
        addPendingAttachment(ref);
      }
      return;
    }
    fileInputRef.current?.click();
  };

  const handleBrowserFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files ?? []);
    for (const file of files) {
      const buf = await file.arrayBuffer();
      const base64 = btoa(String.fromCharCode(...new Uint8Array(buf)));
      const ref = await client.uploadFile({
        name: file.name,
        contentBase64: base64,
        mimeType: file.type
      });
      addPendingAttachment(ref);
    }
    e.target.value = "";
  };

  const handlePickFolder = async () => {
    setPlusMenuOpen(false);
    if (platformBridge.pickFolder) {
      const dir = await platformBridge.pickFolder();
      if (dir) await mountFolder(dir);
      return;
    }
    setFolderPromptOpen(true);
  };

  /**
   * Executes a recognized slash command and keeps the composer cleared/focused.
   * Returns true if handled locally so normal chat submission is skipped.
   */
  const executeSlashCommand = (rawCmd: string, fromMenu: boolean): boolean => {
    if (fromMenu && rawCmd.startsWith("/side ")) {
      setComposerText(rawCmd);
      focusComposerInput(true);
      return true;
    }
    const trimmed = rawCmd.trim();
    if (trimmed === "/new") {
      setComposerText("");
      void createNewSession();
      focusComposerInput();
      return true;
    }
    if (trimmed === "/routines") {
      setComposerText("");
      setModalOpen("routines", true);
      return true;
    }
    if (/^\/mode\s+(ask|plan|code)$/i.test(trimmed)) {
      const mode = trimmed.split(/\s+/)[1]!.toLowerCase() as PermissionMode;
      setComposerText("");
      void setPermissionMode(mode);
      focusComposerInput();
      return true;
    }
    if (trimmed === "/side" || trimmed.startsWith("/side ")) {
      const q = trimmed.slice(5).trim();
      setComposerText("");
      setModalOpen("sideChat", true);
      if (q) {
        void sendSideChat(q);
      }
      focusComposerInput();
      return true;
    }
    return false;
  };

  const handleSlashExecute = (cmd: string) => {
    setPlusMenuOpen(false);
    executeSlashCommand(cmd, true);
  };

  /**
   * Intercepts both form submit (Enter) and Send button clicks so slash commands
   * and missing-model checks behave identically and focus returns to the composer.
   */
  const handleSendAttempt = (e: { preventDefault: () => void }) => {
    if (enabledModels.length === 0) {
      e.preventDefault();
      setModelWarning(true);
      focusComposerInput();
      return;
    }
    if (executeSlashCommand(inputValue, false)) {
      e.preventDefault();
      return;
    }
    setPlusMenuOpen(false);
    setSubMenu(null);
    focusComposerInput();
  };

  // Ctrl/Cmd+U 唤起文件上传（阻止浏览器默认“查看源代码”）
  const pickFilesRef = useRef(handlePickFiles);
  pickFilesRef.current = handlePickFiles;
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "u") {
        e.preventDefault();
        void pickFilesRef.current();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  const runMenuItem = (index: number) => {
    if (activeMenu === "plus") {
      const item: PlusItem = PLUS_ITEMS[index]!;
      if (item === "files") void handlePickFiles();
      else if (item === "folder") void handlePickFolder();
      else if (item === "slash") {
        setPlusMenuOpen(false);
        setComposerText("/");
        focusComposerInput(true);
      } else setSubMenu((cur) => (cur === item ? null : item));
    } else if (activeMenu === "at") {
      const p = atCandidates[index]!;
      setComposerText(inputValue.replace(/@([^\s@]*)$/, `@${p} `));
      focusComposerInput(true);
    } else if (activeMenu === "slash") {
      void handleSlashExecute(slashItems[index]!.cmd);
    }
  };

  // 捕获阶段拦截：先于输入框自身的 Enter 发送逻辑执行
  const onComposerKeyDownCapture = (e: React.KeyboardEvent) => {
    if (!activeMenu) return;
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      if (activeMenu === "plus") {
        setPlusMenuOpen(false);
        setSubMenu(null);
      } else setPaletteDismissed(true);
      return;
    }
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      e.stopPropagation();
      const step = e.key === "ArrowDown" ? 1 : -1;
      setHighlight((hl + step + menuLength) % menuLength);
      return;
    }
    // Tab 仅用于确认 @/slash 补全；+ 菜单保留 Tab 的默认焦点切换
    const accepts = e.key === "Enter" || (e.key === "Tab" && activeMenu !== "plus");
    if (accepts && !e.nativeEvent.isComposing) {
      e.preventDefault();
      e.stopPropagation();
      runMenuItem(hl);
    }
  };

  const isRunning = activeSessionStatus === "running";

  // 当前高亮项用 hover 同款背景突出显示（键盘与鼠标共用视觉）
  const itemCls = (menu: "plus" | "at" | "slash", i: number, base: string) =>
    `${base} ${activeMenu === menu && hl === i ? "bg-[var(--bg-hover)]" : "hover:bg-[var(--bg-hover)]"}`;

  return (
    <div className="mx-auto w-full max-w-[760px] px-5 pb-3 pt-1">
      <input
        ref={fileInputRef}
        type="file"
        multiple
        className="hidden"
        onChange={(e) => void handleBrowserFileChange(e)}
      />

      {/* Mid-flight Interrupt & Steer Strip */}
      {isRunning && (
        <div
          className="mb-2 flex items-center gap-2 rounded-2xl px-3 py-1.5 text-xs"
          style={{
            backgroundColor: "var(--bg-sidebar)",
            border: "1px solid var(--border-strong)"
          }}
        >
          <button
            type="button"
            onClick={() => void abortRun()}
            className="flex items-center gap-1 rounded-lg px-2 py-1 font-medium"
            style={{ backgroundColor: "var(--accent)", color: "#fff" }}
          >
            <Square className="h-3 w-3 fill-current" />
            <span>Stop</span>
          </button>
          <input
            type="text"
            value={steerInput}
            onChange={(e) => setSteerInput(e.target.value)}
            onContextMenu={(e) => {
              if (!ctxMenu) return;
              ctxMenu.openContextMenu(
                e,
                buildEditableContextMenuItems(e.currentTarget, { onToast: showToast })
              );
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter" && steerInput.trim()) {
                void steerRun(steerInput);
                setSteerInput("");
              }
            }}
            placeholder="Steer active agent mid-flight without stopping..."
            className="flex-1 bg-transparent text-xs outline-none"
          />
          <button
            type="button"
            disabled={!steerInput.trim()}
            onClick={() => {
              void steerRun(steerInput);
              setSteerInput("");
            }}
            className="rounded-lg p-1 disabled:opacity-30"
            style={{ color: "var(--accent)" }}
          >
            <Send className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      {/* Pending Attachments Bar */}
      {pendingAttachments.length > 0 && (
        <div className="mb-2 flex flex-wrap gap-1.5">
          {pendingAttachments.map((att) => (
            <span
              key={att.id}
              className="flex items-center gap-1 rounded-full px-2.5 py-0.5 text-xs"
              style={{
                backgroundColor: "var(--bg-sidebar)",
                border: "1px solid var(--border-subtle)"
              }}
            >
              <span>{att.name}</span>
              <button type="button" onClick={() => removePendingAttachment(att.id)}>
                <X className="h-3 w-3" />
              </button>
            </span>
          ))}
        </div>
      )}

      {folderPromptOpen && (
        <div
          className="mb-2 flex items-center gap-2 rounded-xl px-3 py-2 text-xs"
          style={{
            backgroundColor: "var(--bg-elevated)",
            border: "1px solid var(--border-strong)"
          }}
        >
          <input
            type="text"
            value={folderInput}
            onChange={(e) => setFolderInput(e.target.value)}
            placeholder="Enter local/container workspace directory path..."
            className="flex-1 bg-transparent outline-none"
          />
          <button
            type="button"
            onClick={() => {
              if (folderInput.trim()) void mountFolder(folderInput.trim());
              setFolderPromptOpen(false);
              setFolderInput("");
            }}
            className="rounded-lg px-2.5 py-1 text-white"
            style={{ backgroundColor: "var(--accent)" }}
          >
            Mount
          </button>
          <button type="button" onClick={() => setFolderPromptOpen(false)}>
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      {showModelWarning && (
        <div
          className="mb-2 flex items-center justify-between gap-2 rounded-xl px-3 py-2 text-xs"
          style={{
            backgroundColor: "var(--accent-soft)",
            border: "1px solid var(--accent)",
            color: "var(--text-primary)"
          }}
        >
          <span>No enabled model configured. Add a provider and enable a model in Settings first.</span>
          <button
            type="button"
            onClick={() => {
              setModelWarning(false);
              setModalOpen("settings", true);
            }}
            className="shrink-0 rounded-lg px-2.5 py-1 font-medium text-white"
            style={{ backgroundColor: "var(--accent)" }}
          >
            Open Settings
          </button>
        </div>
      )}

      {/* Main Capsule Composer */}
      <div className="relative" ref={composerRef} onKeyDownCapture={onComposerKeyDownCapture}>
        {/* + Context Extension Popover Menu */}
        {plusMenuOpen && (
          <div
            className="absolute bottom-16 left-0 z-30 w-64 rounded-2xl p-1.5 text-xs"
            style={{
              backgroundColor: "var(--bg-elevated)",
              border: "1px solid var(--border-strong)",
              boxShadow: "var(--shadow-popover)"
            }}
          >
            <button
              type="button"
              onClick={() => void handlePickFiles()}
              className={itemCls("plus", 0, "flex w-full items-center justify-between rounded-xl px-2.5 py-2")}
            >
              <span className="flex items-center gap-2">
                <ImagePlus className="h-3.5 w-3.5" />
                <span>Add files or photos</span>
              </span>
              <span className="font-code text-[10px]" style={{ color: "var(--text-muted)" }}>
                Ctrl+U
              </span>
            </button>

            <button
              type="button"
              onClick={() => void handlePickFolder()}
              className={itemCls("plus", 1, "flex w-full items-center justify-between rounded-xl px-2.5 py-2")}
            >
              <span className="flex items-center gap-2">
                <FolderPlus className="h-3.5 w-3.5" />
                <span>Add folder</span>
              </span>
            </button>

            <button
              type="button"
              onClick={() => {
                setPlusMenuOpen(false);
                setComposerText("/");
                focusComposerInput(true);
              }}
              className={itemCls("plus", 2, "flex w-full items-center justify-between rounded-xl px-2.5 py-2")}
            >
              <span className="flex items-center gap-2">
                <Slash className="h-3.5 w-3.5" />
                <span>Slash commands</span>
              </span>
            </button>

            <div className="my-1 border-t border-[var(--border-subtle)]" />

            <button
              type="button"
              onMouseEnter={() => setSubMenu("connectors")}
              onClick={() => setSubMenu(subMenu === "connectors" ? null : "connectors")}
              className={itemCls("plus", 3, "flex w-full items-center justify-between rounded-xl px-2.5 py-2")}
            >
              <span className="flex items-center gap-2">
                <Plug className="h-3.5 w-3.5" />
                <span>Connectors</span>
              </span>
              <ChevronRight className="h-3.5 w-3.5" />
            </button>

            <button
              type="button"
              onMouseEnter={() => setSubMenu("plugins")}
              onClick={() => setSubMenu(subMenu === "plugins" ? null : "plugins")}
              className={itemCls("plus", 4, "flex w-full items-center justify-between rounded-xl px-2.5 py-2")}
            >
              <span className="flex items-center gap-2">
                <Puzzle className="h-3.5 w-3.5" />
                <span>Plugins</span>
              </span>
              <ChevronRight className="h-3.5 w-3.5" />
            </button>

            {subMenu === "connectors" && (
              <div
                data-testid="composer-connectors-submenu"
                className="slim-scroll absolute left-64 top-24 max-h-64 w-60 overflow-y-auto rounded-2xl p-1.5"
                style={{
                  backgroundColor: "var(--bg-elevated)",
                  border: "1px solid var(--border-strong)",
                  boxShadow: "var(--shadow-popover)"
                }}
              >
                {(settings?.mcpServers ?? []).length === 0 ? (
                  <div className="space-y-1.5 p-1">
                    <div className="px-2 pt-1 text-[11px]" style={{ color: "var(--text-muted)" }}>
                      No MCP connectors configured
                    </div>
                    <button
                      type="button"
                      onClick={() => {
                        setPlusMenuOpen(false);
                        setSubMenu(null);
                        openSettings("mcp");
                      }}
                      className="flex w-full items-center gap-1.5 rounded-lg px-2 py-1.5 text-left text-xs font-medium transition hover:bg-[var(--bg-hover)]"
                      style={{ color: "var(--accent)" }}
                    >
                      <Plus className="h-3.5 w-3.5 shrink-0" />
                      <span>Add Connector in Settings</span>
                    </button>
                  </div>
                ) : (
                  <>
                    <div className="space-y-0.5">
                      {settings!.mcpServers.map((srv) => (
                        <button
                          key={srv.id}
                          type="button"
                          aria-label={`Toggle connector ${srv.name}`}
                          onClick={() => void toggleMcpServer(srv.id, !srv.enabled)}
                          className="flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 hover:bg-[var(--bg-hover)]"
                        >
                          <span className="truncate">{srv.name}</span>
                          <span
                            className="shrink-0"
                            style={{ color: srv.enabled ? "var(--accent)" : "var(--text-muted)" }}
                          >
                            {srv.enabled ? "On" : "Off"}
                          </span>
                        </button>
                      ))}
                    </div>
                    <div className="my-1 border-t border-[var(--border-subtle)]" />
                    <button
                      type="button"
                      onClick={() => {
                        setPlusMenuOpen(false);
                        setSubMenu(null);
                        openSettings("mcp");
                      }}
                      className="flex w-full items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-left text-[11px] font-medium transition hover:bg-[var(--bg-hover)]"
                      style={{ color: "var(--text-secondary)" }}
                    >
                      <Settings className="h-3 w-3 shrink-0" />
                      <span>Manage Connectors in Settings</span>
                    </button>
                  </>
                )}
              </div>
            )}

            {subMenu === "plugins" && (
              <div
                className="absolute left-64 top-32 w-56 rounded-2xl p-1.5"
                style={{
                  backgroundColor: "var(--bg-elevated)",
                  border: "1px solid var(--border-strong)",
                  boxShadow: "var(--shadow-popover)"
                }}
              >
                {(settings?.plugins ?? []).length === 0 ? (
                  <div className="px-2.5 py-2" style={{ color: "var(--text-muted)" }}>
                    No session plugins loaded
                  </div>
                ) : (
                  settings!.plugins.map((pl) => (
                    <div key={pl.id} className="flex items-center justify-between px-2.5 py-1.5">
                      <span>{pl.name}</span>
                      <span style={{ color: pl.enabled ? "var(--accent)" : "var(--text-muted)" }}>
                        {pl.enabled ? "Enabled" : "Disabled"}
                      </span>
                    </div>
                  ))
                )}
              </div>
            )}
          </div>
        )}

        {/* @ File Autocomplete Menu */}
        {atCandidates.length > 0 && !paletteDismissed && (
          <div
            className="absolute bottom-16 left-10 z-30 w-80 rounded-xl p-1.5 text-xs"
            style={{
              backgroundColor: "var(--bg-elevated)",
              border: "1px solid var(--border-strong)",
              boxShadow: "var(--shadow-popover)"
            }}
          >
            {atCandidates.map((p, i) => (
              <button
                key={p}
                type="button"
                onClick={() => {
                  setComposerText(inputValue.replace(/@([^\s@]*)$/, `@${p} `));
                  focusComposerInput(true);
                }}
                className={itemCls("at", i, "font-code block w-full truncate rounded-lg px-2.5 py-1.5 text-left")}
              >
                {p}
              </button>
            ))}
          </div>
        )}

        {/* / Slash Command Palette */}
        {activeMenu === "slash" && (
          <div
            className="absolute bottom-16 left-10 z-30 w-80 rounded-xl p-1.5 text-xs"
            style={{
              backgroundColor: "var(--bg-elevated)",
              border: "1px solid var(--border-strong)",
              boxShadow: "var(--shadow-popover)"
            }}
          >
            {slashItems.map((c, i) => (
              <button
                key={c.cmd}
                type="button"
                onClick={() => void handleSlashExecute(c.cmd)}
                className={itemCls("slash", i, "flex w-full items-center justify-between rounded-lg px-2.5 py-1.5")}
              >
                <span className="font-code font-medium">{c.cmd}</span>
                <span className="text-[11px]" style={{ color: "var(--text-muted)" }}>
                  {c.desc}
                </span>
              </button>
            ))}
          </div>
        )}

        <ComposerPrimitive.Root
          onSubmit={handleSendAttempt}
          className="flex items-end gap-2 rounded-3xl px-3 py-2"
          style={{
            backgroundColor: "var(--bg-composer)",
            border: "1px solid var(--border-strong)"
          }}
        >
          <button
            type="button"
            aria-label="Add context"
            onClick={() => {
              setPlusMenuOpen((v) => !v);
              setSubMenu(null);
            }}
            className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl text-base font-medium transition hover:bg-[var(--bg-hover)]"
            style={{
              backgroundColor: "var(--bg-elevated)",
              border: "1px solid var(--border-subtle)",
              color: "var(--text-primary)"
            }}
          >
            +
          </button>

          <ComposerPrimitive.Input
            ref={inputRef}
            autoFocus
            placeholder="Type / for commands"
            rows={1}
            onContextMenu={(e) => {
              if (!ctxMenu) return;
              const target = e.currentTarget;
              ctxMenu.openContextMenu(
                e,
                buildEditableContextMenuItems(target, {
                  onToast: showToast,
                  extraItems: [
                    {
                      id: "composer-slash",
                      label: "打开斜杠指令菜单",
                      shortcut: "/",
                      onSelect: () => {
                        setPlusMenuOpen(false);
                        setComposerText("/");
                        focusComposerInput(true);
                      }
                    },
                    {
                      id: "composer-clear",
                      label: "清空输入框",
                      disabled: !inputValue,
                      onSelect: () => {
                        setComposerText("");
                        focusComposerInput();
                      }
                    }
                  ]
                })
              );
            }}
            className="max-h-40 flex-1 resize-none bg-transparent py-1.5 text-[14.5px] outline-none"
            style={{ color: "var(--text-primary)" }}
          />

          <ComposerPrimitive.Send
            aria-label="Send message"
            onClick={handleSendAttempt}
            className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-white transition disabled:opacity-35"
            style={{ backgroundColor: "var(--accent)" }}
          >
            <ArrowUp className="h-4 w-4" />
          </ComposerPrimitive.Send>
        </ComposerPrimitive.Root>
      </div>

      {/* Bottom Micro Status Bar */}
      <div
        className="mt-1.5 flex items-center justify-end gap-3 px-2 text-[11px]"
        style={{ color: "var(--text-muted)" }}
      >
        {enabledModels.length === 0 ? (
          <button
            type="button"
            aria-label="Configure Model in Settings"
            onClick={() => setModalOpen("settings", true)}
            className="rounded-md px-1.5 py-0.5 transition hover:bg-[var(--bg-hover)]"
            style={{ color: "var(--accent)" }}
          >
            Configure Model in Settings
          </button>
        ) : (
          <select
            aria-label="Active Model"
            value={activeModel?.id ?? ""}
            onChange={(e) => void setActiveModel(e.target.value)}
            className="bg-transparent outline-none hover:text-[var(--text-primary)]"
          >
            {modelGroups.length > 1
              ? modelGroups.map((group) => (
                  <optgroup key={group.label} label={group.label}>
                    {group.models.map((m) => (
                      <option key={m.id} value={m.id}>
                        {m.label} · {m.reasoningEffort}
                      </option>
                    ))}
                  </optgroup>
                ))
              : enabledModels.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.label} · {m.reasoningEffort}
                  </option>
                ))}
          </select>
        )}

        <select
          aria-label="Execution Permission Mode"
          value={activeSession?.permissionMode ?? "auto"}
          onChange={(e) => void setPermissionMode(e.target.value as PermissionMode)}
          className="rounded-md px-1.5 py-0.5 capitalize outline-none"
          style={{ backgroundColor: "var(--bg-sidebar)", color: "var(--text-secondary)" }}
        >
          <option value="auto">Auto</option>
          <option value="ask">Ask</option>
          <option value="plan">Plan</option>
          <option value="code">Code</option>
        </select>

        <ContextRingGauge
          snapshot={contextSnapshot}
          rightInspectorOpen={rightInspectorOpen}
          onClick={toggleRightInspector}
        />
      </div>
    </div>
  );
};
