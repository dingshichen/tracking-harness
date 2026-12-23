import React, { useEffect, useMemo, useState } from "react";
import {
  useShallow
} from "zustand/react/shallow";
import {
  AlertTriangle,
  ChevronDown,
  ChevronRight,
  Minimize2,
  Plug,
  RotateCcw,
  Settings,
  X
} from "lucide-react";
import {
  type BotAvatar,
  isCloudOneClickMcpServer
} from "@tracking-harness/protocol";
import {
  useHarnessStore
} from "../../store/useHarnessStore.js";
import {
  BotAvatarView
} from "../BotAvatar.js";
import {
  isTicketActivelyRunning
} from "../../utils/superagent-labels.js";
import {
  formatSessionErrorDisplay
} from "../../utils/session-error.js";
import {
  formatMcpWarningDisplay
} from "../../utils/mcp-warning-format.js";

/**
 * 云端 Bot 对话与群聊中的实时思考/执行状态栏（聚合 Router 状态与进行中的 Worker 工单）。
 * @author ding.shichen
 */
export const BotActivityStatusBar: React.FC = () => {
  const executionMode = useHarnessStore((s) => s.executionMode);
  const activeSession = useHarnessStore(
    useShallow((s) => s.sessions.find((item) => item.id === s.activeSessionId))
  );
  const messages = useHarnessStore((s) => s.messages);
  const bots = useHarnessStore((s) => s.bots);
  const botRouterStates = useHarnessStore((s) => s.botRouterStates);
  const sessionTickets = useHarnessStore((s) => s.sessionTickets);
  const openImRightPanelTab = useHarnessStore((s) => s.openImRightPanelTab);

  if (
    executionMode !== "cloud" ||
    !activeSession ||
    (activeSession.kind !== "bot_dm" && activeSession.kind !== "group")
  ) {
    return null;
  }

  // 当时间线已经在进行中并渲染了具体工具或过程行时，不再重复叠出泛化的「思考中…」（#353）
  const activeLiveBotIds = new Set<string>();
  const activeToolTicketIds = new Set<string>();
  let hasAnonymousLiveActivity = false;
  for (const m of messages) {
    if (m.role !== "assistant") continue;
    const hasRunningTool = m.toolCalls.some((tc) => tc.status === "running");
    const hasLiveActivity =
      hasRunningTool ||
      Boolean(
        m.isStreaming &&
          (m.toolCalls.length > 0 ||
            Boolean(m.reasoning?.trim()) ||
            m.segments?.some((seg) => seg.kind === "activity" && !seg.completedAt) ||
            !m.text.trim())
      );
    if (!hasLiveActivity) continue;
    if (hasRunningTool && m.ticketId) {
      activeToolTicketIds.add(m.ticketId);
    }
    const bid =
      m.sender?.kind === "bot"
        ? m.sender.id
        : activeSession.kind === "bot_dm"
          ? activeSession.botId
          : undefined;
    if (bid) {
      activeLiveBotIds.add(bid);
    } else {
      hasAnonymousLiveActivity = true;
    }
  }

  const activeTickets = sessionTickets.filter(
    (t) => isTicketActivelyRunning(t) && !activeToolTicketIds.has(t.ticketId)
  );
  const filteredRouterStates = hasAnonymousLiveActivity
    ? []
    : botRouterStates.filter((r) => !activeLiveBotIds.has(r.botId));

  if (filteredRouterStates.length === 0 && activeTickets.length === 0) {
    return null;
  }

  const botEntries = new Map<
    string,
    { botId: string; name: string; avatar?: BotAvatar }
  >();
  for (const item of filteredRouterStates) {
    const liveBot = bots.find((b) => b.id === item.botId);
    botEntries.set(item.botId, {
      botId: item.botId,
      name: liveBot?.name || item.botName,
      avatar: liveBot?.avatar
    });
  }
  for (const t of activeTickets) {
    if (!botEntries.has(t.botId)) {
      const liveBot = bots.find((b) => b.id === t.botId);
      botEntries.set(t.botId, {
        botId: t.botId,
        name: liveBot?.name || t.botName,
        avatar: liveBot?.avatar
      });
    }
  }
  const uniqueBots = Array.from(botEntries.values());
  const statusText =
    activeTickets.length > 0
      ? `${uniqueBots.map((b) => b.name).join("、")} 正在执行 ${activeTickets.length} 项任务…`
      : `${uniqueBots.map((b) => b.name).join("、")} 思考中…`;

  return (
    <div
      role="status"
      aria-live="polite"
      data-testid="bot-activity-status-bar"
      className="my-1.5 flex items-center gap-2 px-1 text-xs text-fg-muted"
    >
      <span className="flex shrink-0 items-center -space-x-1" aria-hidden="true">
        {uniqueBots.slice(0, 3).map((item) => (
          <BotAvatarView
            key={item.botId}
            avatar={item.avatar}
            name={item.name}
            size="xs"
            className="ring-1 ring-canvas"
          />
        ))}
      </span>
      <span className="truncate">{statusText}</span>
      {activeTickets.length > 0 && (
        <button
          type="button"
          data-testid="bot-activity-open-tasks-btn"
          onClick={() => openImRightPanelTab("tasks")}
          className="shrink-0 font-medium text-accent hover:opacity-85"
        >
          查看任务
        </button>
      )}
    </div>
  );
};

/**
 * 会话或回合执行失败时在对话流尾部渲染的温暖低对比度语义化错误卡片（role="alert"），
 * 展示错误码、可读消息与非侵入式恢复引导。
 *
 * @author ding.shichen
 */
export const SessionErrorCard: React.FC = () => {
  const sessionError = useHarnessStore((s) => s.sessionError);
  const messages = useHarnessStore((s) => s.messages);
  const composerText = useHarnessStore((s) => s.composerText);
  const activeSessionId = useHarnessStore((s) => s.activeSessionId);
  const compactingSessionId = useHarnessStore((s) => s.compactingSessionId);
  const openSettings = useHarnessStore((s) => s.openSettings);
  const clearSessionError = useHarnessStore((s) => s.clearSessionError);
  const sendMessage = useHarnessStore((s) => s.sendMessage);
  const regenerateMessage = useHarnessStore((s) => s.regenerateMessage);
  const editAndResendMessage = useHarnessStore((s) => s.editAndResendMessage);
  const compactSession = useHarnessStore((s) => s.compactSession);
  const [detailOpen, setDetailOpen] = useState(false);
  const [actionBusy, setActionBusy] = useState(false);

  useEffect(() => {
    setDetailOpen(false);
    setActionBusy(false);
  }, [sessionError?.code, sessionError?.message]);

  if (!sessionError) return null;

  const formatted = formatSessionErrorDisplay(sessionError);
  const lastUserMessage = [...messages].reverse().find((m) => m.role === "user");
  const lastAssistantForTurn = lastUserMessage
    ? [...messages]
        .reverse()
        .find(
          (m) =>
            m.role === "assistant" &&
            !m.optimistic &&
            (m.turnUserMessageId === lastUserMessage.id ||
              messages.indexOf(m) > messages.indexOf(lastUserMessage))
        )
    : undefined;
  const retryTextFallback = composerText.trim();
  const canRetryInPlace = Boolean(lastUserMessage || retryTextFallback);
  const isCompacting = Boolean(activeSessionId && compactingSessionId === activeSessionId);

  const handleRetry = async () => {
    if (actionBusy) return;
    setActionBusy(true);
    try {
      clearSessionError();
      if (
        !lastUserMessage ||
        lastUserMessage.optimistic ||
        sessionError.code === "SEND_MESSAGE_ERROR"
      ) {
        const textToSend = (lastUserMessage?.text || retryTextFallback).trim();
        if (textToSend) {
          await sendMessage(textToSend);
        }
        return;
      }
      if (lastAssistantForTurn) {
        await regenerateMessage({
          messageId: lastAssistantForTurn.id,
          userMessageId: lastUserMessage.id,
          restoreFiles: false
        });
      } else {
        await editAndResendMessage({
          messageId: lastUserMessage.id,
          content: lastUserMessage.text,
          attachments: lastUserMessage.attachments,
          restoreFiles: false
        });
      }
    } finally {
      setActionBusy(false);
    }
  };

  const handleCompact = async () => {
    if (actionBusy || isCompacting) return;
    setActionBusy(true);
    try {
      const ok = await compactSession();
      if (ok) {
        clearSessionError();
      }
    } finally {
      setActionBusy(false);
    }
  };

  const primaryActionBtnClass =
    "inline-flex items-center gap-1.5 rounded-lg border border-diff-del-fg/35 bg-diff-del-fg/15 px-2.5 py-1 text-[11px] font-medium text-fg outline-none transition hover:bg-diff-del-fg/25 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/70 disabled:cursor-not-allowed disabled:opacity-50";
  const secondaryActionBtnClass =
    "inline-flex items-center gap-1 rounded-lg px-2 py-1 text-[11px] font-medium text-fg-secondary outline-none transition hover:bg-diff-del-fg/15 hover:text-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/70";

  return (
    <div
      role="alert"
      data-testid="session-error-card"
      data-primary-action={formatted.primaryAction}
      className="mx-auto my-3 w-full max-w-[740px] rounded-2xl border border-diff-del-fg/45 bg-diff-del-bg px-4 py-3 text-xs text-fg"
    >
      <div className="flex items-start justify-between gap-3">
        <div className="flex min-w-0 flex-1 items-start gap-2.5">
          <AlertTriangle
            className="mt-0.5 h-4 w-4 shrink-0 text-diff-del-fg"
            aria-hidden="true"
          />
          <div className="min-w-0 flex-1 space-y-1.5">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-[13px] font-semibold text-diff-del-fg">
                {formatted.title}
              </span>
            </div>
            <p
              data-testid="session-error-message"
              className="break-words text-[12.5px] leading-relaxed text-fg"
            >
              {formatted.summary}
            </p>
            <p
              data-testid="session-error-guidance"
              className="text-[11.5px] leading-relaxed text-fg-secondary"
            >
              {formatted.guidance}
            </p>
            <div
              data-testid="session-error-actions"
              className="flex flex-wrap items-center gap-2 pt-1"
            >
              {formatted.primaryAction === "retry" && canRetryInPlace && (
                <button
                  type="button"
                  data-testid="session-error-retry-btn"
                  disabled={actionBusy}
                  onClick={() => void handleRetry()}
                  className={primaryActionBtnClass}
                >
                  <RotateCcw className="h-3 w-3" aria-hidden="true" />
                  <span>重试</span>
                </button>
              )}
              {formatted.primaryAction === "compact" && (
                <button
                  type="button"
                  data-testid="session-error-compact-btn"
                  disabled={actionBusy || isCompacting || !activeSessionId}
                  onClick={() => void handleCompact()}
                  className={primaryActionBtnClass}
                >
                  <Minimize2 className="h-3 w-3" aria-hidden="true" />
                  <span>{isCompacting ? "压缩中…" : "压缩上下文"}</span>
                </button>
              )}
              {formatted.primaryAction === "settings" ? (
                <button
                  type="button"
                  data-testid="session-error-settings-btn"
                  onClick={() => openSettings("providers")}
                  className={primaryActionBtnClass}
                >
                  <Settings className="h-3 w-3" aria-hidden="true" />
                  <span>打开设置</span>
                </button>
              ) : (
                <button
                  type="button"
                  data-testid="session-error-settings-btn"
                  onClick={() => openSettings("providers")}
                  className={
                    formatted.primaryAction === "retry" && !canRetryInPlace
                      ? primaryActionBtnClass
                      : secondaryActionBtnClass
                  }
                >
                  <Settings className="h-3 w-3" aria-hidden="true" />
                  <span>打开设置</span>
                </button>
              )}
              {formatted.hasDetail && (
                <button
                  type="button"
                  data-testid="session-error-detail-toggle"
                  aria-expanded={detailOpen}
                  onClick={() => setDetailOpen((prev) => !prev)}
                  className={secondaryActionBtnClass}
                >
                  {detailOpen ? (
                    <ChevronDown className="h-3 w-3" aria-hidden="true" />
                  ) : (
                    <ChevronRight className="h-3 w-3" aria-hidden="true" />
                  )}
                  <span>详情</span>
                </button>
              )}
            </div>
            {detailOpen && formatted.hasDetail && (
              <div
                data-testid="session-error-detail"
                className="mt-2 space-y-1.5 rounded-xl border border-subtle bg-elevated/85 px-3 py-2 text-[11px] text-fg-secondary"
              >
                {formatted.detailCode && (
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="text-fg-muted">错误码：</span>
                    <code
                      data-testid="session-error-code"
                      className="font-code rounded bg-sidebar px-1.5 py-0.5 text-[10.5px] text-fg"
                    >
                      {formatted.detailCode}
                    </code>
                  </div>
                )}
                {formatted.detailMessage && (
                  <pre
                    data-testid="session-error-raw-message"
                    className="font-code max-h-36 overflow-auto whitespace-pre-wrap break-all text-[10.5px] leading-relaxed text-fg-secondary"
                  >
                    {formatted.detailMessage}
                  </pre>
                )}
              </div>
            )}
          </div>
        </div>
        <button
          type="button"
          aria-label="关闭错误提示"
          title="关闭错误提示"
          onClick={clearSessionError}
          className="shrink-0 rounded-lg p-1 text-fg-secondary transition hover:bg-hover"
        >
          <X className="h-3.5 w-3.5" aria-hidden="true" />
        </button>
      </div>
    </div>
  );
};

/**
 * MCP 连接器运行时装载失败提醒卡片：仅在存在失败连接器时渲染，展示中文故障摘要、默认折叠的原始详情与重试入口。
 *
 * @author ding.shichen
 */
export const McpRuntimeWarningCard: React.FC = () => {
  const mcpWarnings = useHarnessStore((s) => s.mcpWarnings);
  const executionMode = useHarnessStore((s) => s.executionMode);
  const settings = useHarnessStore((s) => s.settings);
  const openSettings = useHarnessStore((s) => s.openSettings);
  const clearMcpWarnings = useHarnessStore((s) => s.clearMcpWarnings);
  const testMcpServer = useHarnessStore((s) => s.testMcpServer);
  const showToast = useHarnessStore((s) => s.showToast);
  const [detailOpen, setDetailOpen] = useState(false);
  const [retrying, setRetrying] = useState(false);

  const isCloudMode = executionMode === "cloud";
  const visibleWarnings = useMemo(() => {
    if (!isCloudMode) return mcpWarnings;
    const serverById = new Map((settings?.mcpServers ?? []).map((srv) => [srv.id, srv]));
    return mcpWarnings.filter((item) => {
      const matched = serverById.get(item.serverId);
      return Boolean(matched && isCloudOneClickMcpServer(matched));
    });
  }, [isCloudMode, mcpWarnings, settings?.mcpServers]);

  const warningSignature = visibleWarnings.map((w) => `${w.serverId}:${w.error}`).join("|");
  useEffect(() => {
    setDetailOpen(false);
  }, [warningSignature]);

  if (visibleWarnings.length === 0) return null;

  const formattedItems = visibleWarnings.map((item) => ({
    ...item,
    formatted: formatMcpWarningDisplay(item.error)
  }));
  const hasAnyRawDetail = formattedItems.some((item) => item.formatted.hasDetail);

  const titleText =
    visibleWarnings.length === 1
      ? isCloudMode
        ? `连接「${visibleWarnings[0]!.serverName}」不可用`
        : `MCP 连接器「${visibleWarnings[0]!.serverName}」不可用`
      : isCloudMode
        ? `${visibleWarnings.length} 个连接不可用`
        : `${visibleWarnings.length} 个 MCP 连接器不可用`;

  const handleRetryAll = async () => {
    if (retrying) return;
    setRetrying(true);
    try {
      const results = await Promise.all(
        visibleWarnings.map((item) =>
          testMcpServer({ id: item.serverId }).catch(() => ({ ok: false as const }))
        )
      );
      const recoveredCount = results.filter((r) => r.ok).length;
      if (recoveredCount === visibleWarnings.length) {
        showToast(isCloudMode ? "连接已恢复" : "MCP 连接器已恢复连接");
      } else if (recoveredCount > 0) {
        showToast(`已恢复 ${recoveredCount} 个连接，仍有部分连接不可用`);
      } else {
        showToast("重试连接失败，请查看详情或前往设置检查");
      }
    } finally {
      setRetrying(false);
    }
  };

  return (
    <div
      role="alert"
      data-testid="mcp-runtime-warning-card"
      className="mx-auto my-3 w-full max-w-[740px] rounded-2xl px-4 py-3 text-xs bg-status-warn-bg border border-strong text-fg"
    >
      <div className="flex items-start justify-between gap-3">
        <div className="flex min-w-0 flex-1 items-start gap-2.5">
          <Plug
            className="mt-0.5 h-4 w-4 shrink-0 text-status-warn-fg"
            aria-hidden="true"
          />
          <div className="min-w-0 flex-1 space-y-1.5">
            <div className="text-[13px] font-semibold text-status-warn-fg">
              {titleText}
            </div>
            <ul className="space-y-1 text-[12px] leading-relaxed text-fg">
              {formattedItems.map((item) => (
                <li key={item.serverId} className="break-words">
                  {formattedItems.length > 1 && (
                    <span className="font-medium">{item.serverName}：</span>
                  )}
                  <span data-testid={`mcp-warning-summary-${item.serverId}`}>
                    {item.formatted.summary}
                  </span>
                </li>
              ))}
            </ul>
            <div className="flex flex-wrap items-center gap-2 pt-0.5">
              <button
                type="button"
                data-testid="mcp-warning-retry-btn"
                disabled={retrying}
                onClick={() => void handleRetryAll()}
                className="inline-flex items-center gap-1 rounded-lg px-2.5 py-1 text-[11px] font-medium outline-none transition hover:bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/70 disabled:cursor-not-allowed disabled:opacity-50 bg-elevated border border-strong text-fg"
              >
                <RotateCcw className={`h-3 w-3 ${retrying ? "animate-spin" : ""}`} aria-hidden="true" />
                <span>{retrying ? "重试中..." : "重试"}</span>
              </button>
              <button
                type="button"
                data-testid="mcp-warning-settings-btn"
                onClick={() => openSettings("mcp")}
                className="inline-flex items-center gap-1 rounded-lg px-2 py-1 text-[11px] font-medium outline-none transition hover:bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/70 text-fg-secondary hover:text-fg"
              >
                <Settings className="h-3 w-3" aria-hidden="true" />
                <span>打开设置</span>
              </button>
              {hasAnyRawDetail && (
                <button
                  type="button"
                  data-testid="mcp-warning-detail-toggle"
                  aria-expanded={detailOpen}
                  onClick={() => setDetailOpen((prev) => !prev)}
                  className="inline-flex items-center gap-1 rounded-lg px-2 py-1 text-[11px] font-medium outline-none transition hover:bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/70 text-fg-secondary hover:text-fg"
                >
                  {detailOpen ? (
                    <ChevronDown className="h-3 w-3" aria-hidden="true" />
                  ) : (
                    <ChevronRight className="h-3 w-3" aria-hidden="true" />
                  )}
                  <span>查看详情</span>
                </button>
              )}
            </div>
            {detailOpen && hasAnyRawDetail && (
              <div
                data-testid="mcp-warning-detail"
                className="mt-1.5 space-y-1.5 rounded-xl border border-subtle bg-elevated/85 px-3 py-2 text-[11px] text-fg-secondary"
              >
                {formattedItems
                  .filter((item) => item.formatted.hasDetail)
                  .map((item) => (
                    <div key={`raw:${item.serverId}`} className="space-y-0.5">
                      {formattedItems.length > 1 && (
                        <div className="font-medium text-fg">{item.serverName}</div>
                      )}
                      <pre
                        data-testid="mcp-warning-raw-error"
                        className="font-code max-h-36 overflow-auto whitespace-pre-wrap break-all text-[10.5px] leading-relaxed text-fg-secondary"
                      >
                        {item.formatted.rawDetail}
                      </pre>
                    </div>
                  ))}
              </div>
            )}
          </div>
        </div>
        <button
          type="button"
          aria-label="关闭提醒"
          title="关闭提醒"
          onClick={clearMcpWarnings}
          className="shrink-0 rounded-lg p-1 transition hover:bg-hover text-fg-secondary"
        >
          <X className="h-3.5 w-3.5" aria-hidden="true" />
        </button>
      </div>
    </div>
  );
};
