import React from "react";
import { ArrowUp, Send, Square } from "lucide-react";
import type { BotTicketCard } from "@tracking-harness/protocol";
import { Button } from "../../primitives/index.js";
import type { ImRightPanelTab, UiBotRouterActivity } from "../../store/useHarnessStore.js";
import type { SendShortcutMode } from "../../utils/preferences.js";
import { getTicketStateDisplay } from "../../utils/superagent-labels.js";

export interface ComposerActionClusterProps {
  stopMenuRootRef: React.RefObject<HTMLDivElement | null>;
  canControlRunningConversation: boolean;
  hasText: boolean;
  hasPendingAttachments: boolean;
  isCloudImSession: boolean;
  botRouterStates: UiBotRouterActivity[];
  activeRunningTickets: BotTicketCard[];
  isRemoteReadOnly: boolean;
  isCloudOfflineReadOnly: boolean;
  stopMenuOpen: boolean;
  setStopMenuOpen: React.Dispatch<React.SetStateAction<boolean>>;
  isAwaitingInterrupt: boolean;
  canRunSlashWhileAwaiting: boolean;
  sendShortcut: SendShortcutMode;
  sendDisabled: boolean;
  submitSteer: () => Promise<void>;
  abortRun: (target?: { botId?: string; ticketId?: string }) => Promise<void>;
  stopBotTicket: (botId: string, ticketId: string) => Promise<void>;
  openImRightPanelTab: (tab: ImRightPanelTab) => void;
  handleSendButtonClick: (e: React.MouseEvent<HTMLButtonElement>) => void;
  showToast: (msg: string) => void;
}

/**
 * 输入胶囊右侧动作按钮簇：正常发送按钮、运行中补充指令 + 停止按钮及 Bot 多工单选择停止浮层。
 * @author ding.shichen
 */
export const ComposerActionCluster: React.FC<ComposerActionClusterProps> = ({
  stopMenuRootRef,
  canControlRunningConversation,
  hasText,
  hasPendingAttachments,
  isCloudImSession,
  botRouterStates,
  activeRunningTickets,
  isRemoteReadOnly,
  isCloudOfflineReadOnly,
  stopMenuOpen,
  setStopMenuOpen,
  isAwaitingInterrupt,
  canRunSlashWhileAwaiting,
  sendShortcut,
  sendDisabled,
  submitSteer,
  abortRun,
  stopBotTicket,
  openImRightPanelTab,
  handleSendButtonClick,
  showToast
}) => (
  <div ref={stopMenuRootRef} className="relative flex shrink-0 items-center gap-2">
    {canControlRunningConversation ? (
      <>
        {hasText && (
          <Button
            variant="ghost"
            size="icon"
            aria-label="发送补充指令"
            title="发送补充指令"
            onClick={() => void submitSteer()}
          >
            <Send className="h-3.5 w-3.5" aria-hidden="true" />
          </Button>
        )}
        <Button
          variant="primary"
          size="xs"
          pill
          data-testid="composer-stop-btn"
          aria-label="停止"
          title="停止"
          onClick={() => {
            void abortRun().catch((err) => {
              showToast(`停止失败：${err instanceof Error ? err.message : String(err)}`);
            });
          }}
          className="h-8 w-8 shrink-0 p-0"
        >
          <Square className="h-3.5 w-3.5 fill-current" aria-hidden="true" />
        </Button>
      </>
    ) : isCloudImSession &&
      (botRouterStates.length > 0 || activeRunningTickets.length > 0) &&
      !isRemoteReadOnly &&
      !isCloudOfflineReadOnly &&
      !hasText &&
      !hasPendingAttachments ? (
      <>
        {stopMenuOpen && activeRunningTickets.length > 1 && (
          <div
            role="menu"
            aria-label="选择要停止的任务"
            data-testid="composer-stop-menu"
            className="absolute bottom-10 right-0 z-40 w-72 rounded-xl border border-strong bg-elevated p-2 text-xs shadow-popover"
          >
            <div className="flex items-center justify-between px-1.5 pb-1.5 text-[11px] font-medium text-fg-muted border-b border-subtle">
              <span>当前有 {activeRunningTickets.length} 项执行中任务</span>
              <button
                type="button"
                data-testid="composer-stop-open-tasks-btn"
                onClick={() => {
                  setStopMenuOpen(false);
                  openImRightPanelTab("tasks");
                }}
                className="text-accent hover:opacity-85"
              >
                前往任务页
              </button>
            </div>
            <div className="slim-scroll mt-1.5 max-h-48 space-y-1 overflow-y-auto">
              {activeRunningTickets.map((ticket) => (
                <div
                  key={ticket.ticketId}
                  className="flex items-center justify-between gap-2 rounded-lg px-2 py-1.5 hover:bg-hover"
                >
                  <div className="min-w-0 flex-1">
                    <div className="truncate font-medium text-fg">{ticket.title}</div>
                    <div className="truncate text-[10.5px] text-fg-muted">
                      {ticket.botName} · {getTicketStateDisplay(ticket.state).label}
                    </div>
                  </div>
                  <button
                    type="button"
                    data-testid={`composer-stop-ticket-${ticket.ticketId}`}
                    onClick={() => {
                      void stopBotTicket(ticket.botId, ticket.ticketId);
                      if (activeRunningTickets.length <= 2) {
                        setStopMenuOpen(false);
                      }
                    }}
                    className="shrink-0 rounded-md border border-subtle bg-sidebar px-2 py-0.5 text-[11px] font-medium text-fg hover:bg-active"
                  >
                    停止
                  </button>
                </div>
              ))}
            </div>
            <div className="mt-1.5 border-t border-subtle pt-1.5">
              <button
                type="button"
                data-testid="composer-stop-all-btn"
                onClick={() => {
                  setStopMenuOpen(false);
                  void abortRun();
                }}
                className="flex w-full items-center justify-center rounded-lg px-2 py-1.5 text-[11px] font-medium text-danger transition hover:bg-danger/10"
              >
                全部停止（{activeRunningTickets.length}）
              </button>
            </div>
          </div>
        )}
        <Button
          variant="primary"
          size="xs"
          pill
          data-testid="composer-stop-btn"
          aria-label="停止"
          aria-expanded={activeRunningTickets.length > 1 ? stopMenuOpen : undefined}
          title="停止"
          onClick={() => {
            if (activeRunningTickets.length > 1) {
              setStopMenuOpen((v) => !v);
              return;
            }
            if (activeRunningTickets.length === 1) {
              const only = activeRunningTickets[0]!;
              void abortRun({ botId: only.botId, ticketId: only.ticketId });
              return;
            }
            const thinkingBotIds = Array.from(
              new Set(botRouterStates.map((item) => item.botId))
            );
            if (thinkingBotIds.length === 1) {
              void abortRun({ botId: thinkingBotIds[0]! });
            } else {
              void abortRun();
            }
          }}
          className="h-8 w-8 shrink-0 p-0"
        >
          <Square className="h-3.5 w-3.5 fill-current" />
        </Button>
      </>
    ) : (
      <Button
        variant="primary"
        size="xs"
        pill
        aria-label="发送消息"
        title={
          isAwaitingInterrupt && !canRunSlashWhileAwaiting
            ? "请先处理上方的待确认提示后再继续"
            : sendShortcut === "ctrl_enter"
              ? "发送消息 (Ctrl+Enter)"
              : "发送消息 (Enter)"
        }
        disabled={sendDisabled}
        onClick={handleSendButtonClick}
        className="h-8 w-8 shrink-0 p-0 disabled:opacity-35"
      >
        <ArrowUp className="h-4 w-4" />
      </Button>
    )}
  </div>
);
