import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  Check,
  ChevronDown,
  ChevronRight,
  Eye,
  EyeOff,
  Loader2,
  Pencil,
  Play,
  Plus,
  RefreshCw,
  Trash2,
  X
} from "lucide-react";
import {
  validateCronExpression,
  type LlmProviderId,
  type ProviderConfig,
  type ReasoningEffort
} from "@tracking-harness/protocol";
import { useHarnessStore } from "../store/useHarnessStore.js";
import {
  buildEditableContextMenuItems,
  isTextEditableElement,
  useOptionalContextMenu
} from "./ContextMenu.js";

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

export const SearchModal: React.FC = () => {
  const { searchModalOpen, setModalOpen, sessions, selectSession } = useHarnessStore();
  const [query, setQuery] = useState("");
  if (!searchModalOpen) return null;

  const filtered = sessions.filter((s) =>
    s.title.toLowerCase().includes(query.toLowerCase())
  );

  return (
    <ModalBackdrop title="Search Conversations" onClose={() => setModalOpen("search", false)}>
      <input
        type="text"
        autoFocus
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        placeholder="Search by session title..."
        className="mb-3 w-full rounded-xl px-3 py-2 text-xs outline-none"
        style={{ backgroundColor: "var(--bg-composer)", border: "1px solid var(--border-subtle)" }}
      />
      <div className="space-y-1">
        {filtered.map((s) => (
          <button
            key={s.id}
            type="button"
            onClick={() => {
              setModalOpen("search", false);
              void selectSession(s.id, true);
            }}
            className="flex w-full items-center justify-between rounded-xl px-3 py-2 text-left hover:bg-[var(--bg-hover)]"
          >
            <span className="font-medium">{s.title}</span>
            <span className="font-code text-[11px]" style={{ color: "var(--text-muted)" }}>
              {s.workbenchMode}
            </span>
          </button>
        ))}
      </div>
    </ModalBackdrop>
  );
};

export const CustomizeModal: React.FC = () => {
  const {
    customizeModalOpen,
    setModalOpen,
    settings,
    updateSettings,
    skills,
    memories
  } = useHarnessStore();
  const savedInstructions = settings?.systemInstructions ?? "";
  const [instructions, setInstructions] = useState(savedInstructions);
  const [saving, setSaving] = useState(false);
  const [saveFeedback, setSaveFeedback] = useState<{ ok: boolean; text: string } | null>(null);

  // 组件常驻挂载，需在打开弹窗或服务端指令变化时回显最新已保存内容
  useEffect(() => {
    setInstructions(savedInstructions);
  }, [customizeModalOpen, savedInstructions]);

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

        <div>
          <div className="mb-1.5 font-semibold">Discovered Skills ({skills.length})</div>
          {skills.length === 0 ? (
            <div style={{ color: "var(--text-muted)" }}>
              Place SKILL.md folders under <code>.tracking-harness/skills/</code>.
            </div>
          ) : (
            <div className="space-y-1">
              {skills.map((sk) => (
                <div key={sk.id} className="rounded-lg px-3 py-2" style={{ backgroundColor: "var(--bg-sidebar)" }}>
                  <div className="font-medium">{sk.name}</div>
                  <div style={{ color: "var(--text-secondary)" }}>{sk.description}</div>
                </div>
              ))}
            </div>
          )}
        </div>

        <div>
          <div className="mb-1.5 font-semibold">Memory Files ({memories.length})</div>
          {memories.length === 0 ? (
            <div style={{ color: "var(--text-muted)" }}>
              Create <code>AGENTS.md</code> in workspace root to inject persistent team memory.
            </div>
          ) : (
            <div className="space-y-1">
              {memories.map((m) => (
                <div key={m.path} className="flex justify-between rounded-lg px-3 py-2" style={{ backgroundColor: "var(--bg-sidebar)" }}>
                  <span>{m.title}</span>
                  <span className="font-code">{m.tokensEstimate} tok</span>
                </div>
              ))}
            </div>
          )}
        </div>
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
    upsertRoutine,
    deleteRoutine,
    triggerRoutine
  } = useHarnessStore();
  const [name, setName] = useState("");
  const [prompt, setPrompt] = useState("");
  const [cron, setCron] = useState("0 9 * * *");
  const [cronError, setCronError] = useState<string | null>(null);
  const [webhookEnabled, setWebhookEnabled] = useState(false);
  const [feedback, setFeedback] = useState<{ ok: boolean; text: string } | null>(null);

  // 组件常驻挂载，弹窗关闭后重置 Webhook 开关与表单提示，避免再次打开时沿用上次勾选
  useEffect(() => {
    if (!routinesModalOpen) {
      setWebhookEnabled(false);
      setCronError(null);
      setFeedback(null);
    }
  }, [routinesModalOpen]);

  if (!routinesModalOpen) return null;

  const handleClose = () => {
    setWebhookEnabled(false);
    setCronError(null);
    setFeedback(null);
    setModalOpen("routines", false);
  };

  const handleAdd = async () => {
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

    try {
      await upsertRoutine({
        id: `rtn_${Date.now()}`,
        name: name.trim(),
        prompt: prompt.trim(),
        scheduleCron: cron.trim() || undefined,
        webhookEnabled,
        enabled: true,
        workspaceId: "default",
        lastStatus: "idle"
      });
      setName("");
      setPrompt("");
      setWebhookEnabled(false);
      setCronError(null);
      setFeedback({ ok: true, text: "Routine added." });
    } catch (err) {
      setFeedback({ ok: false, text: `Failed to add routine: ${err instanceof Error ? err.message : String(err)}` });
    }
  };

  return (
    <ModalBackdrop title="Background Routines & Automations" onClose={handleClose}>
      <div className="space-y-4">
        <div
          className="space-y-2 rounded-xl p-3"
          style={{ backgroundColor: "var(--bg-sidebar)", border: "1px solid var(--border-subtle)" }}
        >
          <div className="font-semibold">Create Routine</div>
          <div className="grid grid-cols-2 items-start gap-2">
            <input
              type="text"
              aria-label="Routine name"
              placeholder="Routine name (e.g. Daily Digest)"
              value={name}
              onChange={(e) => {
                setName(e.target.value);
                if (feedback) setFeedback(null);
              }}
              className="w-full rounded-lg px-2.5 py-1.5 outline-none"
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
                onChange={(e) => {
                  const next = e.target.value;
                  setCron(next);
                  if (cronError) {
                    setCronError(validateRoutineCronField(next));
                  }
                  if (feedback?.ok) setFeedback(null);
                }}
                onBlur={() => setCronError(validateRoutineCronField(cron))}
                className="font-code w-full rounded-lg px-2.5 py-1.5 outline-none"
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
            onChange={(e) => {
              setPrompt(e.target.value);
              if (feedback) setFeedback(null);
            }}
            className="w-full rounded-lg px-2.5 py-1.5 outline-none"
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
                onChange={(e) => setWebhookEnabled(e.target.checked)}
              />
              <span>Enable Webhook Trigger</span>
            </label>
            <div className="flex items-center gap-2">
              {feedback && (
                <span
                  role="status"
                  className="text-[12px]"
                  style={{ color: feedback.ok ? "var(--text-secondary)" : "var(--diff-del-fg)" }}
                >
                  {feedback.text}
                </span>
              )}
              <button
                type="button"
                onClick={() => void handleAdd()}
                className="flex items-center gap-1 rounded-lg px-3 py-1.5 font-medium text-white"
                style={{ backgroundColor: "var(--accent)" }}
              >
                <Plus className="h-3.5 w-3.5" />
                <span>Add Routine</span>
              </button>
            </div>
          </div>
        </div>

        <div className="space-y-2">
          {routines.map((r) => {
            const promptSummary = r.prompt.replace(/\s+/g, " ").trim();
            return (
              <div
                key={r.id}
                data-testid={`routine-item-${r.id}`}
                className="flex items-center justify-between gap-3 rounded-xl px-3 py-2.5"
                style={{ backgroundColor: "var(--bg-sidebar)" }}
              >
                <div className="min-w-0 flex-1">
                  <div className="flex min-w-0 items-center gap-2">
                    <span className="truncate font-medium">{r.name}</span>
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
                <div className="flex shrink-0 items-center gap-1.5">
                  <button
                    type="button"
                    title="Run now"
                    onClick={() => void triggerRoutine(r.id)}
                    className="rounded-lg p-1.5 text-white"
                    style={{ backgroundColor: "var(--accent)" }}
                  >
                    <Play className="h-3 w-3" />
                  </button>
                  <button
                    type="button"
                    title="Delete"
                    onClick={() => void deleteRoutine(r.id)}
                    className="rounded-lg p-1.5 hover:bg-[var(--bg-hover)]"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </button>
                </div>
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

export const SettingsModal: React.FC = () => {
  const {
    settingsModalOpen,
    setModalOpen,
    settings,
    setServerUrl,
    setActiveModel,
    upsertProvider,
    deleteProvider,
    toggleProviderEnabled,
    fetchAndSyncProviderModels,
    addCustomModel,
    toggleModelEnabled,
    updateModelConfig,
    deleteModel
  } = useHarnessStore();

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
  const [customModelByProvider, setCustomModelByProvider] = useState<Record<string, string>>({});
  const [gatewayBusy, setGatewayBusy] = useState(false);
  const [gatewayFeedback, setGatewayFeedback] = useState<{ ok: boolean; text: string } | null>(null);

  if (!settingsModalOpen) return null;

  // 未连接时 settings 为空，但网关输入区仍需可见，便于用户修正地址
  const providers = settings?.providers ?? [];
  const allModels = settings?.models ?? [];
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

  return (
    <ModalBackdrop
      title="Settings · Providers & Gateway"
      maxWidthClass="max-w-3xl"
      onClose={() => setModalOpen("settings", false)}
    >
      <div className="space-y-5">
        {/* 1. Model Providers Section */}
        {settings && (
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
              const customInput = customModelByProvider[prov.id] ?? "";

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
                      <div className="flex gap-1.5">
                        <input
                          type="text"
                          aria-label={`Add custom model for ${prov.name}`}
                          placeholder="Add model ID manually (e.g. gpt-4o, deepseek-chat)"
                          value={customInput}
                          onChange={(e) =>
                            setCustomModelByProvider((prev) => ({
                              ...prev,
                              [prov.id]: e.target.value
                            }))
                          }
                          onKeyDown={(e) => {
                            if (e.key === "Enter" && customInput.trim()) {
                              void addCustomModel(prov.id, {
                                model: customInput.trim(),
                                enabled: true
                              });
                              setCustomModelByProvider((prev) => ({ ...prev, [prov.id]: "" }));
                            }
                          }}
                          className="font-code flex-1 rounded-lg px-2.5 py-1 text-[11px] outline-none"
                          style={{ backgroundColor: "var(--bg-elevated)" }}
                        />
                        <button
                          type="button"
                          onClick={() => {
                            if (!customInput.trim()) return;
                            void addCustomModel(prov.id, {
                              model: customInput.trim(),
                              enabled: true
                            });
                            setCustomModelByProvider((prev) => ({ ...prev, [prov.id]: "" }));
                          }}
                          className="flex items-center gap-1 rounded-lg px-2.5 py-1 text-[11px] font-medium hover:bg-[var(--bg-hover)]"
                          style={{
                            backgroundColor: "var(--bg-elevated)",
                            border: "1px solid var(--border-subtle)"
                          }}
                        >
                          <Plus className="h-3 w-3" />
                          <span>Add</span>
                        </button>
                      </div>

                      {/* Models List */}
                      {filteredModels.length === 0 ? (
                        <div className="py-2 text-[11px]" style={{ color: "var(--text-muted)" }}>
                          {provModels.length === 0
                            ? 'No models yet. Click "Fetch Models" or enter a model ID manually.'
                            : "No models match your current filter."}
                        </div>
                      ) : (
                        <div className="slim-scroll max-h-56 space-y-1 overflow-y-auto pr-1">
                          {filteredModels.map((m) => {
                            const isEnabled = m.enabled !== false;
                            const isActive = settings.activeModelId === m.id;
                            return (
                              <div
                                key={m.id}
                                className="flex items-center justify-between gap-2 rounded-lg px-2.5 py-1.5"
                                style={{ backgroundColor: "var(--bg-elevated)" }}
                              >
                                <label className="flex min-w-0 flex-1 cursor-pointer items-center gap-2">
                                  <input
                                    type="checkbox"
                                    aria-label={`Enable model ${m.model}`}
                                    checked={isEnabled}
                                    onChange={(e) =>
                                      void toggleModelEnabled(m.id, e.target.checked)
                                    }
                                  />
                                  <div className="min-w-0">
                                    <div className="truncate font-medium">{m.label}</div>
                                    {m.label !== m.model && (
                                      <div
                                        className="font-code truncate text-[10px]"
                                        style={{ color: "var(--text-muted)" }}
                                      >
                                        {m.model}
                                      </div>
                                    )}
                                  </div>
                                </label>

                                <div className="flex shrink-0 items-center gap-1.5">
                                  {isEnabled && (
                                    <>
                                      <select
                                        aria-label={`Reasoning effort for ${m.model}`}
                                        value={m.reasoningEffort}
                                        onChange={(e) =>
                                          void updateModelConfig(m.id, {
                                            reasoningEffort: e.target.value as ReasoningEffort
                                          })
                                        }
                                        className="rounded px-1.5 py-0.5 text-[11px] outline-none"
                                        style={{ backgroundColor: "var(--bg-sidebar)" }}
                                      >
                                        <option value="low">low</option>
                                        <option value="medium">medium</option>
                                        <option value="high">high</option>
                                        <option value="xhigh">xhigh</option>
                                      </select>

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

        {/* 2. Remote Gateway / Local Daemon Section */}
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
      </div>
    </ModalBackdrop>
  );
};
