import React, { useEffect, useState } from "react";
import { ArrowUp, MessageSquareDashed, X } from "lucide-react";
import { useHarnessStore } from "../store/useHarnessStore.js";
import { MarkdownContent } from "./MarkdownContent.js";

export const SideChatDrawer: React.FC = () => {
  const {
    sideChatOpen,
    sideChatMessages,
    sideChatLoading,
    setModalOpen,
    sendSideChat
  } = useHarnessStore();
  const [prompt, setPrompt] = useState("");

  // 抽屉非模态，但 Esc 应可收起；浮层（+/slash/@）若已消费 Esc 会 stopPropagation，不会走到这里。
  useEffect(() => {
    if (!sideChatOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setModalOpen("sideChat", false);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [sideChatOpen, setModalOpen]);

  if (!sideChatOpen) return null;

  return (
    <aside
      aria-label="Side Chat Drawer"
      className="fixed bottom-4 right-4 z-40 flex h-[480px] w-[360px] flex-col rounded-2xl"
      style={{
        backgroundColor: "var(--bg-elevated)",
        border: "1px solid var(--border-strong)",
        boxShadow: "var(--shadow-popover)"
      }}
    >
      <header
        className="flex items-center justify-between px-3.5 py-2.5"
        style={{ borderBottom: "1px solid var(--border-subtle)" }}
      >
        <div className="flex items-center gap-2 text-xs font-semibold">
          <MessageSquareDashed className="h-4 w-4" style={{ color: "var(--accent)" }} />
          <span>Side Chat (Isolated · Ctrl+;)</span>
        </div>
        <button
          type="button"
          onClick={() => setModalOpen("sideChat", false)}
          className="rounded p-1 hover:bg-[var(--bg-hover)]"
        >
          <X className="h-3.5 w-3.5" />
        </button>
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
          placeholder="Ask side question..."
          className="flex-1 rounded-xl px-3 py-1.5 text-xs outline-none"
          style={{ backgroundColor: "var(--bg-composer)" }}
        />
        <button
          type="submit"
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
