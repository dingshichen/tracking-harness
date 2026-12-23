import React, { useContext, useEffect, useRef, useState } from "react";
import {
  useShallow
} from "zustand/react/shallow";
import {
  MessagePrimitive,
  useAuiState
} from "@assistant-ui/react";
import {
  CornerUpLeft,
  GitBranch,
  MessageSquare,
  Pencil,
  RotateCcw
} from "lucide-react";
import {
  isAwaitingInterruptStatus,
  isBotOrGroupSession,
  useHarnessStore
} from "../../store/useHarnessStore.js";
import {
  ParticipantAvatarView
} from "../BotAvatar.js";
import {
  copyTextToClipboard,
  useOptionalContextMenu
} from "../ContextMenu.js";
import {
  buildFileCardSubtitle,
  ChatArtifactCard
} from "../ChatArtifactCard.js";
import {
  extractAuiMessageText,
  EMPTY_ATTACHMENTS,
  formatAttachmentSize,
  isImageAttachment,
  MessageActionsContext,
  formatImMessageTime,
  formatReplySnippet,
  resolveImDayDividerForMessage,
  shouldGroupImMessageWithPrevious
} from "./chat-thread-helpers.js";
import {
  UserMessageTextPart,
  renderAttachmentIcon,
  ImDayDivider,
  MessageCopyActionButton
} from "./MessagePrimitives.js";

export const UserMessageRow: React.FC = () => {
  const message = useAuiState((s) => s.message);
  const storeMessage = useHarnessStore(
    useShallow((s) => s.messages.find((m) => m.id === message.id))
  );
  const messages = useHarnessStore((s) => s.messages);
  const attachments = storeMessage?.attachments ?? EMPTY_ATTACHMENTS;
  const highlighted = useHarnessStore((s) => s.highlightedMessageId === message.id);
  const activeSessionId = useHarnessStore((s) => s.activeSessionId);
  const activeSession = useHarnessStore(
    useShallow((s) => s.sessions.find((item) => item.id === s.activeSessionId))
  );
  const executionMode = useHarnessStore((s) => s.executionMode);
  const currentUser = useHarnessStore((s) => s.currentUser);
  const orgMembers = useHarnessStore((s) => s.orgMembers);
  const bots = useHarnessStore((s) => s.bots);
  const activeSessionStatus = useHarnessStore((s) => s.activeSessionStatus);
  const anyStreaming = useHarnessStore((s) => s.messages.some((m) => m.isStreaming));
  const sendShortcut = useHarnessStore((s) => s.sendShortcut);
  const ctxMenu = useOptionalContextMenu();
  const insertIntoComposer = useHarnessStore((s) => s.insertIntoComposer);
  const openArtifactFile = useHarnessStore((s) => s.openArtifactFile);
  const openImLibraryFile = useHarnessStore((s) => s.openImLibraryFile);
  const setComposerReplyTarget = useHarnessStore((s) => s.setComposerReplyTarget);
  const openThread = useHarnessStore((s) => s.openThread);
  const showToast = useHarnessStore((s) => s.showToast);
  const actions = useContext(MessageActionsContext);

  const [isEditing, setIsEditing] = useState(false);
  const [draftText, setDraftText] = useState("");
  const editTextareaRef = useRef<HTMLTextAreaElement>(null);

  const isRunning = activeSessionStatus === "running" || anyStreaming;
  const isMutationBlocked =
    !activeSessionId || isRunning || isAwaitingInterruptStatus(activeSessionStatus);

  const isImSession = isBotOrGroupSession(activeSession);
  const isReadOnlySession = Boolean(activeSession?.readOnly);
  const isGroupChat = executionMode === "cloud" && activeSession?.kind === "group";
  const isUserDmChat = executionMode === "cloud" && activeSession?.kind === "user_dm";
  const isOtherMember = Boolean(
    (isGroupChat || isUserDmChat) &&
      storeMessage?.sender &&
      currentUser?.id &&
      storeMessage.sender.id !== currentUser.id
  );
  const canMutateTurn = !isImSession && !isOtherMember;

  useEffect(() => {
    setIsEditing(false);
  }, [message.id, activeSessionId]);

  useEffect(() => {
    if (isEditing) {
      editTextareaRef.current?.focus();
    }
  }, [isEditing]);

  const startEditing = () => {
    if (isMutationBlocked || !canMutateTurn) return;
    const raw = extractAuiMessageText(message) || storeMessage?.text || "";
    setDraftText(raw);
    setIsEditing(true);
  };

  const userCopyText = extractAuiMessageText(message) || storeMessage?.text || "";

  const submitEdit = () => {
    const trimmed = draftText.trim();
    if (!trimmed && attachments.length === 0) {
      showToast("编辑后的消息内容不能为空。");
      return;
    }
    if (!actions) return;
    actions.openEditConfirm({
      userMessageId: message.id,
      content: trimmed,
      attachments,
      onConfirmedSuccess: () => setIsEditing(false)
    });
  };
  const senderUserId = storeMessage?.sender?.id || currentUser?.id;
  const senderMember = senderUserId
    ? orgMembers.find((m) => m.userId === senderUserId)
    : undefined;
  const senderDisplayName =
    storeMessage?.sender?.name || senderMember?.displayName || currentUser?.displayName || "";
  const senderAvatar =
    storeMessage?.sender?.avatar ??
    senderMember?.avatar ??
    (senderUserId
      ? activeSession?.participants?.find((p) => p.type === "user" && p.id === senderUserId)?.avatar
      : undefined);

  const dayDivider = isImSession
    ? resolveImDayDividerForMessage(messages, message.id, message.createdAt)
    : null;
  const isGroupedWithPrevious = Boolean(
    isImSession &&
      !dayDivider &&
      shouldGroupImMessageWithPrevious(messages, message.id, currentUser?.id)
  );
  const isGroupSenderDisabled = Boolean(
    isGroupChat &&
      isOtherMember &&
      senderUserId &&
      orgMembers.length > 0 &&
      !senderMember &&
      !(activeSession?.participants ?? []).some(
        (p) => p.type === "user" && p.id === senderUserId
      )
  );
  const imTimeText = isImSession
    ? formatImMessageTime(storeMessage?.createdAt ?? message.createdAt)
    : "";

  const triggerQuoteReply = (selectedSnippet?: string) => {
    if (isReadOnlySession) return;
    const resolvedName =
      senderDisplayName ||
      (isOtherMember ? (isUserDmChat ? activeSession?.title || "成员" : "成员") : currentUser?.displayName || "我");
    const snippet = formatReplySnippet(selectedSnippet || userCopyText, attachments);
    setComposerReplyTarget({
      messageId: message.id,
      senderName: resolvedName,
      snippet
    });
  };

  const showQuotedRef = Boolean(
    isImSession && storeMessage?.replyToMessageId && storeMessage?.replyMode === "quote"
  );
  const referencedMsg =
    showQuotedRef && storeMessage?.replyToMessageId
      ? messages.find((m) => m.id === storeMessage.replyToMessageId)
      : undefined;
  const refSenderName = (() => {
    if (!showQuotedRef) return "";
    if (referencedMsg?.role === "assistant") {
      const refBotId =
        referencedMsg.sender?.kind === "bot"
          ? referencedMsg.sender.id
          : activeSession?.kind === "bot_dm"
            ? activeSession.botId
            : undefined;
      const liveRefBot = refBotId ? bots.find((b) => b.id === refBotId) : undefined;
      return (
        liveRefBot?.name ||
        referencedMsg.sender?.name ||
        (activeSession?.kind === "bot_dm" ? activeSession.title : "") ||
        storeMessage?.replyPreview?.senderName ||
        "Bot"
      );
    }
    if (referencedMsg?.role === "user") {
      return (
        referencedMsg.sender?.name ||
        storeMessage?.replyPreview?.senderName ||
        currentUser?.displayName ||
        "我"
      );
    }
    return storeMessage?.replyPreview?.senderName || "原消息";
  })();
  const refSnippet = showQuotedRef
    ? storeMessage?.replyPreview?.snippet
      ? formatReplySnippet(storeMessage.replyPreview.snippet)
      : referencedMsg
        ? formatReplySnippet(referencedMsg.text, referencedMsg.attachments)
        : "查看原消息"
    : "";

  return (
    <>
    {dayDivider && <ImDayDivider dayKey={dayDivider.dayKey} label={dayDivider.label} />}
    <div
      className={`group flex flex-col ${isGroupedWithPrevious ? "py-0.5" : "py-2"} ${isOtherMember ? "items-start" : "items-end"}`}
      data-message-role="user"
      data-user-message-id={message.id}
      data-search-highlighted={highlighted ? "true" : undefined}
      data-im-grouped={isGroupedWithPrevious ? "true" : undefined}
      onContextMenu={(e) => {
        if (!ctxMenu) return;
        const selected = window.getSelection()?.toString().trim() ?? "";
        const msgText = extractAuiMessageText(message);
        if (selected) {
          ctxMenu.openContextMenu(e, [
            {
              id: "msg-user-copy-sel",
              label: "复制选中内容",
              shortcut: "Ctrl+C",
              onSelect: () => {
                void copyTextToClipboard(selected, showToast);
              }
            },
            ...(!isReadOnlySession
              ? [
                  {
                    id: "msg-user-quote-sel",
                    label: isImSession ? "引用" : "引用到输入框",
                    onSelect: () => {
                      if (isImSession) {
                        triggerQuoteReply(selected);
                      } else {
                        insertIntoComposer(`> ${selected.replace(/\n/g, "\n> ")}\n\n`, "append");
                      }
                    }
                  }
                ]
              : []),
            { id: "msg-user-div", type: "divider" },
            {
              id: "msg-user-copy-all",
              label: "复制整条消息",
              onSelect: () => {
                void copyTextToClipboard(msgText, showToast, "已复制消息");
              }
            }
          ]);
          return;
        }
        if (!canMutateTurn) {
          ctxMenu.openContextMenu(e, [
            {
              id: "msg-user-copy",
              label: "复制消息",
              disabled: !msgText,
              onSelect: () => {
                void copyTextToClipboard(msgText, showToast, "已复制消息");
              }
            },
            ...(!isReadOnlySession
              ? [
                  {
                    id: "msg-user-quote",
                    label: isImSession ? "引用" : "引用到输入框",
                    disabled: isImSession ? !msgText && attachments.length === 0 : !msgText,
                    onSelect: () => {
                      if (isImSession) {
                        triggerQuoteReply();
                      } else {
                        insertIntoComposer(`> ${msgText.replace(/\n/g, "\n> ")}\n\n`, "append");
                      }
                    }
                  }
                ]
              : [])
          ]);
          return;
        }
        ctxMenu.openContextMenu(e, [
          {
            id: "msg-user-copy",
            label: "复制消息",
            disabled: !msgText,
            onSelect: () => {
              void copyTextToClipboard(msgText, showToast, "已复制消息");
            }
          },
          {
            id: "msg-user-reuse",
            label: "重新填入输入框",
            disabled: !msgText,
            onSelect: () => {
              insertIntoComposer(msgText, "replace");
              showToast("已填入输入框");
            }
          },
          { id: "msg-user-actions-div", type: "divider" },
          {
            id: "msg-user-edit-resend",
            label: "编辑并重发",
            disabled: isMutationBlocked,
            onSelect: startEditing
          },
          ...(actions?.canFork !== false
            ? [
                {
                  id: "msg-user-fork",
                  label: "从此消息分叉新会话",
                  disabled: !activeSessionId || isRunning,
                  onSelect: () =>
                    actions?.forkFromMessage({ messageId: message.id, userMessageId: message.id })
                }
              ]
            : []),
          {
            id: "msg-user-rewind",
            label: "回退到此消息之前",
            disabled: !activeSessionId || isRunning,
            onSelect: () =>
              actions?.openRewindConfirm({
                beforeMessageId: message.id,
                title: "确认回退到该消息之前"
              })
          }
        ]);
      }}
    >
      {!isGroupedWithPrevious &&
        (isGroupChat && senderDisplayName ? (
          <div
            className={`mb-1 flex items-center gap-1.5 px-1 ${
              isOtherMember ? "" : "flex-row-reverse"
            }`}
          >
            <div
              data-testid={`group-msg-sender-${message.id}`}
              className={`flex min-w-0 items-center gap-1.5 text-xs text-fg-secondary ${
                isOtherMember ? "" : "flex-row-reverse"
              }`}
            >
              <ParticipantAvatarView
                type="user"
                seed={senderUserId}
                avatar={senderAvatar}
                name={senderDisplayName}
                size="sm"
                className={isGroupSenderDisabled ? "opacity-60 grayscale" : undefined}
              />
              <span className="truncate">{senderDisplayName}</span>
              {isGroupSenderDisabled && (
                <span
                  data-testid={`group-msg-sender-disabled-${message.id}`}
                  className="shrink-0 rounded bg-status-neutral-bg px-1 py-0.5 text-[10px] font-medium leading-none text-fg-muted"
                >
                  已停用
                </span>
              )}
            </div>
            {imTimeText && (
              <span
                data-testid={`im-msg-time-${message.id}`}
                className="shrink-0 text-[10px] text-fg-muted tabular-nums"
              >
                {imTimeText}
              </span>
            )}
          </div>
        ) : (
          isImSession &&
          imTimeText && (
            <div
              className={`mb-1 flex items-center px-1 text-[10px] text-fg-muted tabular-nums ${
                isOtherMember ? (isUserDmChat ? "justify-start pl-9" : "justify-start") : "justify-end"
              }`}
            >
              <span data-testid={`im-msg-time-${message.id}`}>{imTimeText}</span>
            </div>
          )
        ))}
      <div
        className={
          isUserDmChat && isOtherMember
            ? `flex max-w-[85%] items-start gap-2.5 ${isGroupedWithPrevious ? "pl-9" : ""}`
            : isEditing
              ? "flex w-full max-w-[82%] flex-col"
              : "flex max-w-[82%] flex-col"
        }
      >
        {isUserDmChat && isOtherMember && !isGroupedWithPrevious && (
          <ParticipantAvatarView
            type="user"
            seed={senderUserId}
            avatar={senderAvatar}
            name={senderDisplayName || activeSession?.title || "?"}
            size="md"
            className={`mt-1 ${isReadOnlySession ? "opacity-60 grayscale" : ""}`}
            testId={`dm-msg-sender-avatar-${message.id}`}
          />
        )}
        <div className={`flex min-w-0 flex-col gap-2 ${isOtherMember ? "items-start" : "items-end"}`}>
          {(isEditing ||
            Boolean(userCopyText.trim()) ||
            (!isEditing && showQuotedRef && Boolean(storeMessage?.replyToMessageId))) && (
            <div
              data-testid={isImSession ? (isOtherMember ? "im-other-message-bubble" : "im-self-message-bubble") : undefined}
              className={`flex min-w-0 flex-col gap-2 break-words rounded-2xl px-4 py-2.5 leading-relaxed transition-shadow duration-300 ${
                isImSession
                  ? isOtherMember
                    ? "bg-elevated border-subtle"
                    : "bg-accent-soft border-accent/25"
                  : "bg-composer border-subtle"
              } border text-fg text-chat-user ${
                highlighted || isEditing ? "border-accent ring-2 ring-accent-soft" : ""
              }`}
            >
              {!isEditing && showQuotedRef && storeMessage?.replyToMessageId && (
                <button
                  type="button"
                  data-testid={`msg-reply-ref-${message.id}`}
                  data-reply-to-message-id={storeMessage.replyToMessageId}
                  aria-label={`跳转至引用消息 ${refSenderName}：${refSnippet}`}
                  title="点击定位到原消息"
                  onClick={() => actions?.jumpToMessage?.(storeMessage.replyToMessageId!)}
                  className="flex max-w-full cursor-pointer items-center gap-1.5 rounded-lg border-l-2 border-accent/60 bg-canvas/75 px-2.5 py-1 text-left text-[11px] text-fg-secondary transition hover:border-accent hover:bg-hover hover:text-fg"
                >
                  <CornerUpLeft className="h-3 w-3 shrink-0 text-accent" aria-hidden="true" />
                  <span className="shrink-0 font-medium text-fg">{refSenderName}：</span>
                  <span className="min-w-0 truncate text-fg-secondary">{refSnippet}</span>
                </button>
              )}
              {isEditing ? (
                <div className="flex flex-col gap-2" data-testid="user-message-edit-box">
                  <textarea
                    ref={editTextareaRef}
                    data-testid="user-message-edit-input"
                    aria-label="编辑用户消息"
                    rows={3}
                    value={draftText}
                    onChange={(e) => setDraftText(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.nativeEvent.isComposing) return;
                      if (e.key === "Escape") {
                        e.preventDefault();
                        setIsEditing(false);
                        return;
                      }
                      const isEnterSend =
                        sendShortcut === "enter"
                          ? e.key === "Enter" && !e.shiftKey && !e.ctrlKey && !e.metaKey
                          : e.key === "Enter" && (e.ctrlKey || e.metaKey);
                      if (isEnterSend) {
                        e.preventDefault();
                        submitEdit();
                      }
                    }}
                    className="w-full resize-y rounded-xl px-3 py-2 text-sm outline-none bg-canvas border border-strong text-fg"
                  />
                  <div className="flex items-center justify-end gap-2">
                    <button
                      type="button"
                      data-testid="user-message-edit-cancel"
                      onClick={() => setIsEditing(false)}
                      className="rounded-lg px-2.5 py-1 text-xs transition hover:opacity-85 bg-sidebar border border-subtle text-fg-secondary"
                    >
                      取消
                    </button>
                    <button
                      type="button"
                      data-testid="user-message-edit-submit"
                      disabled={isMutationBlocked}
                      onClick={submitEdit}
                      className="rounded-lg px-3 py-1 text-xs font-medium transition hover:opacity-90 disabled:opacity-50 bg-accent text-on-solid"
                    >
                      保存并重发
                    </button>
                  </div>
                </div>
              ) : (
                <MessagePrimitive.Parts components={{ Text: UserMessageTextPart }} />
              )}
            </div>
          )}

          {attachments.length > 0 && (
            <div
              data-testid="user-message-attachments"
              className={`flex min-w-0 flex-wrap items-start gap-2 ${
                isOtherMember ? "justify-start" : "justify-end"
              } ${
                highlighted && !isEditing && !userCopyText.trim() && !showQuotedRef
                  ? "rounded-2xl bg-accent-soft p-1.5 ring-1 ring-accent"
                  : ""
              }`}
            >
              {attachments.map((att) => {
                const sizeLabel = formatAttachmentSize(att.sizeBytes);
                const imgAtt = isImageAttachment(att);
                if (imgAtt || att.kind === "file") {
                  const openTarget = (initialData?: import("@tracking-harness/protocol").WorkspaceFilePreviewResult | null) => {
                    const target = {
                      path: att.path,
                      name: att.name,
                      mimeType: att.mimeType,
                      sizeBytes: att.sizeBytes,
                      sessionId: activeSessionId ?? undefined,
                      ...(initialData ? { initialData } : {})
                    };
                    if (isImSession) {
                      openImLibraryFile(target);
                    } else {
                      openArtifactFile(target);
                    }
                  };
                  return (
                    <ChatArtifactCard
                      key={att.id}
                      sourceKind="attachment"
                      title={att.name}
                      subtitle={buildFileCardSubtitle(att.name, {
                        mimeType: att.mimeType,
                        sizeBytes: att.sizeBytes,
                        path: att.path
                      })}
                      iconName={att.name}
                      mimeType={att.mimeType ?? (imgAtt ? "image/*" : undefined)}
                      isImage={imgAtt}
                      imagePath={imgAtt ? att.path : undefined}
                      previewSessionId={activeSessionId ?? undefined}
                      attachmentId={att.id}
                      attachmentKind={att.kind}
                      primaryTestId={imgAtt ? "chat-image-attachment" : "chat-file-attachment"}
                      primaryTitle={att.name}
                      primaryAriaLabel={imgAtt ? `预览图片 ${att.name}` : `预览附件 ${att.name}`}
                      forwardSource={{
                        kind: "file",
                        path: att.path,
                        name: att.name,
                        mimeType: att.mimeType,
                        sizeBytes: att.sizeBytes,
                        sessionId: activeSessionId ?? undefined
                      }}
                      onOpenPreview={(initialData) => openTarget(initialData)}
                    />
                  );
                }
                return (
                  <span
                    key={att.id}
                    title={att.name}
                    data-attachment-id={att.id}
                    data-attachment-kind={att.kind}
                    className="inline-flex max-w-full min-w-0 items-center gap-1.5 rounded-full px-2.5 py-1 text-xs bg-sidebar border border-strong text-fg"
                  >
                    {renderAttachmentIcon(att)}
                    <span className="min-w-0 truncate font-medium">{att.name}</span>
                    {sizeLabel && (
                      <span className="shrink-0 text-[10px] text-fg-muted">
                        {sizeLabel}
                      </span>
                    )}
                  </span>
                );
              })}
            </div>
          )}
        </div>
      </div>

      {!isEditing && (
        <div
          className={`mt-1 flex flex-wrap items-center gap-1 opacity-0 pointer-events-none transition-opacity group-hover:opacity-100 group-hover:pointer-events-auto focus-within:opacity-100 focus-within:pointer-events-auto ${
            isOtherMember ? (isUserDmChat ? "justify-start pl-9" : "justify-start") : "justify-end"
          }`}
          data-testid="user-message-actions"
        >
          <MessageCopyActionButton
            text={userCopyText}
            title="复制消息内容"
            toastMessage="已复制消息"
            onToast={showToast}
          />
          {isImSession && !storeMessage?.optimistic && (
            <>
              {!isReadOnlySession && (
                <button
                  type="button"
                  data-testid={`msg-action-quote-${message.id}`}
                  aria-label="引用消息"
                  onClick={() => triggerQuoteReply()}
                  className="inline-flex items-center gap-1 rounded-md bg-transparent px-2 py-0.5 text-[11px] text-fg-secondary transition hover:bg-hover hover:text-fg"
                >
                  <CornerUpLeft className="h-3 w-3 shrink-0" aria-hidden="true" />
                  <span>引用</span>
                </button>
              )}
              <button
                type="button"
                data-testid={`msg-action-thread-${message.id}`}
                aria-label="话题回复"
                onClick={() => void openThread(storeMessage?.threadRootId || message.id)}
                className="inline-flex items-center gap-1 rounded-md bg-transparent px-2 py-0.5 text-[11px] text-fg-secondary transition hover:bg-hover hover:text-fg"
              >
                <MessageSquare className="h-3 w-3 shrink-0" aria-hidden="true" />
                <span>话题</span>
              </button>
            </>
          )}
          {canMutateTurn && (
            <>
              <button
                type="button"
                data-testid="msg-action-edit"
                aria-label="编辑重发"
                title={isMutationBlocked ? "当前回合运行中，暂不可编辑重发" : "编辑并重发此消息"}
                disabled={isMutationBlocked}
                onClick={startEditing}
                className="inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[11px] transition hover:bg-hover hover:text-fg disabled:cursor-not-allowed disabled:opacity-40 text-fg-secondary bg-transparent"
              >
                <Pencil className="h-3 w-3 shrink-0" aria-hidden="true" />
                <span>编辑重发</span>
              </button>
              {actions?.canFork !== false && (
                <button
                  type="button"
                  data-testid="msg-action-fork"
                  aria-label="从此分叉"
                  title={!activeSessionId || isRunning ? "当前回合运行中，暂不可分叉" : "从此消息分叉新会话"}
                  disabled={!activeSessionId || isRunning}
                  onClick={() =>
                    actions?.forkFromMessage({ messageId: message.id, userMessageId: message.id })
                  }
                  className="inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[11px] transition hover:bg-hover hover:text-fg disabled:cursor-not-allowed disabled:opacity-40 text-fg-secondary bg-transparent"
                >
                  <GitBranch className="h-3 w-3 shrink-0" aria-hidden="true" />
                  <span>从此分叉</span>
                </button>
              )}
              <button
                type="button"
                data-testid="msg-action-rewind"
                aria-label="回退到此处前"
                title={!activeSessionId || isRunning ? "当前回合运行中，暂不可回退" : "回退到此消息之前"}
                disabled={!activeSessionId || isRunning}
                onClick={() =>
                  actions?.openRewindConfirm({
                    beforeMessageId: message.id,
                    title: "确认回退到该消息之前"
                  })
                }
                className="inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[11px] transition hover:bg-hover hover:text-fg disabled:cursor-not-allowed disabled:opacity-40 text-fg-secondary bg-transparent"
              >
                <RotateCcw className="h-3 w-3 shrink-0" aria-hidden="true" />
                <span>回退到此处前</span>
              </button>
            </>
          )}
        </div>
      )}
    </div>
    </>
  );
};
