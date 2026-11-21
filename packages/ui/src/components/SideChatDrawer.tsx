import React, { useEffect, useState } from "react";
import { ArrowUp, MessageSquareDashed, X } from "lucide-react";
import type { IPlatformBridge } from "../bridge/platform-bridge.js";
import { useHarnessStore } from "../store/useHarnessStore.js";
import {
  buildEditableContextMenuItems,
  copyTextToClipboard,
  useOptionalContextMenu
} from "./ContextMenu.js";
import { DesktopWindowControls } from "./DesktopWindowControls.js";
import { MarkdownContent } from "./MarkdownContent.js";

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
    setModalOpen,
    sendSideChat,
    insertIntoComposer,
    showToast
  } = useHarnessStore();
  const [prompt, setPrompt] = useState("");
  const ctxMenu = useOptionalContextMenu();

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

  if (!sideChatOpen) return null;

  return (
    <aside
      aria-label="Side Chat Drawer"
      onContextMenu={(e) => {
        if (!ctxMenu) return;
        ctxMenu.openContextMenu(e, [
          {
            id: "side-close",
            label: "收起侧边对话",
            shortcut: "Esc",
            onSelect: () => setModalOpen("sideChat", false)
          }
        ]);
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
        <div className="flex min-w-0 items-center gap-2 text-xs font-semibold">
          <MessageSquareDashed className="h-4 w-4 shrink-0" style={{ color: "var(--accent)" }} />
          <span className="truncate">Side Chat (Isolated · Ctrl+;)</span>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          <button
            type="button"
            title="Close side chat"
            aria-label="Close side chat"
            onClick={() => setModalOpen("sideChat", false)}
            className="flex h-6 w-6 items-center justify-center rounded text-[var(--text-secondary)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
          >
            <X className="h-3.5 w-3.5" />
          </button>
          {platformBridge?.isDesktop && (
            <>
              <span
                aria-hidden="true"
                className="mx-0.5 h-3.5 w-px"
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

      <div className="slim-scroll flex-1 space-y-2.5 overflow-y-auto p-3.5 text-xs">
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
                m.role === "user" ? "ml-6" : "mr-4 font-editorial text-[13.5px]"
              }`}
              style={{
                backgroundColor:
                  m.role === "user" ? "var(--bg-composer)" : "var(--bg-sidebar)"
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

      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (!prompt.trim() || sideChatLoading) return;
          const q = prompt.trim();
          setPrompt("");
          void sendSideChat(q);
        }}
        className="flex items-center gap-2 p-2.5"
        style={{ borderTop: "1px solid var(--border-subtle)" }}
      >
        <input
          type="text"
          value={prompt}
          onChange={(e) => setPrompt(e.target.value)}
          onContextMenu={(e) => {
            if (!ctxMenu) return;
            ctxMenu.openContextMenu(
              e,
              buildEditableContextMenuItems(e.currentTarget, { onToast: showToast })
            );
          }}
          placeholder="Ask side question..."
          className="min-w-0 flex-1 rounded-xl px-3 py-1.5 text-xs outline-none"
          style={{ backgroundColor: "var(--bg-composer)" }}
        />
        <button
          type="submit"
          title="Send side question"
          aria-label="Send side question"
          disabled={!prompt.trim() || sideChatLoading}
          className="rounded-full p-1.5 text-white disabled:opacity-40"
          style={{ backgroundColor: "var(--accent)" }}
        >
          <ArrowUp className="h-3.5 w-3.5" />
        </button>
      </form>
    </aside>
  );
};
