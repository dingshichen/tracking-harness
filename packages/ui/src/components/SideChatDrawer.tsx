import React, { useEffect, useMemo, useRef, useState } from "react";
import { ArrowUp, MessageSquareDashed, PanelRightClose, Trash2 } from "lucide-react";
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

  useEffect(() => {
    if (compact && sideChatOpen) inputRef.current?.focus({ preventScroll: true });
  }, [compact, sideChatOpen]);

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
          {sideChatMessages.length > 0 && (
            <Button
              variant="ghost"
              size="iconXs"
              title="清空侧边对话"
              aria-label="清空侧边对话"
              onClick={() => {
                clearSideChat();
                inputRef.current?.focus();
              }}
              className="h-6 w-6 rounded"
            >
              <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
            </Button>
          )}
          <Button
            variant="ghost"
            size="iconXs"
            title="收起侧边对话"
            aria-label="收起侧边对话"
            data-icon="panel-right-close"
            onClick={() => setModalOpen("sideChat", false)}
            className="h-6 w-6 rounded"
          >
            <PanelRightClose className="h-3.5 w-3.5" aria-hidden="true" />
          </Button>
          {platformBridge?.isDesktop && (
            <>
              <span
                aria-hidden="true"
                className="mx-1 h-3.5 w-px bg-subtle"
              />
              <DesktopWindowControls platformBridge={platformBridge} />
            </>
          )}
        </div>
      </header>

      <div className="px-3.5 py-1.5 text-[11px] text-fg-muted bg-sidebar">
        只读继承主线程上下文，追问内容不会写入主对话历史。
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
          <div className="py-12 text-center text-fg-muted">
            随时发起临时查证或追问，不会干扰当前主任务线程。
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
                m.role === "user" ? "ml-6 bg-composer" : "mr-4 bg-sidebar font-editorial text-sidechat-prose"
              }`}
            >
              {m.role === "assistant" && m.text ? (
                <MarkdownContent content={m.text} compact />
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
          className="mx-2.5 mb-2 flex items-center justify-between gap-2 rounded-xl px-3 py-2 text-xs bg-accent-soft border border-accent text-fg"
        >
          <span className="min-w-0 leading-snug">
            {authStatus === "authenticated" && executionMode === "cloud"
              ? "当前暂未分配可用的组织模型，请联系管理员发布模型或打开设置查看。"
              : "暂未配置已启用的模型，请先在设置中添加供应商并启用模型。"}
          </span>
          <Button
            variant="primary"
            size="xs"
            onClick={() => openSettings("providers")}
            className="shrink-0 px-2.5 text-xs"
          >
            打开设置
          </Button>
        </div>
      )}

      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (isComposingRef.current || Date.now() <= blockedSubmitUntilRef.current) return;
          submitSidePrompt();
        }}
        className="flex items-center gap-2 p-2.5 border-t border-subtle"
      >
        <input
          ref={inputRef}
          type="text"
          aria-label="输入侧边追问"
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
          placeholder="输入侧边追问..."
          className="min-w-0 flex-1 rounded-xl px-3 py-1.5 text-xs outline-none placeholder:text-fg-muted bg-composer text-fg"
        />
        <Button
          type="submit"
          variant="primary"
          size="icon"
          pill
          title="发送侧边追问"
          aria-label="发送侧边追问"
          disabled={!prompt.trim() || sideChatLoading}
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
