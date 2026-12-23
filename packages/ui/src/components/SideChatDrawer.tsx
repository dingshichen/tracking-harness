import React, { useEffect, useMemo, useRef, useState } from "react";
import { ArrowUp, Copy, CornerUpLeft, MessageSquareDashed, SlidersHorizontal, Trash2, X } from "lucide-react";
import { getEnabledModels } from "@tracking-harness/protocol";
import type { IPlatformBridge } from "../bridge/platform-bridge.js";
import { Button } from "../primitives/index.js";
import { useHarnessStore } from "../store/useHarnessStore.js";
import {
  buildEditableContextMenuItems,
  copyTextToClipboard,
  useOptionalContextMenu
} from "./ContextMenu.js";
import { DesktopWindowControls } from "./DesktopWindowControls.js";
import { LinkifiedText, MarkdownContent } from "./MarkdownContent.js";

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
    setModalOpen,
    openSettings,
    sendSideChat,
    clearSideChat,
    insertIntoComposer,
    showToast
  } = useHarnessStore();
  const [prompt, setPrompt] = useState("");
  const [confirmingClear, setConfirmingClear] = useState(false);
  const ctxMenu = useOptionalContextMenu();
  const listRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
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

  useEffect(() => {
    if (!sideChatOpen || sideChatMessages.length === 0) {
      setConfirmingClear(false);
    }
  }, [sideChatOpen, sideChatMessages.length]);

  useEffect(() => {
    if (compact && sideChatOpen && !showModelGuide) inputRef.current?.focus({ preventScroll: true });
  }, [compact, sideChatOpen, showModelGuide]);

  // 浮层和模态弹窗优先处理 Esc。
  useEffect(() => {
    if (!sideChatOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.isComposing || e.defaultPrevented) return;
      if (document.querySelector(
        '[data-modal-backdrop="true"], [data-context-menu-portal="true"], [data-floating-portal="true"]'
      )) return;
      setModalOpen("sideChat", false);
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

  const isModelBlocked = showModelGuide || !hasEnabledModel;

  const submitSidePrompt = () => {
    const q = prompt.trim();
    if (!q || sideChatLoading || isModelBlocked) return;
    shouldAutoScrollRef.current = true;
    setPrompt("");
    void sendSideChat(q);
  };

  return (
    <aside
      role={compact ? "dialog" : undefined}
      aria-modal={compact || undefined}
      aria-label="侧边对话抽屉"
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
      className={`flex h-full ${compact ? "fixed inset-y-0 right-0 z-50 w-[280px] max-w-full" : "w-[360px]"} shrink-0 flex-col bg-elevated border-l border-subtle shadow-popover`}
    >
      <header
        data-tauri-drag-region
        className="flex h-11 shrink-0 items-center justify-between gap-2 px-3 select-none border-b border-subtle"
      >
        <div
          className="flex min-w-0 items-center gap-2 text-xs font-semibold"
        >
          <MessageSquareDashed
            className="h-4 w-4 shrink-0 text-accent"
            aria-hidden="true"
          />
          <span data-testid="side-chat-title" className="truncate">
            侧边对话
          </span>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          {sideChatMessages.length > 0 &&
            (confirmingClear ? (
              <div
                data-testid="side-chat-clear-confirm-bar"
                className="flex items-center gap-1"
              >
                <Button
                  variant="dangerSolid"
                  size="xs"
                  data-testid="side-chat-confirm-clear-btn"
                  onClick={() => {
                    clearSideChat();
                    setConfirmingClear(false);
                    inputRef.current?.focus();
                  }}
                  className="px-2 py-0.5 text-[11px]"
                >
                  确认清空
                </Button>
                <Button
                  variant="ghost"
                  size="xs"
                  data-testid="side-chat-cancel-clear-btn"
                  onClick={() => setConfirmingClear(false)}
                  className="px-1.5 py-0.5 text-[11px] text-fg-secondary hover:text-fg"
                >
                  取消
                </Button>
              </div>
            ) : (
              <Button
                variant="ghost"
                size="iconXs"
                data-testid="side-chat-clear-btn"
                title="清空侧边对话"
                aria-label="清空侧边对话"
                onClick={() => setConfirmingClear(true)}
                className="h-6 w-6 rounded text-fg-secondary hover:bg-hover hover:text-danger"
              >
                <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
              </Button>
            ))}
          <Button
            variant="ghost"
            size="iconXs"
            title="收起侧边对话"
            aria-label="收起侧边对话"
            data-icon="close"
            onClick={() => setModalOpen("sideChat", false)}
            className="h-6 w-6 rounded"
          >
            <X className="h-3.5 w-3.5" aria-hidden="true" />
          </Button>
          {platformBridge?.isDesktop && (
            <DesktopWindowControls
              platformBridge={platformBridge}
              className="ml-2 border-l border-strong pl-2"
            />
          )}
        </div>
      </header>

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
          <div
            data-testid="side-chat-empty-state"
            className="flex h-full flex-col items-center justify-center px-4 text-center text-xs text-fg-muted"
          >
            <MessageSquareDashed className="mb-2 h-5 w-5 opacity-60" aria-hidden="true" />
            <span>临时追问或查证，不会污染主对话</span>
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
              className={
                m.role === "user"
                  ? "ml-6 rounded-xl border border-subtle bg-composer px-3 py-2 leading-relaxed"
                  : "group/side-msg py-1 font-editorial text-sidechat-prose leading-relaxed"
              }
            >
              {m.role === "assistant" && m.text ? (
                <>
                  <MarkdownContent content={m.text} compact />
                  <div className="mt-1.5 flex items-center gap-1 font-sans text-[11px] text-fg-muted">
                    <button
                      type="button"
                      data-testid="side-msg-copy-btn"
                      aria-label="复制此条内容"
                      onClick={() => void copyTextToClipboard(m.text, showToast)}
                      className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 transition hover:bg-hover hover:text-fg"
                    >
                      <Copy className="h-3 w-3" aria-hidden="true" />
                      <span>复制</span>
                    </button>
                    <button
                      type="button"
                      data-testid="side-msg-quote-btn"
                      aria-label="引用到主输入框"
                      onClick={() => {
                        insertIntoComposer(`> ${m.text.replace(/\n/g, "\n> ")}\n\n`, "append");
                        showToast("已引用到主输入框");
                      }}
                      className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 transition hover:bg-hover hover:text-fg"
                    >
                      <CornerUpLeft className="h-3 w-3" aria-hidden="true" />
                      <span>引用到主输入框</span>
                    </button>
                  </div>
                </>
              ) : (
                <LinkifiedText text={m.text || (sideChatLoading ? "思考中..." : "")} />
              )}
            </div>
          ))
        )}
      </div>

      {showModelGuide && (
        <div
          role="status"
          aria-live="polite"
          data-testid="side-chat-model-guide"
          className="mx-2.5 mb-2 flex items-center justify-between gap-2.5 rounded-xl border border-strong bg-sidebar px-3 py-2 text-xs text-fg"
        >
          <span className="flex min-w-0 items-center gap-2 leading-snug">
            <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-lg bg-accent-soft text-accent">
              <SlidersHorizontal className="h-3.5 w-3.5" aria-hidden="true" />
            </span>
            <span className="truncate font-medium">暂未配置可用模型</span>
          </span>
          <Button
            variant="primary"
            size="xs"
            data-testid="side-chat-configure-model-btn"
            aria-label="前往设置配置模型"
            onClick={() => openSettings("providers")}
            className="shrink-0 px-2.5 text-xs"
          >
            配置模型
          </Button>
        </div>
      )}

      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (isComposingRef.current || Date.now() <= blockedSubmitUntilRef.current) return;
          submitSidePrompt();
        }}
        className="flex items-end gap-2 p-2.5 border-t border-subtle"
      >
        <textarea
          ref={inputRef}
          rows={1}
          aria-label="输入侧边追问"
          disabled={showModelGuide}
          value={prompt}
          onChange={(e) => setPrompt(e.target.value)}
          onCompositionStart={() => {
            isComposingRef.current = true;
          }}
          onCompositionEnd={() => {
            isComposingRef.current = false;
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey) {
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
          placeholder={showModelGuide ? "请先配置可用模型后再提问" : "输入侧边追问..."}
          className="slim-scroll max-h-32 min-w-0 flex-1 resize-none rounded-xl border border-subtle bg-composer px-3 py-1.5 text-xs leading-relaxed text-fg outline-none placeholder:text-fg-muted focus:border-accent disabled:cursor-not-allowed disabled:opacity-60"
        />
        <Button
          type="submit"
          variant="primary"
          size="icon"
          pill
          title={showModelGuide ? "请先配置可用模型" : "发送侧边追问"}
          aria-label="发送侧边追问"
          disabled={isModelBlocked || !prompt.trim() || sideChatLoading}
          onClick={() => {
            blockedSubmitUntilRef.current = 0;
          }}
          className="disabled:opacity-40"
        >
          <ArrowUp className="h-3.5 w-3.5" />
        </Button>
      </form>
    </aside>
  );
};
