import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  ThreadPrimitive
} from "@assistant-ui/react";
import {
  AlertTriangle,
  Loader2,
  Play,
  RotateCcw,
  Search,
  X
} from "lucide-react";
import type {
  AttachmentRef
} from "@tracking-harness/protocol";
import type {
  IPlatformBridge
} from "../bridge/platform-bridge.js";
import {
  isBotOrGroupSession,
  resolveActiveSession,
  useHarnessStore
} from "../store/useHarnessStore.js";
import {
  BotAttentionCards
} from "./AttentionCard.js";
import {
  copyTextToClipboard,
  useOptionalContextMenu
} from "./ContextMenu.js";
import {
  Button,
  ChatThreadSkeleton,
  SKELETON_SHOW_DELAY_MS,
  useDelayedVisible
} from "../primitives/index.js";
import {
  formatCompactTokens
} from "../utils/context-metrics.js";
import {
  type MessageActionDialogState,
  type MessageActionsContextValue,
  MessageActionsContext,
  summarizeAffectedFiles
} from "./chat-thread/chat-thread-helpers.js";
import {
  MessageActionConfirmDialog
} from "./chat-thread/MessageActionConfirmDialog.js";
import {
  UserMessageRow
} from "./chat-thread/UserMessageRow.js";
import {
  AssistantMessageRow
} from "./chat-thread/AssistantMessageRow.js";
import {
  PendingInterruptCard
} from "./chat-thread/PendingInterruptCard.js";
import {
  BotActivityStatusBar,
  SessionErrorCard,
  McpRuntimeWarningCard
} from "./chat-thread/ThreadStatusBanners.js";
import {
  EmptySessionWelcome
} from "./chat-thread/EmptySessionWelcome.js";

export { ToolCallCapsule, type ToolCallCapsuleProps } from "./chat-thread/ToolCallCapsule.js";
export { InlineTodoCard, type InlineTodoCardProps } from "./chat-thread/InlineTodoCard.js";
export { PendingInterruptCard } from "./chat-thread/PendingInterruptCard.js";
export {
  BotActivityStatusBar,
  SessionErrorCard,
  McpRuntimeWarningCard
} from "./chat-thread/ThreadStatusBanners.js";

export const ChatThread: React.FC<{ platformBridge: IPlatformBridge }> = ({
  platformBridge
}) => {
  const messages = useHarnessStore((s) => s.messages);
  const activeSessionId = useHarnessStore((s) => s.activeSessionId);
  const activeSessionSpaceStatus = useHarnessStore((s) => s.activeSessionSpaceStatus);
  const activeSessionSnapshotUnavailable = useHarnessStore((s) => s.activeSessionSnapshotUnavailable);
  const wakingSessionSpace = useHarnessStore((s) => s.wakingSessionSpace);
  const wakeActiveSessionSpace = useHarnessStore((s) => s.wakeActiveSessionSpace);
  const isImSession = useHarnessStore((s) => isBotOrGroupSession(resolveActiveSession(s)));
  const sessionsLoading = useHarnessStore((s) => s.sessionsLoading);
  const sessionsCount = useHarnessStore((s) => s.sessions.length);
  const loadingSessionId = useHarnessStore((s) => s.loadingSessionId);
  const sessionLoadError = useHarnessStore((s) => s.sessionLoadError);
  const selectSession = useHarnessStore((s) => s.selectSession);
  const clearSessionLoadError = useHarnessStore((s) => s.clearSessionLoadError);
  const pendingSearchTarget = useHarnessStore((s) => s.pendingSearchTarget);
  const activeSearchHighlightQuery = useHarnessStore((s) => s.activeSearchHighlightQuery);
  const clearSearchHighlight = useHarnessStore((s) => s.clearSearchHighlight);
  const suppressViewportAutoScroll = useHarnessStore((s) => s.suppressViewportAutoScroll);
  const clearPendingSearchTarget = useHarnessStore((s) => s.clearPendingSearchTarget);
  const highlightMessageTemporarily = useHarnessStore((s) => s.highlightMessageTemporarily);
  const compactions = useHarnessStore((s) => s.compactions);
  const createNewSession = useHarnessStore((s) => s.createNewSession);
  const setModalOpen = useHarnessStore((s) => s.setModalOpen);
  const sideChatOpen = useHarnessStore((s) => s.sideChatOpen);
  const cycleViewDensity = useHarnessStore((s) => s.cycleViewDensity);
  const togglePanel = useHarnessStore((s) => s.togglePanel);
  const editAndResendMessage = useHarnessStore((s) => s.editAndResendMessage);
  const regenerateMessage = useHarnessStore((s) => s.regenerateMessage);
  const forkSession = useHarnessStore((s) => s.forkSession);
  const ctxMenu = useOptionalContextMenu();
  const threadRootRef = useRef<HTMLDivElement>(null);
  const viewportRef = useRef<HTMLDivElement>(null);
  const [actionDialog, setActionDialog] = useState<MessageActionDialogState | null>(null);
  const isEmptyThread = messages.length === 0;
  const isLoadingListCold = Boolean(
    sessionsLoading && sessionsCount === 0 && activeSessionId === null && messages.length === 0
  );
  const isLoadingSessionDetail = Boolean(
    isLoadingListCold ||
      (loadingSessionId && (loadingSessionId !== activeSessionId || messages.length === 0))
  );
  const showThreadSkeleton = useDelayedVisible(isLoadingSessionDetail, SKELETON_SHOW_DELAY_MS);
  const showSessionLoadError = Boolean(
    sessionLoadError &&
      !isLoadingSessionDetail &&
      (sessionLoadError.sessionId !== activeSessionId || messages.length === 0)
  );
  const showDormantNoSnapshotCard = Boolean(
    isEmptyThread &&
      activeSessionId &&
      !isImSession &&
      activeSessionSnapshotUnavailable &&
      (activeSessionSpaceStatus === "stopped" || activeSessionSpaceStatus === "error")
  );
  const allowViewportAutoScroll =
    !isEmptyThread &&
    !isLoadingSessionDetail &&
    !showSessionLoadError &&
    !suppressViewportAutoScroll &&
    !(pendingSearchTarget && pendingSearchTarget.sessionId === activeSessionId);

  useEffect(() => {
    setActionDialog(null);
  }, [activeSessionId]);

  // 空会话、加载态或错误态重置滚动位到顶部，防止残留滚动位裁切视图
  useLayoutEffect(() => {
    if (!isEmptyThread && !isLoadingSessionDetail && !showSessionLoadError) return;
    const resetTop = () => {
      if (viewportRef.current) {
        viewportRef.current.scrollTop = 0;
      }
    };
    resetTop();
    if (typeof requestAnimationFrame !== "function") return;
    const rafId = requestAnimationFrame(resetTop);
    return () => cancelAnimationFrame(rafId);
  }, [isEmptyThread, isLoadingSessionDetail, showSessionLoadError, activeSessionId, loadingSessionId]);

  const openEditConfirm = useCallback(
    ({
      userMessageId,
      content,
      attachments,
      onConfirmedSuccess
    }: {
      userMessageId: string;
      content: string;
      attachments?: AttachmentRef[];
      onConfirmedSuccess?: () => void;
    }) => {
      const state = useHarnessStore.getState();
      if (isBotOrGroupSession(resolveActiveSession(state))) return;
      const currentMessages = state.messages;
      const startIdx = currentMessages.findIndex((m) => m.id === userMessageId);
      const slice = startIdx >= 0 ? currentMessages.slice(startIdx) : [];
      const affectedFiles = summarizeAffectedFiles(slice);
      const affectedTurnCount = Math.max(
        1,
        slice.filter((m) => m.role === "user").length
      );
      const hasLaterTurns = slice.slice(1).some((m) => m.role === "user");

      if (affectedFiles.length === 0 && !hasLaterTurns) {
        onConfirmedSuccess?.();
        void editAndResendMessage({
          messageId: userMessageId,
          content,
          attachments,
          restoreFiles: false
        });
        return;
      }

      setActionDialog({
        kind: "edit",
        title: "确认编辑并重发消息",
        description: `将使用新内容替换该条消息并重新运行助手回复，涉及的 ${affectedTurnCount} 个回合结果将被更新。`,
        confirmLabel: "确认编辑并重发",
        messageId: userMessageId,
        userMessageId,
        editedContent: content,
        attachments,
        affectedTurnCount,
        affectedFiles,
        onConfirmedSuccess
      });
    },
    [editAndResendMessage]
  );

  const openRegenerateConfirm = useCallback(
    ({ messageId, userMessageId }: { messageId: string; userMessageId: string }) => {
      const state = useHarnessStore.getState();
      if (isBotOrGroupSession(resolveActiveSession(state))) return;
      const currentMessages = state.messages;
      const startIdx = currentMessages.findIndex((m) => m.id === userMessageId);
      const slice = startIdx >= 0 ? currentMessages.slice(startIdx) : [];
      const affectedFiles = summarizeAffectedFiles(slice);
      const affectedTurnCount = Math.max(
        1,
        slice.filter((m) => m.role === "user").length
      );
      const hasLaterTurns = slice.slice(1).some((m) => m.role === "user");

      if (affectedFiles.length === 0 && !hasLaterTurns) {
        void regenerateMessage({
          messageId,
          userMessageId,
          restoreFiles: false
        });
        return;
      }

      setActionDialog({
        kind: "regenerate",
        title: "确认重新生成回复",
        description:
          hasLaterTurns
            ? `将舍弃后续 ${affectedTurnCount} 个回合记录并重新生成此条助手回复。`
            : "将重新生成本回合助手回复；由于本回合包含工作区文件修改，请确认是否同步还原文件。",
        confirmLabel: "确认重新生成",
        messageId,
        userMessageId,
        affectedTurnCount,
        affectedFiles
      });
    },
    [regenerateMessage]
  );

  const openRewindConfirm = useCallback(
    ({
      checkpointId,
      beforeMessageId,
      title
    }: {
      checkpointId?: string;
      beforeMessageId?: string;
      title?: string;
    }) => {
      const state = useHarnessStore.getState();
      if (isBotOrGroupSession(resolveActiveSession(state))) return;
      const currentMessages = state.messages;
      let startIdx = -1;
      if (beforeMessageId) {
        startIdx = currentMessages.findIndex((m) => m.id === beforeMessageId);
      } else if (checkpointId) {
        const cp = state.checkpoints.find((item) => item.checkpointId === checkpointId);
        const targetAssistantId = cp?.assistantMessageId;
        if (targetAssistantId) {
          const astIdx = currentMessages.findIndex((m) => m.id === targetAssistantId);
          if (astIdx >= 0) {
            startIdx = astIdx + 1;
          }
        }
        if (startIdx < 0) {
          const cpMsgIdx = currentMessages.findIndex((m) => m.checkpointId === checkpointId);
          if (cpMsgIdx >= 0) {
            startIdx = cpMsgIdx + 1;
          }
        }
      }
      const slice = startIdx >= 0 ? currentMessages.slice(startIdx) : [];
      const affectedFiles = summarizeAffectedFiles(slice);
      const affectedTurnCount = slice.filter((m) => m.role === "user").length;

      setActionDialog({
        kind: "rewind",
        title: title ?? "确认回退到指定检查点",
        description: checkpointId
          ? `将把会话状态与对话历史回退到检查点（保留该检查点之前的回合，移除后续 ${affectedTurnCount} 个回合）。`
          : `将撤回目标消息及其后的 ${Math.max(1, affectedTurnCount)} 个回合记录，恢复至该消息发送前的检查点状态。`,
        confirmLabel: "确认回退",
        messageId: beforeMessageId ?? checkpointId ?? "",
        checkpointId,
        beforeMessageId,
        affectedTurnCount: Math.max(affectedTurnCount, slice.length > 0 ? 1 : 0),
        affectedFiles
      });
    },
    []
  );

  const forkFromMessage = useCallback(
    (input: { messageId?: string; userMessageId?: string; checkpointId?: string }) => {
      if (isBotOrGroupSession(resolveActiveSession(useHarnessStore.getState()))) return;
      void forkSession(input);
    },
    [forkSession]
  );

  const threadAuthStatus = useHarnessStore((s) => s.authStatus);
  const threadExecutionMode = useHarnessStore((s) => s.executionMode);
  const threadEnvironment = useHarnessStore((s) => s.environment);
  const canFork = !(
    isImSession ||
    threadEnvironment?.mode === "sandbox" ||
    (threadAuthStatus === "authenticated" && threadExecutionMode === "cloud")
  );
  const locateMessageElementInContainer = useCallback(
    (container: ParentNode, targetMsgId?: string, toolCallId?: string): Element | null => {
      if (toolCallId) {
        const tcEl = Array.from(container.querySelectorAll("[data-tool-call-id]")).find(
          (node) => node.getAttribute("data-tool-call-id") === toolCallId
        );
        if (tcEl) return tcEl;
      }
      if (targetMsgId) {
        return (
          Array.from(
            container.querySelectorAll("[data-message-id], [data-user-message-id]")
          ).find(
            (node) =>
              node.getAttribute("data-message-id") === targetMsgId ||
              node.getAttribute("data-user-message-id") === targetMsgId
          ) ?? null
        );
      }
      return null;
    },
    []
  );
  const jumpToMessage = useCallback(
    (targetMsgId: string) => {
      if (!targetMsgId) return;
      highlightMessageTemporarily(targetMsgId);
      const container = threadRootRef.current ?? document;
      const el = locateMessageElementInContainer(container, targetMsgId);
      if (el instanceof HTMLElement) {
        el.scrollIntoView?.({ behavior: "smooth", block: "center" });
      }
    },
    [highlightMessageTemporarily, locateMessageElementInContainer]
  );
  const messageActionsValue = useMemo<MessageActionsContextValue>(
    () => ({
      openEditConfirm,
      openRegenerateConfirm,
      openRewindConfirm,
      forkFromMessage,
      jumpToMessage,
      canFork
    }),
    [canFork, forkFromMessage, jumpToMessage, openEditConfirm, openRegenerateConfirm, openRewindConfirm]
  );

  useEffect(() => {
    if (
      !pendingSearchTarget ||
      pendingSearchTarget.sessionId !== activeSessionId ||
      isLoadingSessionDetail
    ) {
      return;
    }

    let targetMsgId = pendingSearchTarget.messageId;
    if (!targetMsgId && pendingSearchTarget.toolCallId) {
      targetMsgId = messages.find((m) =>
        m.toolCalls.some((tc) => tc.toolCallId === pendingSearchTarget.toolCallId)
      )?.id;
    }
    if (!targetMsgId && pendingSearchTarget.artifactId) {
      targetMsgId = messages.find((m) =>
        m.artifacts.some((art) => art.artifactId === pendingSearchTarget.artifactId)
      )?.id;
    }

    if (!targetMsgId && !pendingSearchTarget.toolCallId) {
      clearPendingSearchTarget();
      return;
    }

    const container = threadRootRef.current ?? document;
    const locateAndHighlight = (): boolean => {
      const el = locateMessageElementInContainer(
        container,
        targetMsgId,
        pendingSearchTarget.toolCallId
      );
      if (!(el instanceof HTMLElement)) {
        return false;
      }
      if (targetMsgId) {
        highlightMessageTemporarily(targetMsgId);
      }
      clearPendingSearchTarget();
      el.scrollIntoView?.({ behavior: "auto", block: "center" });
      return true;
    };

    if (locateAndHighlight()) {
      return;
    }

    if (typeof requestAnimationFrame !== "function") {
      if (targetMsgId) {
        highlightMessageTemporarily(targetMsgId);
      }
      clearPendingSearchTarget();
      return;
    }

    let cancelled = false;
    let rafId: number | null = null;
    let attempts = 0;
    const retryLocate = () => {
      if (cancelled) return;
      if (locateAndHighlight()) return;
      attempts += 1;
      if (attempts >= 18) {
        if (targetMsgId) {
          highlightMessageTemporarily(targetMsgId);
        }
        clearPendingSearchTarget();
        return;
      }
      rafId = requestAnimationFrame(retryLocate);
    };
    rafId = requestAnimationFrame(retryLocate);

    return () => {
      cancelled = true;
      if (rafId !== null && typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(rafId);
      }
    };
  }, [
    activeSessionId,
    clearPendingSearchTarget,
    highlightMessageTemporarily,
    isLoadingSessionDetail,
    locateMessageElementInContainer,
    messages,
    pendingSearchTarget
  ]);

  return (
    <MessageActionsContext.Provider value={messageActionsValue}>
    <div ref={threadRootRef} className="h-full min-h-0">
    <ThreadPrimitive.Root
      onContextMenu={(e) => {
        if (!ctxMenu) return;
        const selected = window.getSelection()?.toString().trim() ?? "";
        if (selected) {
          ctxMenu.openContextMenu(e, [
            {
              id: "thread-copy-sel",
              label: "复制选中内容",
              shortcut: "Ctrl+C",
              onSelect: () => {
                void copyTextToClipboard(selected, useHarnessStore.getState().showToast);
              }
            },
            ...(isImSession
              ? []
              : [
                  {
                    id: "thread-quote-sel",
                    label: "引用到输入框",
                    onSelect: () => {
                      useHarnessStore
                        .getState()
                        .insertIntoComposer(`> ${selected.replace(/\n/g, "\n> ")}\n\n`, "append");
                    }
                  }
                ])
          ]);
          return;
        }
        ctxMenu.openContextMenu(e, [
          {
            id: "thread-new-chat",
            label: "新建对话",
            onSelect: () => {
              void createNewSession();
            }
          },
          ...(isImSession
            ? []
            : [
                {
                  id: "thread-sidechat",
                  label: sideChatOpen ? "收起侧边对话" : "打开侧边对话",
                  shortcut: "Ctrl+;",
                  onSelect: () => setModalOpen("sideChat", !sideChatOpen)
                },
                {
                  id: "thread-density",
                  label: "切换视图密度",
                  shortcut: "Ctrl+O",
                  onSelect: cycleViewDensity
                },
                {
                  id: "thread-terminal",
                  label: "切换内置终端",
                  shortcut: "Ctrl+`",
                  onSelect: () => togglePanel("terminal")
                }
              ])
        ]);
      }}
      className="flex h-full flex-col overflow-hidden"
    >
      {activeSearchHighlightQuery && (
        <div
          role="status"
          data-testid="search-highlight-bar"
          className="flex shrink-0 items-center justify-between gap-2 border-b border-subtle bg-sidebar px-4 py-1.5 text-xs text-fg-secondary"
        >
          <div className="flex min-w-0 items-center gap-1.5">
            <Search className="h-3.5 w-3.5 shrink-0 text-accent" aria-hidden="true" />
            <span className="truncate">
              正在高亮搜索词：
              <strong className="font-medium text-fg">「{activeSearchHighlightQuery}」</strong>
            </span>
          </div>
          <button
            type="button"
            data-testid="clear-search-highlight-btn"
            onClick={clearSearchHighlight}
            className="inline-flex shrink-0 items-center gap-1 rounded-md border border-subtle bg-elevated px-2 py-0.5 text-[11px] font-medium text-fg-secondary transition hover:bg-hover hover:text-fg"
          >
            <X className="h-3 w-3" aria-hidden="true" />
            <span>关闭高亮</span>
          </button>
        </div>
      )}
      <ThreadPrimitive.Viewport
        ref={viewportRef}
        autoScroll={allowViewportAutoScroll}
        scrollToBottomOnInitialize={allowViewportAutoScroll}
        scrollToBottomOnThreadSwitch={allowViewportAutoScroll}
        className="slim-scroll flex-1 overflow-y-auto px-6 py-6"
      >
        {isLoadingSessionDetail ? (
          showThreadSkeleton ? (
            <ChatThreadSkeleton variant={isLoadingListCold && !loadingSessionId ? "cold" : "thread"} />
          ) : (
            <div
              role="status"
              aria-busy="true"
              aria-label="加载中"
              data-testid="chat-thread-loading-pending"
              className="mx-auto min-h-full w-full max-w-[740px]"
            >
              <span className="sr-only">加载中</span>
            </div>
          )
        ) : showSessionLoadError && sessionLoadError ? (
          <div className="mx-auto flex min-h-full w-full max-w-[740px] flex-col items-center justify-center py-12">
            <div
              role="alert"
              data-testid="chat-session-load-error"
              className="w-full max-w-md rounded-2xl border border-subtle bg-elevated px-5 py-4 text-left"
            >
              <div className="flex items-start gap-2.5">
                <AlertTriangle
                  className="mt-0.5 h-4 w-4 shrink-0 text-status-danger-fg"
                  aria-hidden="true"
                />
                <div className="min-w-0 flex-1">
                  <div className="text-sm font-medium text-fg">无法加载该会话</div>
                  <div className="mt-1 break-words text-xs text-fg-secondary">
                    {sessionLoadError.message}
                  </div>
                </div>
              </div>
              <div className="mt-3.5 flex items-center justify-end gap-2">
                {activeSessionId && (
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    onClick={() => clearSessionLoadError()}
                  >
                    返回
                  </Button>
                )}
                <Button
                  type="button"
                  variant="primary"
                  size="sm"
                  data-testid="chat-session-load-retry-btn"
                  onClick={() => void selectSession(sessionLoadError.sessionId, false)}
                >
                  <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>重试</span>
                </Button>
              </div>
            </div>
          </div>
        ) : showDormantNoSnapshotCard ? (
          <div className="mx-auto flex min-h-full w-full max-w-[740px] flex-col items-center justify-center py-12">
            <div
              data-testid="chat-dormant-no-snapshot"
              className="w-full max-w-md rounded-2xl border border-subtle bg-elevated px-5 py-4 text-left"
            >
              <div className="text-sm font-medium text-fg">沙箱已休眠</div>
              <div className="mt-1 text-xs leading-relaxed text-fg-secondary">
                该历史会话暂无离线记录，可直接发送消息继续对话，或唤醒沙箱加载历史内容。
              </div>
              <div className="mt-3.5 flex items-center justify-end">
                <Button
                  type="button"
                  variant="primary"
                  size="sm"
                  data-testid="chat-wake-session-btn"
                  disabled={wakingSessionSpace}
                  onClick={() => void wakeActiveSessionSpace()}
                >
                  {wakingSessionSpace ? (
                    <>
                      <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                      <span>唤醒中…</span>
                    </>
                  ) : (
                    <>
                      <Play className="h-3.5 w-3.5" aria-hidden="true" />
                      <span>唤醒并加载</span>
                    </>
                  )}
                </Button>
              </div>
            </div>
          </div>
        ) : isEmptyThread ? (
          <div className="mx-auto flex min-h-full w-full max-w-[740px] flex-col">
            <div data-testid="empty-session-welcome-wrapper" className="my-auto w-full">
              <EmptySessionWelcome />
            </div>
            <BotActivityStatusBar />
            <BotAttentionCards />
            {!isImSession && <SessionErrorCard />}
          </div>
        ) : (
          <div className="mx-auto max-w-[740px]">
            <ThreadPrimitive.Messages
              components={{
                UserMessage: UserMessageRow,
                AssistantMessage: AssistantMessageRow
              }}
            />
            <BotActivityStatusBar />
            {!isImSession && compactions.length > 0 && (
              <div
                data-testid="chat-compaction-banner"
                className="my-3 flex items-center justify-center"
              >
                <span
                  className="font-code inline-flex max-w-full items-center gap-1.5 truncate rounded-full px-3 py-1 text-[11px] bg-sidebar border border-subtle text-fg-secondary"
                >
                  <span>
                    上下文已{compactions[compactions.length - 1]!.trigger === "auto" ? "自动" : "手动"}压缩 ·{" "}
                    {formatCompactTokens(compactions[compactions.length - 1]!.beforeTokens)} →{" "}
                    {formatCompactTokens(compactions[compactions.length - 1]!.afterTokens)} Token
                    {compactions[compactions.length - 1]!.focus
                      ? ` · 保留焦点：${compactions[compactions.length - 1]!.focus}`
                      : ""}
                  </span>
                </span>
              </div>
            )}
            {!isImSession && (
              <>
                <McpRuntimeWarningCard />
                <PendingInterruptCard platformBridge={platformBridge} />
              </>
            )}
            <BotAttentionCards />
            {!isImSession && <SessionErrorCard />}
          </div>
        )}
      </ThreadPrimitive.Viewport>
    </ThreadPrimitive.Root>
    {actionDialog && (
      <MessageActionConfirmDialog
        modal={actionDialog}
        onClose={() => setActionDialog(null)}
      />
    )}
    </div>
    </MessageActionsContext.Provider>
  );
};
