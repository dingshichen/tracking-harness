import React, { useEffect, useMemo, useRef, useState } from "react";
import { ArrowUp, MessageSquareDashed, PanelRightClose, Trash2 } from "lucide-react";
import { getEnabledModels } from "@tracking-harness/protocol";
import type { IPlatformBridge } from "../bridge/platform-bridge.js";
import { useHarnessStore } from "../store/useHarnessStore.js";
import {
  buildEditableContextMenuItems,
  copyTextToClipboard,
  useOptionalContextMenu
} from "./ContextMenu.js";
import { DesktopWindowControls } from "./DesktopWindowControls.js";
import { MarkdownContent } from "./MarkdownContent.js";

const NEAR_BOTTOM_THRESHOLD_PX = 32;

export const SideChatDrawer: React.FC<{
  platformBridge?: IPlatformBridge;
  compact?: boolean;
}> = ({
  platformBridge,
  compact = false
}) => {
  const {
    sideChatOpen,
    sideChatMessages,
    sideChatLoading,
    sideChatModelWarning,
    settings,
    authStatus,
    executionMode,
    setModalOpen,
    openSettings,
    sendSideChat,
    clearSideChat,
    insertIntoComposer,
    showToast
  } = useHarnessStore();
  const [prompt, setPrompt] = useState("");
  const ctxMenu = useOptionalContextMenu();
  const listRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const shouldAutoScrollRef = useRef(true);
  const prevScrollTopRef = useRef(0);
  const prevMessageCountRef = useRef(0);
  const isSmoothScrollingRef = useRef(false);
  const smoothTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const isComposingRef = useRef(false);
  const blockedSubmitUntilRef = useRef(0);

  const enabledModels = useMemo(() => getEnabledModels(settings), [settings]);
  const hasEnabledModel = enabledModels.length > 0;
  const showModelGuide = !hasEnabledModel && (settings !== null || sideChatModelWarning);

  const clearSmoothTracking = () => {
    isSmoothScrollingRef.current = false;
    if (smoothTimerRef.current) {
      clearTimeout(smoothTimerRef.current);
      smoothTimerRef.current = null;
    }
  };

  useEffect(() => {
    return () => {
      if (smoothTimerRef.current) {
        clearTimeout(smoothTimerRef.current);
        smoothTimerRef.current = null;
      }
    };
  }, []);

  // 抽屉非模态，但 Esc 应可收起；浮层（+/slash/@）若已消费 Esc 会 stopPropagation，模态弹窗打开时让位给弹窗。
  useEffect(() => {
    if (!sideChatOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (document.querySelector('[data-modal-backdrop="true"]')) return;
      if (e.key === "Escape") setModalOpen("sideChat", false);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [sideChatOpen, setModalOpen]);

  // 支线消息新增或流式增量更新时自动滚动到底部；用户主动上滑回看时不强行拉回。
  useEffect(() => {
    if (!sideChatOpen || sideChatMessages.length === 0) {
      shouldAutoScrollRef.current = true;
      prevScrollTopRef.current = 0;
      prevMessageCountRef.current = 0;
      clearSmoothTracking();
      return;
    }
    const prevCount = prevMessageCountRef.current;
    const hasNewMessage = sideChatMessages.length > prevCount;
    prevMessageCountRef.current = sideChatMessages.length;
    if (!shouldAutoScrollRef.current) return;

    const el = listRef.current;
    if (!el) return;
    const prefersReducedMotion =
      typeof window !== "undefined" &&
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const behavior: ScrollBehavior =
      hasNewMessage && !prefersReducedMotion ? "smooth" : "auto";
    const remaining = el.scrollHeight - el.clientHeight - el.scrollTop;

    if (behavior === "smooth" && remaining > NEAR_BOTTOM_THRESHOLD_PX && typeof el.scrollTo === "function") {
      clearSmoothTracking();
      isSmoothScrollingRef.current = true;
      smoothTimerRef.current = setTimeout(() => {
        isSmoothScrollingRef.current = false;
        smoothTimerRef.current = null;
      }, 450);
    } else {
      clearSmoothTracking();
    }

    if (typeof el.scrollTo === "function") {
      el.scrollTo({ top: el.scrollHeight, behavior });
    } else {
      el.scrollTop = el.scrollHeight;
    }
    prevScrollTopRef.current = el.scrollTop;
  }, [sideChatOpen, sideChatMessages, sideChatLoading]);

  if (!sideChatOpen) return null;

  const submitSidePrompt = () => {
    const q = prompt.trim();
    if (!q || sideChatLoading) return;
    if (!hasEnabledModel) {
      void sendSideChat(q);
      return;
    }
    shouldAutoScrollRef.current = true;
    setPrompt("");
    void sendSideChat(q);
  };

  return (
    <aside
      aria-label="Side Chat Drawer"
      onContextMenu={(e) => {
        if (!ctxMenu) return;
        const items = [
          ...(sideChatMessages.length > 0
            ? [
                {
                  id: "side-clear",
                  label: "清空侧边对话",
                  onSelect: () => {
                    clearSideChat();
                    inputRef.current?.focus();
                  }
                }
              ]
            : []),
          {
            id: "side-close",
            label: "收起侧边对话",
            shortcut: "Esc",
            onSelect: () => setModalOpen("sideChat", false)
          }
        ];
        ctxMenu.openContextMenu(e, items);
      }}
      className={`flex h-full ${compact ? "w-[280px]" : "w-[360px]"} shrink-0 flex-col`}
      style={{
        backgroundColor: "var(--bg-elevated)",
        borderLeft: "1px solid var(--border-subtle)",
        boxShadow: "var(--shadow-popover)"
      }}
    >
      <header
        data-tauri-drag-region
        className="flex h-11 shrink-0 items-center justify-between gap-2 px-3 select-none"
        style={{ borderBottom: "1px solid var(--border-subtle)" }}
      >
        <div
          className="flex min-w-0 items-center gap-2 text-xs font-semibold"
          title="Side Chat (Isolated · Ctrl+;)"
        >
          <MessageSquareDashed
            className="h-4 w-4 shrink-0"
            style={{ color: "var(--accent)" }}
            aria-hidden="true"
          />
          <span data-testid="side-chat-title" className="truncate">
            {compact ? "Side Chat" : "Side Chat (Isolated · Ctrl+;)"}
          </span>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          {sideChatMessages.length > 0 && (
            <button
              type="button"
              title="Clear side chat"
              aria-label="Clear side chat"
              onClick={() => {
                clearSideChat();
                inputRef.current?.focus();
              }}
              className="flex h-6 w-6 items-center justify-center rounded text-[var(--text-secondary)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            >
              <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
            </button>
          )}
          <button
            type="button"
            title="Close side chat (Esc)"
            aria-label="Close side chat"
            data-icon="panel-right-close"
            onClick={() => setModalOpen("sideChat", false)}
            className="flex h-6 w-6 items-center justify-center rounded text-[var(--text-secondary)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
          >
            <PanelRightClose className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
          {platformBridge?.isDesktop && (
            <>
              <span
                aria-hidden="true"
                className="mx-1 h-3.5 w-px"
                style={{ backgroundColor: "var(--border-subtle)" }}
              />
              <DesktopWindowControls platformBridge={platformBridge} />
            </>
          )}
        </div>
      </header>

      <div className="px-3.5 py-1.5 text-[11px]" style={{ color: "var(--text-muted)", backgroundColor: "var(--bg-sidebar)" }}>
        Inherits main thread context read-only without polluting main history.
      </div>

      <div
        ref={listRef}
        data-testid="side-chat-messages"
        onWheel={(e) => {
          if (e.deltaY < 0) {
            clearSmoothTracking();
            shouldAutoScrollRef.current = false;
          }
        }}
        onTouchMove={() => {
          clearSmoothTracking();
        }}
        onScroll={(e) => {
          const el = e.currentTarget;
          const distanceToBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
          if (distanceToBottom <= NEAR_BOTTOM_THRESHOLD_PX) {
            shouldAutoScrollRef.current = true;
            clearSmoothTracking();
          } else if (el.scrollTop < prevScrollTopRef.current - 2) {
            clearSmoothTracking();
            shouldAutoScrollRef.current = false;
          } else if (!isSmoothScrollingRef.current) {
            shouldAutoScrollRef.current = false;
          }
          prevScrollTopRef.current = el.scrollTop;
        }}
        className="slim-scroll flex-1 space-y-2.5 overflow-y-auto p-3.5 text-xs"
      >
        {sideChatMessages.length === 0 ? (
          <div className="py-12 text-center" style={{ color: "var(--text-muted)" }}>
            Ask a quick verification question without altering your main task thread.
          </div>
        ) : (
          sideChatMessages.map((m) => (
            <div
              key={m.id}
              onContextMenu={(e) => {
                if (!ctxMenu || !m.text) return;
                const selected = window.getSelection()?.toString().trim() ?? "";
                ctxMenu.openContextMenu(e, [
                  {
                    id: "side-msg-copy",
                    label: selected ? "复制选中内容" : "复制此条内容",
                    shortcut: "Ctrl+C",
                    onSelect: () => {
                      void copyTextToClipboard(selected || m.text, showToast);
                    }
                  },
                  {
                    id: "side-msg-quote",
                    label: "引用到主输入框",
                    onSelect: () => {
                      const target = selected || m.text;
                      insertIntoComposer(`> ${target.replace(/\n/g, "\n> ")}\n\n`, "append");
                      showToast("已引用到主输入框");
                    }
                  }
                ]);
              }}
              className={`rounded-xl px-3 py-2 leading-relaxed ${
                m.role === "user" ? "ml-6" : "mr-4 font-editorial"
              }`}
              style={{
                backgroundColor:
                  m.role === "user" ? "var(--bg-composer)" : "var(--bg-sidebar)",
                ...(m.role === "assistant"
                  ? { fontSize: "var(--sidechat-prose-font-size, 13.5px)" }
                  : {})
              }}
            >
              {m.role === "assistant" && m.text ? (
                <MarkdownContent content={m.text} compact />
              ) : (
                m.text || (sideChatLoading ? "Thinking..." : "")
              )}
            </div>
          ))
        )}
      </div>

      {showModelGuide && (
        <div
          role="status"
          aria-live="polite"
          className="mx-2.5 mb-2 flex items-center justify-between gap-2 rounded-xl px-3 py-2 text-xs"
          style={{
            backgroundColor: "var(--accent-soft)",
            border: "1px solid var(--accent)",
            color: "var(--text-primary)"
          }}
        >
          <span className="min-w-0 leading-snug">
            {authStatus === "authenticated" && executionMode === "cloud"
              ? "No enabled organization model assigned. Ask an admin to publish a model or inspect Settings."
              : "No enabled model configured. Add a provider and enable a model in Settings first."}
          </span>
          <button
            type="button"
            onClick={() => openSettings("providers")}
            className="shrink-0 rounded-lg px-2.5 py-1 font-medium text-white transition hover:opacity-90"
            style={{ backgroundColor: "var(--accent)" }}
          >
            Open Settings
          </button>
        </div>
      )}

      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (isComposingRef.current || Date.now() <= blockedSubmitUntilRef.current) return;
          submitSidePrompt();
        }}
        className="flex items-center gap-2 p-2.5"
        style={{ borderTop: "1px solid var(--border-subtle)" }}
      >
        <input
          ref={inputRef}
          type="text"
          aria-label="Ask side question"
          value={prompt}
          onChange={(e) => setPrompt(e.target.value)}
          onCompositionStart={() => {
            isComposingRef.current = true;
          }}
          onCompositionEnd={() => {
            isComposingRef.current = false;
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              const composing =
                e.nativeEvent.isComposing || isComposingRef.current || e.keyCode === 229;
              if (composing) {
                blockedSubmitUntilRef.current = Date.now() + 80;
                return;
              }
              e.preventDefault();
              blockedSubmitUntilRef.current = 0;
              submitSidePrompt();
            }
          }}
          onContextMenu={(e) => {
            if (!ctxMenu) return;
            ctxMenu.openContextMenu(
              e,
              buildEditableContextMenuItems(e.currentTarget, { onToast: showToast })
            );
          }}
          placeholder="Ask side question..."
          className="min-w-0 flex-1 rounded-xl px-3 py-1.5 text-xs outline-none placeholder:text-[var(--text-muted)]"
          style={{
            backgroundColor: "var(--bg-composer)",
            color: "var(--text-primary)"
          }}
        />
        <button
          type="submit"
          title="Send side question"
          aria-label="Send side question"
          disabled={!prompt.trim() || sideChatLoading}
          onClick={() => {
            blockedSubmitUntilRef.current = 0;
          }}
          className="rounded-full p-1.5 text-white disabled:opacity-40"
          style={{ backgroundColor: "var(--accent)" }}
        >
          <ArrowUp className="h-3.5 w-3.5" />
        </button>
      </form>
    </aside>
  );
};
