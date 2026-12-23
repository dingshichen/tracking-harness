import React, { useCallback, useContext, useMemo } from "react";
import {
  useShallow
} from "zustand/react/shallow";
import {
  MessagePrimitive,
  useAuiState
} from "@assistant-ui/react";
import {
  Activity,
  ChevronRight,
  CornerUpLeft,
  FileDiff,
  FileText,
  GitBranch,
  MessageSquare,
  MessageSquarePlus,
  RotateCcw,
  Undo2
} from "lucide-react";
import {
  type BotAvatar,
  classifyLibraryCategoryFromPath,
  collapseLatestFinalArtifacts,
  collapseLatestFinalFiles,
  filterFinalArtifacts,
  inferMimeTypeFromFilename,
  isExcludedLibraryFilePath,
  normalizeLibraryFilePath,
  resolveArtifactDeliverableKey,
  resolveFileDeliverableKey,
  type SessionLibraryFileRecord,
  type TraceRunSummary,
  type ViewDensity
} from "@tracking-harness/protocol";
import {
  formatDurationCompact
} from "../../utils/labels.js";
import {
  isAwaitingInterruptStatus,
  isBotOrGroupSession,
  resolveApprovedPlansForMessage,
  resolveMessageTimelineSegments,
  resolveRightPaneVisibility,
  useHarnessStore,
  type UiChatMessage,
  type UiTimelineSegment,
  type UiToolCallRecord
} from "../../store/useHarnessStore.js";
import {
  AgentActivityBar,
  isAgentActivityBarVisible
} from "../AgentActivityBar.js";
import {
  BotAvatarView,
  BotIdentityTag
} from "../BotAvatar.js";
import {
  copyTextToClipboard,
  useOptionalContextMenu
} from "../ContextMenu.js";
import {
  buildArtifactCardSubtitle,
  buildFileCardSubtitle,
  ChatArtifactCard
} from "../ChatArtifactCard.js";
import {
  LinkifiedText
} from "../MarkdownContent.js";
import {
  buildArtifactExportFileName
} from "../../utils/artifact-export.js";
import {
  extractFallbackActivityAndText,
  extractAuiMessageText,
  VIEW_DENSITY_LABEL,
  EMPTY_ATTACHMENTS,
  isImageAttachment,
  MessageActionsContext,
  formatImMessageTime,
  formatReplySnippet,
  resolveImDayDividerForMessage,
  shouldGroupImMessageWithPrevious,
  findPrecedingUserMessageId,
  isLastAssistantInTurn
} from "./chat-thread-helpers.js";
import {
  EditorialTextPart,
  ImMessageTextPart,
  ImDayDivider,
  MessageCopyActionButton
} from "./MessagePrimitives.js";
import {
  InlineTodoCard
} from "./InlineTodoCard.js";
import {
  ToolCallCapsule
} from "./ToolCallCapsule.js";

export type RunTraceDisplayTarget =
  | { placement: "inline"; messageId: string; segmentId: string }
  | { placement: "standalone"; messageId: string }
  | null;

/**
 * 计算同一执行回合（runId）的追踪用时挂载位置：
 * - IM 会话不展示追踪入口；
 * - 若该回合存在可见过程行，无论进行中还是结束后均并入最后一条可见过程行末尾；
 * - 若该回合无可见过程行：进行中不展示独立追踪行，结束后在最后一条助手消息底部留一行安静用时。
 *
 * @author ding.shichen
 */
export function resolveRunTraceDisplayTarget(params: {
  messages: readonly UiChatMessage[];
  runId: string;
  traceRun: TraceRunSummary;
  viewDensity: ViewDensity;
  awaitingMessageId: string | null;
  isImSession: boolean;
}): RunTraceDisplayTarget {
  const { messages, runId, traceRun, viewDensity, awaitingMessageId, isImSession } = params;
  if (isImSession) return null;

  const runMessages = messages.filter((m) => m.role === "assistant" && m.runId === runId);
  if (runMessages.length === 0) return null;

  for (let i = runMessages.length - 1; i >= 0; i -= 1) {
    const m = runMessages[i]!;
    const segments = resolveMessageTimelineSegments(m);
    const tcMap = new Map(m.toolCalls.map((tc) => [tc.toolCallId, tc]));
    for (let j = segments.length - 1; j >= 0; j -= 1) {
      const seg = segments[j]!;
      if (seg.kind !== "activity") continue;
      const segTools = seg.toolCallIds
        .map((id) => tcMap.get(id))
        .filter((item): item is UiToolCallRecord => Boolean(item));
      if (
        isAgentActivityBarVisible({
          toolCalls: segTools,
          reasoning: seg.reasoning,
          isAwaitingMessage: awaitingMessageId === m.id,
          viewDensity,
          allowSummaryHide: true
        })
      ) {
        return {
          placement: "inline",
          messageId: m.id,
          segmentId: seg.id
        };
      }
    }
  }

  const isRunInProgress =
    traceRun.status === "running" ||
    (traceRun.status === "interrupted" && !traceRun.completedAt) ||
    runMessages.some((m) => m.isStreaming);
  if (isRunInProgress) {
    return null;
  }

  const lastMsg = runMessages[runMessages.length - 1]!;
  return {
    placement: "standalone",
    messageId: lastMsg.id
  };
}

function MessageTraceSummary({ run, onOpen }: { run: TraceRunSummary; onOpen: () => void }) {
  const duration = formatDurationCompact(run.totalDurationMs);

  return (
    <button
      type="button"
      data-testid="msg-trace-summary"
      data-trace-placement="standalone"
      aria-label={`执行分析：${duration}`}
      onClick={onOpen}
      className="inline-flex shrink-0 cursor-pointer items-center gap-1.5 bg-transparent py-0.5 text-xs text-fg-muted transition-colors hover:text-fg-secondary"
    >
      <Activity className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
      <span className="tabular-nums">{duration}</span>
    </button>
  );
}

export const AssistantMessageRow: React.FC = () => {
  const message = useAuiState((s) => s.message);
  const storeMsg = useHarnessStore(
    useShallow((s) => s.messages.find((m) => m.id === message.id))
  );
  const messages = useHarnessStore((s) => s.messages);
  const checkpoints = useHarnessStore((s) => s.checkpoints);
  const activeSessionId = useHarnessStore((s) => s.activeSessionId);
  const activeSession = useHarnessStore(
    useShallow((s) => s.sessions.find((item) => item.id === s.activeSessionId))
  );
  const executionMode = useHarnessStore((s) => s.executionMode);
  const currentUser = useHarnessStore((s) => s.currentUser);
  const orgMembers = useHarnessStore((s) => s.orgMembers);
  const bots = useHarnessStore((s) => s.bots);
  const openCustomizeForBot = useHarnessStore((s) => s.openCustomizeForBot);
  const activeSessionStatus = useHarnessStore((s) => s.activeSessionStatus);
  const pendingInterrupt = useHarnessStore((s) => s.pendingInterrupt);
  const diffs = storeMsg?.diffs ?? [];
  const artifacts = storeMsg?.artifacts ?? [];
  const assistantAttachments = storeMsg?.attachments ?? EMPTY_ATTACHMENTS;
  const producedFiles = storeMsg?.producedFiles ?? [];
  const sessionArtifacts = useHarnessStore((s) => s.artifacts);
  const highlighted = useHarnessStore((s) => s.highlightedMessageId === message.id);
  const openDiff = useHarnessStore((s) => s.openDiff);
  const openArtifact = useHarnessStore((s) => s.openArtifact);
  const openArtifactFile = useHarnessStore((s) => s.openArtifactFile);
  const openPlanPanel = useHarnessStore((s) => s.openPlanPanel);
  const planRecords = useHarnessStore((s) => s.planRecords);
  const activePlanId = useHarnessStore((s) => s.activePlanId);
  const openPanels = useHarnessStore((s) => s.openPanels);
  const activeArtifactId = useHarnessStore((s) => s.activeArtifactId);
  const activeArtifactFile = useHarnessStore((s) => s.activeArtifactFile);
  const openImLibraryArtifact = useHarnessStore((s) => s.openImLibraryArtifact);
  const openImLibraryFile = useHarnessStore((s) => s.openImLibraryFile);
  const openTracePanel = useHarnessStore((s) => s.openTracePanel);
  const traceRuns = useHarnessStore((s) => s.traceRuns);
  const viewDensity = useHarnessStore((s) => s.viewDensity);
  const cycleViewDensity = useHarnessStore((s) => s.cycleViewDensity);
  const insertIntoComposer = useHarnessStore((s) => s.insertIntoComposer);
  const setComposerReplyTarget = useHarnessStore((s) => s.setComposerReplyTarget);
  const setModalOpen = useHarnessStore((s) => s.setModalOpen);
  const sendSideChat = useHarnessStore((s) => s.sendSideChat);
  const showToast = useHarnessStore((s) => s.showToast);
  const ctxMenu = useOptionalContextMenu();
  const actions = useContext(MessageActionsContext);

  const turnUserMsgId =
    storeMsg?.turnUserMessageId ?? findPrecedingUserMessageId(messages, message.id);
  const isTurnTail = isLastAssistantInTurn(messages, message.id);
  const resolvedCheckpointId = useMemo(() => {
    if (storeMsg?.checkpointId) return storeMsg.checkpointId;
    if (!isTurnTail) return undefined;
    for (let i = checkpoints.length - 1; i >= 0; i--) {
      const cp = checkpoints[i]!;
      if (
        cp.assistantMessageId === message.id ||
        (turnUserMsgId && cp.userMessageId === turnUserMsgId)
      ) {
        return cp.checkpointId;
      }
    }
    return undefined;
  }, [checkpoints, isTurnTail, message.id, storeMsg?.checkpointId, turnUserMsgId]);

  const msgIdx = messages.findIndex((m) => m.id === message.id);
  const latestAssistantId = useMemo(() => {
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i]?.role === "assistant") return messages[i]!.id;
    }
    return undefined;
  }, [messages]);
  const hasSubsequentTurns =
    msgIdx >= 0 && messages.slice(msgIdx + 1).some((m) => m.role === "user");
  const isRunning = activeSessionStatus === "running" || Boolean(storeMsg?.isStreaming);
  const anyStreaming = messages.some((m) => m.isStreaming);
  const isActionBusy = !activeSessionId || isRunning || anyStreaming;
  const isRegenerateBlocked = isActionBusy || isAwaitingInterruptStatus(activeSessionStatus);
  const isImSession = isBotOrGroupSession(activeSession);
  const isLatestAssistant = !isImSession && latestAssistantId === message.id && !storeMsg?.isStreaming;
  const assistantCopyText = extractAuiMessageText(message) || storeMsg?.text || "";
  const showTurnActions =
    !isImSession &&
    isTurnTail &&
    !storeMsg?.isStreaming &&
    Boolean(turnUserMsgId || resolvedCheckpointId);
  const showAssistantActions = isImSession
    ? !storeMsg?.isStreaming && Boolean(assistantCopyText)
    : isTurnTail &&
      !storeMsg?.isStreaming &&
      (Boolean(assistantCopyText) || Boolean(turnUserMsgId || resolvedCheckpointId));

  const isAwaitingSession =
    Boolean(pendingInterrupt) || isAwaitingInterruptStatus(activeSessionStatus);

  const awaitingMessageId = useMemo(() => {
    if (!isAwaitingSession) return null;
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const m = messages[i]!;
      if (
        m.role === "assistant" &&
        (m.toolCalls.some((tc) => tc.status === "running") || m.isStreaming)
      ) {
        return m.id;
      }
    }
    return null;
  }, [isAwaitingSession, messages]);

  const isAwaitingMessage = awaitingMessageId === message.id;

  const timelineSegments = useMemo(
    () => (storeMsg ? resolveMessageTimelineSegments(storeMsg) : []),
    [storeMsg]
  );

  const toolCallById = useMemo(
    () => new Map((storeMsg?.toolCalls ?? []).map((tc) => [tc.toolCallId, tc])),
    [storeMsg?.toolCalls]
  );

  const runTraceSummary = useMemo(() => {
    if (!storeMsg?.runId || traceRuns.length === 0) return null;
    return traceRuns.find((r) => r.runId === storeMsg.runId) ?? null;
  }, [storeMsg?.runId, traceRuns]);

  const traceDisplayTarget = useMemo(() => {
    if (!storeMsg?.runId || !runTraceSummary) return null;
    return resolveRunTraceDisplayTarget({
      messages,
      runId: storeMsg.runId,
      traceRun: runTraceSummary,
      viewDensity,
      awaitingMessageId,
      isImSession
    });
  }, [awaitingMessageId, isImSession, messages, runTraceSummary, storeMsg?.runId, viewDensity]);

  const handleOpenTrace = useCallback(() => {
    if (!runTraceSummary) return;
    void openTracePanel(runTraceSummary.runId);
  }, [openTracePanel, runTraceSummary]);

  const renderCapsuleForTool = useCallback(
    (tc: UiToolCallRecord) => {
      const isPendingTool = tc.status === "running";
      const hasInterrupt = isAwaitingMessage && isPendingTool;
      const toolStatus = hasInterrupt
        ? ({ type: "requires-action" as const, reason: "interrupt" as const })
        : isPendingTool
          ? ({ type: "running" as const })
          : ({ type: "complete" as const });
      const interruptProp = hasInterrupt
        ? ({
            type: "human" as const,
            payload: pendingInterrupt ?? { kind: activeSessionStatus }
          })
        : undefined;
      return (
        <ToolCallCapsule
          key={tc.toolCallId}
          toolCallId={tc.toolCallId}
          toolName={tc.toolName}
          args={tc.args as never}
          result={tc.result}
          isError={tc.isError}
          status={toolStatus}
          interrupt={interruptProp}
          allowSummaryHide={!isImSession}
        />
      );
    },
    [activeSessionStatus, isAwaitingMessage, isImSession, pendingInterrupt]
  );

  const triggerRewind = () => {
    if (!actions || isActionBusy) return;
    if (hasSubsequentTurns && resolvedCheckpointId) {
      actions.openRewindConfirm({
        checkpointId: resolvedCheckpointId,
        title: "确认回退到此检查点"
      });
    } else if (turnUserMsgId) {
      actions.openRewindConfirm({
        beforeMessageId: turnUserMsgId,
        title: "确认撤销本回合"
      });
    }
  };

  const isCloudImSession = executionMode === "cloud" && isImSession;
  const isGroupChat = executionMode === "cloud" && activeSession?.kind === "group";
  const visibleDiffs = isImSession ? [] : diffs;
  const botSenderId =
    storeMsg?.sender?.kind === "bot"
      ? storeMsg.sender.id
      : activeSession?.kind === "bot_dm"
        ? activeSession.botId
        : undefined;
  const liveBot = botSenderId ? bots.find((b) => b.id === botSenderId) : undefined;
  const participantBot =
    botSenderId && !liveBot
      ? activeSession?.participants?.find((p) => p.type === "bot" && p.id === botSenderId)
      : undefined;
  const botSenderName =
    liveBot?.name ||
    participantBot?.name ||
    storeMsg?.sender?.name ||
    (activeSession?.kind === "bot_dm" ? activeSession.title : "");
  const botSenderAvatar: BotAvatar | undefined =
    liveBot?.avatar ?? participantBot?.avatar ?? storeMsg?.sender?.avatar;
  const canOpenBotCustomize = Boolean(
    isCloudImSession && botSenderId && liveBot && liveBot.isOwner === true
  );
  const dayDivider = isImSession
    ? resolveImDayDividerForMessage(messages, message.id, message.createdAt)
    : null;
  const isGroupedWithPrevious = Boolean(
    isImSession &&
      !dayDivider &&
      shouldGroupImMessageWithPrevious(messages, message.id, currentUser?.id)
  );
  const imTimeText = isImSession
    ? formatImMessageTime(storeMsg?.createdAt ?? message.createdAt)
    : "";
  const isReadOnlySession = Boolean(activeSession?.readOnly);
  const canQuoteImMessage = Boolean(
    isImSession &&
      !isReadOnlySession &&
      !storeMsg?.optimistic &&
      !storeMsg?.isNotice &&
      (Boolean(assistantCopyText) || Boolean(storeMsg?.artifacts?.length))
  );
  const triggerQuoteReply = (selectedSnippet?: string) => {
    if (isReadOnlySession) return;
    const resolvedName =
      botSenderName || (activeSession?.kind === "bot_dm" ? activeSession.title : "") || "Bot";
    const snippet = formatReplySnippet(
      selectedSnippet || assistantCopyText || storeMsg?.artifacts?.[0]?.title || ""
    );
    setComposerReplyTarget({
      messageId: message.id,
      senderName: resolvedName,
      snippet
    });
  };

  if (isCloudImSession && storeMsg?.isNotice) {
    return (
      <>
        {dayDivider && <ImDayDivider dayKey={dayDivider.dayKey} label={dayDivider.label} />}
        <div
          data-testid="bot-short-notice"
          className="my-2 flex items-center justify-center"
        >
          <span className="rounded-full px-3 py-1 text-xs bg-sidebar border border-subtle text-fg-muted">
            <LinkifiedText text={storeMsg.text} />
          </span>
        </div>
      </>
    );
  }

  return (
    <>
      {dayDivider && <ImDayDivider dayKey={dayDivider.dayKey} label={dayDivider.label} />}
      <div
        className={
          isImSession
            ? `group flex flex-col items-start rounded-2xl ${isGroupedWithPrevious ? "py-0.5" : "py-2"} transition-colors duration-300`
            : "group rounded-2xl py-3 transition-colors duration-300"
        }
        data-message-id={message.id}
        data-message-role="assistant"
        data-checkpoint-id={resolvedCheckpointId ?? undefined}
        data-turn-user-message-id={turnUserMsgId ?? undefined}
        data-search-highlighted={highlighted ? "true" : undefined}
        data-im-grouped={isGroupedWithPrevious ? "true" : undefined}
        onContextMenu={(e) => {
          if (!ctxMenu) return;
          const selected = window.getSelection()?.toString().trim() ?? "";
          const msgText = extractAuiMessageText(message);
          if (selected) {
            ctxMenu.openContextMenu(e, [
              {
                id: "msg-ast-copy-sel",
                label: "复制选中内容",
                shortcut: "Ctrl+C",
                onSelect: () => {
                  void copyTextToClipboard(selected, showToast);
                }
              },
              ...(isImSession && isReadOnlySession
                ? []
                : [
                    {
                      id: "msg-ast-quote",
                      label: isImSession ? "引用" : "引用到输入框",
                      onSelect: () => {
                        if (isImSession) {
                          triggerQuoteReply(selected);
                        } else {
                          insertIntoComposer(`> ${selected.replace(/\n/g, "\n> ")}\n\n`, "append");
                        }
                      }
                    }
                  ]),
              ...(isImSession
                ? []
                : [
                    {
                      id: "msg-ast-side",
                      label: "在侧边对话中追问",
                      shortcut: "Ctrl+;",
                      onSelect: () => {
                        setModalOpen("sideChat", true);
                        void sendSideChat(`请结合上下文进一步解释：\n\n${selected}`);
                      }
                    }
                  ]),
              { id: "msg-ast-div-1", type: "divider" },
              {
                id: "msg-ast-copy-full",
                label: "复制整条回复",
                disabled: !msgText,
                onSelect: () => {
                  void copyTextToClipboard(msgText, showToast, "已复制回复内容");
                }
              }
            ]);
            return;
          }

          const menuItems: Array<
            | { id: string; type: "divider" }
            | {
                id: string;
                label: string;
                shortcut?: string;
                disabled?: boolean;
                onSelect: () => void;
              }
          > = [
            {
              id: "msg-ast-copy",
              label: "复制回复内容",
              disabled: !msgText,
              onSelect: () => {
                void copyTextToClipboard(msgText, showToast, "已复制回复内容");
              }
            },
            ...(isImSession
              ? isReadOnlySession
                ? []
                : [
                    {
                      id: "msg-ast-quote-full",
                      label: "引用",
                      disabled: !canQuoteImMessage,
                      onSelect: () => {
                        triggerQuoteReply();
                      }
                    }
                  ]
              : [
                  {
                    id: "msg-ast-side-open",
                    label: "在侧边对话中继续追问",
                    shortcut: "Ctrl+;",
                    onSelect: () => {
                      setModalOpen("sideChat", true);
                    }
                  }
                ])
          ];

        if (showTurnActions && turnUserMsgId) {
          menuItems.push(
            { id: "msg-ast-turn-div", type: "divider" },
            {
              id: "msg-ast-regenerate",
              label: "重新生成回复",
              disabled: isRegenerateBlocked,
              onSelect: () =>
                actions?.openRegenerateConfirm({
                  messageId: message.id,
                  userMessageId: turnUserMsgId
                })
            },
            ...(actions?.canFork !== false
              ? [
                  {
                    id: "msg-ast-fork",
                    label: "从此处分叉新会话",
                    disabled: isActionBusy,
                    onSelect: () =>
                      actions?.forkFromMessage({
                        messageId: message.id,
                        userMessageId: turnUserMsgId,
                        checkpointId: resolvedCheckpointId
                      })
                  }
                ]
              : []),
            {
              id: "msg-ast-rewind",
              label: hasSubsequentTurns && resolvedCheckpointId ? "回退到此检查点" : "撤销本回合",
              disabled: isActionBusy,
              onSelect: triggerRewind
            }
          );
        }

        if (!isImSession) {
          menuItems.push(
            { id: "msg-ast-div-2", type: "divider" },
            {
              id: "msg-ast-density",
              label: `切换视图密度（当前：${VIEW_DENSITY_LABEL[viewDensity] ?? viewDensity}）`,
              shortcut: "Ctrl+O",
              onSelect: cycleViewDensity
            }
          );
        }

        ctxMenu.openContextMenu(e, menuItems);
      }}
    >
      {!isGroupedWithPrevious &&
        (isCloudImSession && botSenderName ? (
          <div className="mb-1 flex items-center gap-1.5 px-1">
            <div
              data-testid={
                isGroupChat
                  ? `group-msg-sender-${message.id}`
                  : `bot-msg-sender-${message.id}`
              }
              data-bot-sender-id={botSenderId}
              className="flex min-w-0 items-center gap-1.5 text-xs text-fg-secondary"
            >
              {canOpenBotCustomize ? (
                <button
                  type="button"
                  data-testid={`msg-bot-avatar-btn-${message.id}`}
                  aria-label={`自定义 ${botSenderName}`}
                  title="自定义"
                  onClick={() => openCustomizeForBot(botSenderId!)}
                  className="inline-flex shrink-0 rounded-full transition hover:opacity-85 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                >
                  <BotAvatarView avatar={botSenderAvatar} name={botSenderName} size="sm" />
                </button>
              ) : (
                <BotAvatarView avatar={botSenderAvatar} name={botSenderName} size="sm" />
              )}
              <span className="truncate font-medium text-fg">{botSenderName}</span>
              <BotIdentityTag testId={`msg-bot-badge-${message.id}`} />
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
            <div className="mb-1 flex items-center px-1 text-[10px] text-fg-muted tabular-nums">
              <span data-testid={`im-msg-time-${message.id}`}>{imTimeText}</span>
            </div>
          )
        ))}

      {isImSession ? (
        storeMsg ? (
          (() => {
            const blocks: Array<
              | {
                  kind: "activity";
                  seg: Extract<UiTimelineSegment, { kind: "activity" }>;
                  segIdx: number;
                }
              | {
                  kind: "textGroup";
                  id: string;
                  texts: Array<Extract<UiTimelineSegment, { kind: "text" }>>;
                }
            > = [];
            for (let segIdx = 0; segIdx < timelineSegments.length; segIdx += 1) {
              const seg = timelineSegments[segIdx]!;
              if (seg.kind === "activity") {
                blocks.push({ kind: "activity", seg, segIdx });
              } else if (seg.kind === "text" && seg.text.trim()) {
                const prev = blocks[blocks.length - 1];
                if (prev && prev.kind === "textGroup") {
                  prev.texts.push(seg);
                } else {
                  blocks.push({ kind: "textGroup", id: seg.id, texts: [seg] });
                }
              }
            }
            return (
              <div className="flex w-full flex-col items-start gap-1.5">
                {blocks.map((block) => {
                  if (block.kind === "activity") {
                    const segTools = block.seg.toolCallIds
                      .map((id) => toolCallById.get(id))
                      .filter((item): item is UiToolCallRecord => Boolean(item));
                    const isLastSegment = block.segIdx === timelineSegments.length - 1;
                    const isSegmentActive = Boolean(
                      storeMsg.isStreaming && isLastSegment && !block.seg.completedAt
                    );
                    return (
                      <div key={block.seg.id} className="max-w-[88%]">
                        <AgentActivityBar
                          key={`${activeSessionId ?? "draft"}:${message.id}:${block.seg.id}`}
                          segmentId={block.seg.id}
                          reasoning={block.seg.reasoning}
                          toolCalls={segTools}
                          startedAt={block.seg.startedAt}
                          completedAt={block.seg.completedAt}
                          isSegmentActive={isSegmentActive}
                          isAwaitingMessage={isAwaitingMessage}
                          pendingInterrupt={pendingInterrupt}
                          sessionStatus={activeSessionStatus}
                          allowSummaryHide={false}
                          renderToolCapsule={renderCapsuleForTool}
                        />
                      </div>
                    );
                  }
                  return (
                    <div
                      key={block.id}
                      data-testid="im-bot-message-bubble"
                      className={`flex min-w-0 max-w-[88%] flex-col gap-2 break-words rounded-2xl border bg-elevated px-4 py-2.5 leading-relaxed text-fg text-chat-user transition-shadow duration-300 ${
                        highlighted ? "border-accent ring-2 ring-accent-soft" : "border-subtle"
                      }`}
                    >
                      <div className="space-y-2" data-testid="assistant-timeline-segments">
                        {block.texts.map((seg) => (
                          <ImMessageTextPart key={seg.id} text={seg.text} />
                        ))}
                      </div>
                    </div>
                  );
                })}
              </div>
            );
          })()
        ) : (
          (() => {
            const fallback = extractFallbackActivityAndText(message.content);
            const hasActivity =
              fallback.reasoning.trim().length > 0 || fallback.toolCalls.length > 0;
            const showBubble = fallback.hasText || !hasActivity;
            return (
              <div className="flex w-full flex-col items-start gap-1.5">
                {hasActivity && (
                  <div className="max-w-[88%]">
                    <AgentActivityBar
                      segmentId={`${message.id}_fb_act`}
                      reasoning={fallback.reasoning}
                      toolCalls={fallback.toolCalls}
                      startedAt={
                        message.createdAt instanceof Date
                          ? message.createdAt.toISOString()
                          : new Date().toISOString()
                      }
                      isSegmentActive={message.status?.type === "running"}
                      isAwaitingMessage={isAwaitingMessage}
                      pendingInterrupt={pendingInterrupt}
                      sessionStatus={activeSessionStatus}
                      allowSummaryHide={false}
                      renderToolCapsule={renderCapsuleForTool}
                    />
                  </div>
                )}
                {showBubble && (
                  <div
                    data-testid="im-bot-message-bubble"
                    className={`flex min-w-0 max-w-[88%] flex-col gap-2 break-words rounded-2xl border bg-elevated px-4 py-2.5 leading-relaxed text-fg text-chat-user transition-shadow duration-300 ${
                      highlighted ? "border-accent ring-2 ring-accent-soft" : "border-subtle"
                    }`}
                  >
                    <MessagePrimitive.Parts
                      components={{
                        Text: ImMessageTextPart,
                        Reasoning: () => null,
                        tools: {
                          Fallback: () => null
                        }
                      }}
                    />
                  </div>
                )}
              </div>
            );
          })()
        )
      ) : storeMsg ? (
        <div
          className={`space-y-2 transition-colors duration-300 ${
            highlighted ? "rounded-xl bg-accent-soft px-3 py-2 ring-1 ring-accent" : ""
          }`}
          data-testid="assistant-timeline-segments"
        >
          {timelineSegments.map((seg, segIdx) => {
            if (seg.kind === "activity") {
              const segTools = seg.toolCallIds
                .map((id) => toolCallById.get(id))
                .filter((item): item is UiToolCallRecord => Boolean(item));
              const isLastSegment = segIdx === timelineSegments.length - 1;
              const isSegmentActive = Boolean(
                storeMsg.isStreaming && isLastSegment && !seg.completedAt
              );
              const attachInlineTrace = Boolean(
                runTraceSummary &&
                  traceDisplayTarget?.placement === "inline" &&
                  traceDisplayTarget.messageId === storeMsg.id &&
                  traceDisplayTarget.segmentId === seg.id
              );
              return (
                <AgentActivityBar
                  key={`${activeSessionId ?? "draft"}:${message.id}:${seg.id}`}
                  segmentId={seg.id}
                  reasoning={seg.reasoning}
                  toolCalls={segTools}
                  startedAt={seg.startedAt}
                  completedAt={seg.completedAt}
                  isSegmentActive={isSegmentActive}
                  isAwaitingMessage={isAwaitingMessage}
                  pendingInterrupt={pendingInterrupt}
                  sessionStatus={activeSessionStatus}
                  traceRun={attachInlineTrace ? runTraceSummary : null}
                  onOpenTrace={attachInlineTrace ? handleOpenTrace : undefined}
                  renderToolCapsule={renderCapsuleForTool}
                />
              );
            }
            if (seg.kind === "todo") {
              const isTurnActiveTodo =
                activeSessionStatus === "running" &&
                !hasSubsequentTurns &&
                (Boolean(storeMsg.isStreaming) || isTurnTail);
              return (
                <InlineTodoCard
                  key={`${activeSessionId ?? "draft"}:${message.id}:${seg.id}`}
                  segmentId={seg.id}
                  items={seg.items}
                  isRunning={isTurnActiveTodo}
                />
              );
            }
            return <EditorialTextPart key={seg.id} text={seg.text} />;
          })}
        </div>
      ) : (
        (() => {
          const fallback = extractFallbackActivityAndText(message.content);
          const hasActivity =
            fallback.reasoning.trim().length > 0 || fallback.toolCalls.length > 0;
          return (
            <div
              className={`space-y-2 transition-colors duration-300 ${
                highlighted ? "rounded-xl bg-accent-soft px-3 py-2 ring-1 ring-accent" : ""
              }`}
            >
              {hasActivity && (
                <AgentActivityBar
                  segmentId={`${message.id}_fb_act`}
                  reasoning={fallback.reasoning}
                  toolCalls={fallback.toolCalls}
                  startedAt={
                    message.createdAt instanceof Date
                      ? message.createdAt.toISOString()
                      : new Date().toISOString()
                  }
                  isSegmentActive={message.status?.type === "running"}
                  isAwaitingMessage={isAwaitingMessage}
                  pendingInterrupt={pendingInterrupt}
                  sessionStatus={activeSessionStatus}
                  renderToolCapsule={renderCapsuleForTool}
                />
              )}
              <MessagePrimitive.Parts
                components={{
                  Text: EditorialTextPart,
                  Reasoning: () => null,
                  tools: {
                    Fallback: () => null
                  }
                }}
              />
            </div>
          );
        })()
      )}

      {/* Inline Diff Pills & Unified Artifact Cards */}
      {(() => {
        const finalArtifacts = collapseLatestFinalArtifacts(artifacts);
        const visibleSessionArtifacts = filterFinalArtifacts(sessionArtifacts);
        const artifactCountByKey = new Map<string, number>();
        for (const art of visibleSessionArtifacts) {
          const k = resolveArtifactDeliverableKey(art);
          artifactCountByKey.set(k, (artifactCountByKey.get(k) ?? 0) + 1);
        }
        const coveredPaths = new Set<string>();
        for (const art of finalArtifacts) {
          if (art.filePath) {
            const norm = normalizeLibraryFilePath(art.filePath);
            if (norm) coveredPaths.add(norm);
          }
        }
        const openableAssistantAttachments = assistantAttachments.filter((att) => {
          const isOpenable = att.kind === "file" || att.kind === "image" || isImageAttachment(att);
          if (!isOpenable) return false;
          const norm = normalizeLibraryFilePath(att.path);
          if (norm) coveredPaths.add(norm);
          return true;
        });

        const candidateProduced: SessionLibraryFileRecord[] = [];
        if (!isImSession) {
          for (const tc of storeMsg?.toolCalls ?? []) {
            if (tc.status !== "complete" || tc.isError) continue;
            const isExplicitFinalWrite =
              tc.toolName === "write_file" && tc.args?.delivery_role === "final";
            const isDeliverFile = tc.toolName === "deliver_file";
            if (!isExplicitFinalWrite && !isDeliverFile) continue;
            const args = tc.args ?? {};
            const rawPath =
              typeof args.file_path === "string"
                ? args.file_path
                : typeof args.path === "string"
                  ? args.path
                  : typeof args.target_file === "string"
                    ? args.target_file
                    : typeof args.filePath === "string"
                      ? args.filePath
                      : "";
            const norm = normalizeLibraryFilePath(rawPath);
            if (!norm || isExcludedLibraryFilePath(norm)) continue;
            const baseName = norm.split("/").filter(Boolean).pop() || norm;
            const explicitTitle =
              isDeliverFile && typeof args.title === "string" && args.title.trim()
                ? args.title.trim()
                : baseName;
            const deliverableId =
              typeof args.deliverable_id === "string" && args.deliverable_id.trim()
                ? args.deliverable_id.trim()
                : undefined;
            const mimeType = inferMimeTypeFromFilename(baseName);
            candidateProduced.push({
              fileId: `written:${tc.toolCallId}:${norm}`,
              path: norm,
              name: explicitTitle,
              category: classifyLibraryCategoryFromPath(norm, mimeType),
              mimeType,
              deliveryRole: "final",
              ...(deliverableId ? { deliverableId } : {}),
              source: "bot_produced",
              createdAt: storeMsg?.createdAt ?? ""
            });
          }
        }
        for (const pf of producedFiles) {
          candidateProduced.push({
            ...pf,
            source: pf.source ?? "bot_produced"
          });
        }
        const writableFileCards = collapseLatestFinalFiles(candidateProduced).filter(
          (wf) => !coveredPaths.has(normalizeLibraryFilePath(wf.path))
        );

        const approvedPlans =
          !isImSession && storeMsg
            ? resolveApprovedPlansForMessage(planRecords, storeMsg, pendingInterrupt)
            : [];
        const { showPlan } = resolveRightPaneVisibility(openPanels, activeArtifactId, {
          disableWorkbenchPanels: isImSession,
          activeArtifactFile
        });
        const hasCards =
          finalArtifacts.length > 0 ||
          openableAssistantAttachments.length > 0 ||
          writableFileCards.length > 0;
        if (visibleDiffs.length === 0 && approvedPlans.length === 0 && !hasCards) return null;

        return (
          <div className="mt-2.5 flex w-full flex-col items-start gap-2" data-message-pills>
            {approvedPlans.length > 0 && (
              <div className="flex flex-wrap gap-2">
                {approvedPlans.map((plan) => {
                  const isPlanOpen = showPlan && activePlanId === plan.planId;
                  return (
                    <button
                      key={`plan:${plan.planId}`}
                      type="button"
                      data-testid={`chat-plan-reopen-${plan.planId}`}
                      data-pill-kind="plan"
                      aria-pressed={isPlanOpen}
                      aria-label={`查看已批准实施计划：${plan.title}`}
                      onClick={() => openPlanPanel(plan.planId)}
                      className={`inline-flex max-w-full cursor-pointer items-center gap-1.5 rounded-lg border px-2.5 py-1 text-xs transition ${
                        isPlanOpen
                          ? "border-strong bg-active text-fg"
                          : "border-subtle bg-sidebar text-fg-secondary hover:border-strong hover:bg-hover hover:text-fg"
                      }`}
                    >
                      <FileText className="h-3.5 w-3.5 shrink-0 text-fg-muted" aria-hidden="true" />
                      <span className="max-w-[260px] truncate font-medium text-fg">
                        {plan.title}
                      </span>
                      <span className="shrink-0 text-[11px] text-fg-muted">已批准</span>
                      <ChevronRight className="h-3 w-3 shrink-0 text-fg-muted" aria-hidden="true" />
                    </button>
                  );
                })}
              </div>
            )}
            {visibleDiffs.length > 0 && (
              <div className="flex flex-wrap gap-2">
                {visibleDiffs.slice(-3).map((d) => (
                  <button
                    key={d.diffId}
                    type="button"
                    data-pill-kind="diff"
                    onClick={() => openDiff(d.diffId)}
                    className="flex items-center gap-1.5 rounded-full px-2.5 py-1 text-xs transition hover:opacity-85 bg-sidebar border border-subtle"
                  >
                    <FileDiff className="h-3.5 w-3.5 text-fg-secondary" />
                    <span className="font-code">{d.filePath}</span>
                    <span className="font-code text-diff-add-fg">+{d.additions}</span>
                    <span className="font-code text-diff-del-fg">-{d.deletions}</span>
                  </button>
                ))}
              </div>
            )}
            {hasCards && (
              <div
                data-testid="assistant-message-artifacts"
                className="flex w-full flex-wrap items-start gap-2"
              >
                {finalArtifacts.map((a) => {
                  const delivKey = resolveArtifactDeliverableKey(a);
                  const showVer = a.version > 1 || (artifactCountByKey.get(delivKey) ?? 0) > 1;
                  return (
                    <ChatArtifactCard
                      key={`artifact:${delivKey}`}
                      sourceKind="artifact"
                      pillKind="artifact"
                      deliverableId={a.deliverableId}
                      deliveryRole={a.deliveryRole ?? "final"}
                      title={a.title}
                      subtitle={buildArtifactCardSubtitle(a, { showVersion: showVer })}
                      iconName={buildArtifactExportFileName(a)}
                      forwardSource={{
                        kind: "artifact",
                        artifact: a,
                        sourceSessionId: activeSessionId ?? undefined
                      }}
                      onOpenPreview={() =>
                        isImSession
                          ? openImLibraryArtifact(a.artifactId)
                          : openArtifact(a.artifactId)
                      }
                    />
                  );
                })}
                {openableAssistantAttachments.map((att) => {
                  const imgAtt = isImageAttachment(att);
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
                })}
                {writableFileCards.map((wf) => {
                  const isImg = /\.(?:png|jpe?g|gif|webp|svg|bmp|ico|avif)$/i.test(wf.name) ||
                    (wf.mimeType ?? "").toLowerCase().startsWith("image/");
                  const openTarget = (initialData?: import("@tracking-harness/protocol").WorkspaceFilePreviewResult | null) => {
                    const target = {
                      path: wf.path,
                      name: wf.name,
                      mimeType: wf.mimeType,
                      sizeBytes: wf.sizeBytes,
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
                      key={`file:${resolveFileDeliverableKey(wf)}`}
                      sourceKind="produced-file"
                      deliverableId={wf.deliverableId}
                      deliveryRole={wf.deliveryRole ?? "final"}
                      title={wf.name}
                      subtitle={buildFileCardSubtitle(wf.name, {
                        mimeType: wf.mimeType,
                        sizeBytes: wf.sizeBytes,
                        path: wf.path
                      })}
                      iconName={wf.name}
                      mimeType={wf.mimeType}
                      isImage={isImg}
                      imagePath={isImg ? wf.path : undefined}
                      previewSessionId={activeSessionId ?? undefined}
                      primaryTitle={wf.name}
                      forwardSource={{
                        kind: "file",
                        path: wf.path,
                        name: wf.name,
                        mimeType: wf.mimeType,
                        sizeBytes: wf.sizeBytes,
                        sessionId: activeSessionId ?? undefined
                      }}
                      onOpenPreview={(initialData) => openTarget(initialData)}
                    />
                  );
                })}
              </div>
            )}
          </div>
        );
      })()}

      {(() => {
        const standaloneTraceRun =
          !isImSession &&
          runTraceSummary &&
          traceDisplayTarget?.placement === "standalone" &&
          traceDisplayTarget.messageId === storeMsg?.id
            ? runTraceSummary
            : null;
        if (!standaloneTraceRun && !showAssistantActions) return null;

        return (
          <div
            data-testid="assistant-message-footer"
            className="mt-2 flex items-center gap-1.5"
          >
            {standaloneTraceRun && (
              <MessageTraceSummary
                key={standaloneTraceRun.runId}
                run={standaloneTraceRun}
                onOpen={handleOpenTrace}
              />
            )}
            {showAssistantActions && (
              <div
                className={`flex min-w-0 flex-wrap items-center gap-1 transition-opacity ${
                  isLatestAssistant
                    ? "opacity-75 hover:opacity-100 focus-within:opacity-100 pointer-events-auto"
                    : "opacity-0 pointer-events-none group-hover:opacity-100 group-hover:pointer-events-auto focus-within:opacity-100 focus-within:pointer-events-auto"
                }`}
                data-testid="assistant-message-actions"
              >
                <MessageCopyActionButton
                  text={assistantCopyText}
                  title="复制回复内容"
                  toastMessage="已复制回复内容"
                  onToast={showToast}
                />
                {!isImSession && (
                  <button
                    type="button"
                    data-testid="msg-action-sidechat"
                    aria-label="侧边追问"
                    title="在侧边对话中继续追问 (Ctrl+;)"
                    onClick={() => useHarnessStore.getState().setModalOpen("sideChat", true)}
                    className="inline-flex items-center gap-1 rounded-md bg-transparent px-2 py-0.5 text-[11px] text-fg-secondary transition hover:bg-hover hover:text-fg"
                  >
                    <MessageSquarePlus className="h-3 w-3 shrink-0" aria-hidden="true" />
                    <span>侧边追问</span>
                  </button>
                )}
                {!isImSession && Boolean(turnUserMsgId) && (
                  <button
                    type="button"
                    data-testid="msg-action-regenerate"
                    aria-label="重新生成"
                    title={isRegenerateBlocked ? "当前回合运行中或等待确认，暂不可重新生成" : "重新生成回复"}
                    disabled={isRegenerateBlocked}
                    onClick={() => {
                      if (!turnUserMsgId) return;
                      actions?.openRegenerateConfirm({
                        messageId: message.id,
                        userMessageId: turnUserMsgId
                      });
                    }}
                    className="inline-flex items-center gap-1 rounded-md bg-transparent px-2 py-0.5 text-[11px] text-fg-secondary transition hover:bg-hover hover:text-fg disabled:cursor-not-allowed disabled:opacity-40"
                  >
                    <RotateCcw className="h-3 w-3 shrink-0" aria-hidden="true" />
                    <span>重新生成</span>
                  </button>
                )}
                {!isImSession && Boolean(turnUserMsgId || resolvedCheckpointId) && (
                  <button
                    type="button"
                    data-testid="msg-action-rewind"
                    aria-label={hasSubsequentTurns && resolvedCheckpointId ? "回退到此检查点" : "撤销本回合"}
                    title={
                      isActionBusy
                        ? "当前回合运行中，暂不可回退"
                        : hasSubsequentTurns && resolvedCheckpointId
                          ? "回退到此检查点"
                          : "撤销本回合"
                    }
                    disabled={isActionBusy}
                    onClick={triggerRewind}
                    className="inline-flex items-center gap-1 rounded-md bg-transparent px-2 py-0.5 text-[11px] text-fg-secondary transition hover:bg-hover hover:text-fg disabled:cursor-not-allowed disabled:opacity-40"
                  >
                    <Undo2 className="h-3 w-3 shrink-0" aria-hidden="true" />
                    <span>{hasSubsequentTurns && resolvedCheckpointId ? "回退" : "撤销"}</span>
                  </button>
                )}
                {isImSession && !storeMsg?.optimistic && !storeMsg?.isNotice && (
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
                      onClick={() =>
                        void useHarnessStore.getState().openThread(storeMsg?.threadRootId || message.id)
                      }
                      className="inline-flex items-center gap-1 rounded-md bg-transparent px-2 py-0.5 text-[11px] text-fg-secondary transition hover:bg-hover hover:text-fg"
                    >
                      <MessageSquare className="h-3 w-3 shrink-0" aria-hidden="true" />
                      <span>话题</span>
                    </button>
                  </>
                )}
                {!isImSession && Boolean(turnUserMsgId || resolvedCheckpointId) && actions?.canFork !== false && (
                  <button
                    type="button"
                    data-testid="msg-action-fork"
                    aria-label="从此分叉"
                    title={isActionBusy ? "当前回合运行中，暂不可分叉" : "从此检查点分叉新会话"}
                    disabled={isActionBusy}
                    onClick={() =>
                      actions?.forkFromMessage({
                        messageId: message.id,
                        userMessageId: turnUserMsgId,
                        checkpointId: resolvedCheckpointId
                      })
                    }
                    className="inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[11px] transition hover:bg-hover hover:text-fg disabled:cursor-not-allowed disabled:opacity-40 text-fg-secondary bg-transparent"
                  >
                    <GitBranch className="h-3 w-3 shrink-0" aria-hidden="true" />
                    <span>从此分叉</span>
                  </button>
                )}
              </div>
            )}
          </div>
        );
      })()}
    </div>
    </>
  );
};
