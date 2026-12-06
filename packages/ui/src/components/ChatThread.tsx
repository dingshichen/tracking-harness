import React, { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import {
  MessagePrimitive,
  ThreadPrimitive,
  useAuiState,
  type ToolCallMessagePartProps
} from "@assistant-ui/react";
import {
  Activity,
  AlertTriangle,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Circle,
  Clock,
  Copy,
  CornerUpLeft,
  EyeOff,
  FileDiff,
  Folder,
  GitBranch,
  Globe,
  Loader2,
  MessageSquare,
  Monitor,
  MonitorPlay,
  Pencil,
  Plug,
  RotateCcw,
  SlidersHorizontal,
  Sparkles,
  X,
  XCircle
} from "lucide-react";
import type {
  AttachmentRef,
  BotAvatar,
  ClarifyingQuestion,
  FileDiffRecord,
  PermissionMode
} from "@tracking-harness/protocol";
import {
  classifyLibraryCategoryFromPath,
  collapseLatestFinalArtifacts,
  collapseLatestFinalFiles,
  filterFinalArtifacts,
  getEnabledModels,
  inferMimeTypeFromFilename,
  isCloudOneClickMcpServer,
  isExcludedLibraryFilePath,
  normalizeLibraryFilePath,
  resolveArtifactDeliverableKey,
  resolveFileDeliverableKey,
  type SessionLibraryFileRecord
} from "@tracking-harness/protocol";
import type { IPlatformBridge } from "../bridge/platform-bridge.js";
import {
  formatDurationCompact,
  formatPermissionModeLabel,
  formatTakeoverReasonLabel,
  formatTakeoverTargetLabel
} from "../utils/labels.js";
import {
  isAwaitingInterruptStatus,
  isBotOrGroupSession,
  resolveActiveSession,
  resolveMessageTimelineSegments,
  resolveRightPaneVisibility,
  resolveSessionControlRole,
  useHarnessStore,
  type PendingInterruptState,
  type UiChatMessage,
  type UiTimelineSegment,
  type UiToolCallRecord
} from "../store/useHarnessStore.js";
import {
  AgentActivityBar,
  buildToolReadableDetailLines,
  formatToolSingleLineAction
} from "./AgentActivityBar.js";
import { BotAttentionCards } from "./AttentionCard.js";
import { BotAvatarView, GroupAvatarView, ParticipantAvatarView } from "./BotAvatar.js";
import { isTicketActivelyRunning } from "../utils/superagent-labels.js";
import { copyTextToClipboard, useOptionalContextMenu } from "./ContextMenu.js";
import {
  buildArtifactCardSubtitle,
  buildFileCardSubtitle,
  ChatArtifactCard
} from "./ChatArtifactCard.js";
import { FileTypeIcon } from "./FileTypeIcon.js";
import { LinkifiedText, MarkdownContent } from "./MarkdownContent.js";
import { ModalBackdrop } from "./Modals.js";
import {
  Badge,
  Button,
  ChatThreadSkeleton,
  SKELETON_SHOW_DELAY_MS,
  useDelayedVisible
} from "../primitives/index.js";
import { buildArtifactExportFileName } from "../utils/artifact-export.js";
import { formatCompactTokens } from "../utils/context-metrics.js";

const UserMessageTextPart: React.FC<{ text: string }> = ({ text }) => {
  if (!text.trim()) return null;
  return <p className="whitespace-pre-line"><LinkifiedText text={text} /></p>;
};

const EditorialTextPart: React.FC<{ text: string }> = ({ text }) => {
  if (!text.trim()) return null;
  return (
    <div
      data-testid="editorial-prose-block"
      className="leading-[1.72] text-fg text-prose"
    >
      <MarkdownContent content={text} />
    </div>
  );
};

const ImMessageTextPart: React.FC<{ text: string }> = ({ text }) => {
  if (!text.trim()) return null;
  return (
    <div
      data-testid="im-message-prose"
      className="leading-relaxed text-fg text-chat-user"
    >
      <MarkdownContent content={text} />
    </div>
  );
};

export type ToolCallCapsuleProps = Pick<
  ToolCallMessagePartProps,
  "toolCallId" | "toolName" | "args" | "result" | "isError" | "status" | "interrupt"
> &
  Partial<
    Omit<
      ToolCallMessagePartProps,
      "toolCallId" | "toolName" | "args" | "result" | "isError" | "status" | "interrupt"
    >
  > & {
    allowSummaryHide?: boolean;
  };

export const ToolCallCapsule: React.FC<ToolCallCapsuleProps> = ({
  toolCallId,
  toolName,
  args,
  result,
  isError,
  status,
  interrupt,
  allowSummaryHide = true
}) => {
  const density = useHarnessStore((s) => s.viewDensity);
  const effectiveDensity = allowSummaryHide ? density : "normal";
  const [expanded, setExpanded] = useState(false);
  const [showRawJson, setShowRawJson] = useState(false);

  const isAwaitingInput = status.type === "requires-action" && Boolean(interrupt);
  const isRunning = status.type === "running";

  const parsedWebPayload = useMemo(() => {
    if (toolName !== "web_search" && toolName !== "web_fetch") return null;
    if (result === undefined || result === null) return null;
    try {
      const obj =
        typeof result === "string"
          ? (JSON.parse(result) as Record<string, unknown>)
          : (result as Record<string, unknown>);
      return obj && typeof obj === "object" ? obj : null;
    } catch {
      return null;
    }
  }, [toolName, result]);

  const webErrorText =
    parsedWebPayload && parsedWebPayload.ok === false && typeof parsedWebPayload.error === "string"
      ? parsedWebPayload.error
      : null;

  const isFailed =
    !isRunning &&
    !isAwaitingInput &&
    (Boolean(isError) || status.type === "incomplete" || Boolean(webErrorText));

  const tcRecord = useMemo<UiToolCallRecord>(
    () => ({
      toolCallId,
      toolName,
      args: (args ?? {}) as Record<string, unknown>,
      category: "system",
      result:
        result === undefined || result === null
          ? undefined
          : typeof result === "string"
            ? result
            : JSON.stringify(result),
      isError,
      status: isRunning ? "running" : "complete"
    }),
    [args, isError, isRunning, result, toolCallId, toolName]
  );

  const stepHeaderTitle = useMemo(() => {
    if (toolName === "web_search") {
      const q = typeof args?.query === "string" ? args.query.trim() : "";
      return q ? `网页搜索 · "${q}"` : "网页搜索";
    }
    if (toolName === "web_fetch") {
      const rawUrl = typeof args?.url === "string" ? args.url.trim() : "";
      if (rawUrl) {
        try {
          const host = new URL(rawUrl).hostname;
          return `网页抓取 · ${host}`;
        } catch {
          return `网页抓取 · ${rawUrl}`;
        }
      }
      return "网页抓取";
    }
    return formatToolSingleLineAction(tcRecord, isRunning);
  }, [toolName, args, tcRecord, isRunning]);

  const readableDetailLines = useMemo(
    () => buildToolReadableDetailLines(tcRecord, isAwaitingInput, isRunning),
    [isAwaitingInput, isRunning, tcRecord]
  );

  // Summary 视图折叠常规工具胶囊，但保留失败与等待用户决策的工具调用以便及时排查或操作；Bot/群聊禁用摘要隐藏 (#364)
  if (effectiveDensity === "summary" && !isFailed && !isAwaitingInput) return null;
  const isVerbose = effectiveDensity === "verbose" || expanded;

  const toolStatusAttr = isAwaitingInput
    ? "awaiting-input"
    : isRunning
      ? "running"
      : isFailed
        ? "error"
        : "complete";

  const webSearchResults =
    toolName === "web_search" &&
    parsedWebPayload &&
    Array.isArray(parsedWebPayload.results)
      ? (parsedWebPayload.results as Array<{
          title?: string;
          url?: string;
          snippet?: string;
          summary?: string;
          score?: number;
        }>)
      : null;

  const webFetchDoc =
    toolName === "web_fetch" &&
    parsedWebPayload &&
    parsedWebPayload.ok !== false &&
    typeof parsedWebPayload.url === "string"
      ? (parsedWebPayload as {
          url: string;
          title?: string;
          content?: string;
          truncated?: boolean;
          totalChars?: number;
          providerName?: string;
        })
      : null;

  return (
    <div
      data-tool-call-id={toolCallId}
      data-tool-name={toolName}
      data-tool-status={toolStatusAttr}
      className="py-0.5 text-xs"
    >
      <button
        type="button"
        aria-expanded={isVerbose}
        onClick={() => setExpanded((v) => !v)}
        className="flex w-full items-center justify-between gap-2 rounded-md py-0.5 text-left transition-colors hover:text-fg"
      >
        <div className="flex min-w-0 items-center gap-2">
          {isAwaitingInput ? (
            <Clock
              className="h-3.5 w-3.5 shrink-0 text-accent"
              aria-hidden="true"
            />
          ) : isRunning ? (
            <Loader2
              className="h-3.5 w-3.5 shrink-0 animate-spin text-accent"
              aria-hidden="true"
            />
          ) : isFailed ? (
            <XCircle
              className="h-3.5 w-3.5 shrink-0 text-diff-del-fg"
              aria-hidden="true"
            />
          ) : toolName === "web_search" || toolName === "web_fetch" ? (
            <Globe
              className="h-3.5 w-3.5 shrink-0 text-accent"
              aria-hidden="true"
            />
          ) : (
            <CheckCircle2
              className="h-3.5 w-3.5 shrink-0 text-diff-add-fg"
              aria-hidden="true"
            />
          )}
          <span
            className={`truncate ${
              isFailed
                ? "font-medium text-diff-del-fg"
                : isAwaitingInput
                  ? "font-medium text-accent"
                  : "text-fg-secondary"
            }`}
          >
            {stepHeaderTitle}
          </span>
          {webSearchResults && !isFailed && (
            <Badge data-testid="web-search-result-count" tone="soft" size="xs" pill>
              {webSearchResults.length} 条结果
            </Badge>
          )}
          {isAwaitingInput && (
            <Badge data-testid="tool-call-awaiting-badge" tone="soft" size="xs" pill>
              等待输入
            </Badge>
          )}
          {isFailed && (
            <Badge
              data-testid="tool-call-failed-badge"
              tone="danger"
              size="xs"
              pill
              className="bg-diff-del-bg text-diff-del-fg"
            >
              失败
            </Badge>
          )}
        </div>
        <span className="shrink-0 text-fg-muted" aria-hidden="true">
          {isVerbose ? (
            <ChevronDown className="h-3 w-3" />
          ) : (
            <ChevronRight className="h-3 w-3" />
          )}
        </span>
      </button>

      {isVerbose && (
        <div className="mt-1 ml-5 space-y-1.5 pb-1 text-[11px]">
          {(webSearchResults || webFetchDoc) && !showRawJson ? (
            <div className="space-y-2">
              {webSearchResults && (
                <div className="space-y-1.5" data-testid="web-search-results-card">
                  {webSearchResults.length === 0 ? (
                    <div className="text-[11px] text-fg-muted">
                      未检索到匹配网页结果。
                    </div>
                  ) : (
                    webSearchResults.map((item, idx) => {
                      let host = "";
                      if (item.url) {
                        try {
                          host = new URL(item.url).hostname;
                        } catch {
                          host = item.url;
                        }
                      }
                      return (
                        <div
                          key={`${item.url ?? idx}`}
                          className="rounded-lg px-2.5 py-2 bg-elevated border border-subtle"
                        >
                          <div className="flex items-center justify-between gap-2">
                            <a
                              href={item.url}
                              target="_blank"
                              rel="noreferrer"
                              className="truncate text-[11.5px] font-medium hover:underline text-accent"
                            >
                              {item.title || item.url}
                            </a>
                            {typeof item.score === "number" && (
                              <span
                                className="font-code shrink-0 text-[10px] text-fg-muted"
                              >
                                相关度 {item.score.toFixed(2)}
                              </span>
                            )}
                          </div>
                          {host && (
                            <div className="font-code truncate text-[10px] text-fg-muted">
                              {host}
                            </div>
                          )}
                          {(item.snippet || item.summary) && (
                            <p
                              className="mt-1 line-clamp-2 text-[11px] leading-relaxed text-fg-secondary"
                            >
                              {item.snippet || item.summary}
                            </p>
                          )}
                        </div>
                      );
                    })
                  )}
                </div>
              )}

              {webFetchDoc && (
                <div
                  className="space-y-1.5 rounded-lg px-2.5 py-2 bg-elevated border border-subtle"
                  data-testid="web-fetch-result-card"
                >
                  <div className="flex items-center justify-between gap-2">
                    <a
                      href={webFetchDoc.url}
                      target="_blank"
                      rel="noreferrer"
                      className="truncate text-[11.5px] font-medium hover:underline text-accent"
                    >
                      {webFetchDoc.title || webFetchDoc.url}
                    </a>
                    <span className="font-code shrink-0 text-[10px] text-fg-muted">
                      {webFetchDoc.totalChars ?? (webFetchDoc.content?.length ?? 0)} 字符
                      {webFetchDoc.truncated ? "（已截断）" : ""}
                    </span>
                  </div>
                  {webFetchDoc.content && (
                    <pre
                      className="slim-scroll max-h-40 overflow-auto whitespace-pre-wrap text-[11px] leading-relaxed text-fg-secondary"
                    >
                      {webFetchDoc.content.slice(0, 1200)}
                      {webFetchDoc.content.length > 1200 ? "\n..." : ""}
                    </pre>
                  )}
                </div>
              )}

              <div className="flex justify-end">
                <button
                  type="button"
                  data-testid="tool-step-raw-toggle"
                  onClick={() => setShowRawJson(true)}
                  className="text-[10.5px] hover:underline text-fg-muted"
                >
                  查看原始参数
                </button>
              </div>
            </div>
          ) : !showRawJson ? (
            <div className="space-y-1.5">
              <div className="space-y-1 text-[11px] leading-relaxed text-fg-secondary">
                {readableDetailLines.map((line, idx) => (
                  <div key={`${line.label}-${idx}`} className="flex min-w-0 items-baseline gap-1.5">
                    <span className="shrink-0 text-fg-muted">{line.label}：</span>
                    <span className="min-w-0 break-words text-fg-secondary">{line.value}</span>
                  </div>
                ))}
              </div>
              {isFailed && (webErrorText || result !== undefined) && (
                <pre
                  data-testid="tool-call-error-output"
                  className="font-code slim-scroll max-h-40 overflow-auto rounded-lg p-2 text-[11px] bg-diff-del-bg border border-diff-del-fg text-diff-del-fg"
                >
                  {webErrorText
                    ? webErrorText
                    : typeof result === "string"
                      ? result
                      : JSON.stringify(result, null, 2)}
                </pre>
              )}
              <div className="flex justify-end">
                <button
                  type="button"
                  data-testid="tool-step-raw-toggle"
                  onClick={() => setShowRawJson(true)}
                  className="text-[10.5px] hover:underline text-fg-muted"
                >
                  查看原始参数
                </button>
              </div>
            </div>
          ) : (
            <>
              <div className="flex justify-end">
                <button
                  type="button"
                  data-testid="tool-step-raw-toggle"
                  onClick={() => setShowRawJson(false)}
                  className="text-[10.5px] hover:underline text-fg-muted"
                >
                  {webSearchResults || webFetchDoc ? "返回卡片视图" : "返回可读摘要"}
                </button>
              </div>
              {/* Verbose 工具参数/结果：长行不折行但保留可见横滑（.slim-scroll），可滚到行尾（Issue #21） */}
              <pre className="font-code slim-scroll overflow-x-auto text-[11px] text-fg-secondary">
                {JSON.stringify(args, null, 2)}
              </pre>
              {result !== undefined && (
                <pre
                  data-testid={isFailed ? "tool-call-error-output" : "tool-call-output"}
                  className={`font-code slim-scroll max-h-40 overflow-auto text-[11px] ${
                    isFailed
                      ? "rounded-lg p-2 bg-diff-del-bg border border-diff-del-fg text-diff-del-fg"
                      : "text-fg-muted"
                  }`}
                >
                  {webErrorText
                    ? webErrorText
                    : typeof result === "string"
                      ? result
                      : JSON.stringify(result, null, 2)}
                </pre>
              )}
            </>
          )}
        </div>
      )}
    </div>
  );
};

function extractFallbackActivityAndText(
  content: unknown
): {
  reasoning: string;
  toolCalls: UiToolCallRecord[];
  hasText: boolean;
} {
  if (!Array.isArray(content)) {
    return { reasoning: "", toolCalls: [], hasText: false };
  }
  const reasoningChunks: string[] = [];
  const toolCalls: UiToolCallRecord[] = [];
  let hasText = false;
  for (const part of content) {
    if (!part || typeof part !== "object") continue;
    const rec = part as Record<string, unknown>;
    if (rec.type === "reasoning" && typeof rec.text === "string" && rec.text.trim()) {
      reasoningChunks.push(rec.text);
    } else if (rec.type === "tool-call" && typeof rec.toolCallId === "string") {
      const st = rec.status as { type?: string } | undefined;
      const isPending =
        st?.type === "running" ||
        st?.type === "requires-action" ||
        rec.isPreliminary === true;
      toolCalls.push({
        toolCallId: rec.toolCallId,
        toolName: typeof rec.toolName === "string" ? rec.toolName : "tool",
        args: (rec.args && typeof rec.args === "object"
          ? rec.args
          : {}) as Record<string, unknown>,
        category: "system",
        result:
          rec.result === undefined || rec.result === null
            ? undefined
            : typeof rec.result === "string"
              ? rec.result
              : JSON.stringify(rec.result),
        isError: Boolean(rec.isError),
        status: isPending ? "running" : "complete"
      });
    } else if (rec.type === "text" && typeof rec.text === "string" && rec.text.trim()) {
      hasText = true;
    }
  }
  return {
    reasoning: reasoningChunks.join("\n"),
    toolCalls,
    hasText
  };
}

function extractAuiMessageText(msg: { id?: string; content?: ReadonlyArray<{ type?: string; text?: string }> } | undefined): string {
  if (!msg) return "";
  const stored = useHarnessStore.getState().messages.find((m) => m.id === msg.id);
  if (stored?.text) return stored.text;
  if (!Array.isArray(msg.content)) return "";
  return msg.content
    .filter((p): p is { type: "text"; text: string } => p.type === "text" && typeof p.text === "string")
    .map((p) => p.text)
    .join("\n\n");
}

const VIEW_DENSITY_LABEL: Record<string, string> = {
  summary: "摘要",
  normal: "标准",
  verbose: "详细"
};

const EMPTY_ATTACHMENTS: AttachmentRef[] = [];

function formatAttachmentSize(sizeBytes?: number): string | null {
  if (typeof sizeBytes !== "number" || !Number.isFinite(sizeBytes) || sizeBytes < 0) {
    return null;
  }
  if (sizeBytes < 1024) {
    return `${sizeBytes} B`;
  }
  if (sizeBytes < 1024 * 1024) {
    const kb = sizeBytes / 1024;
    return `${kb < 10 ? kb.toFixed(1) : Math.round(kb)} KB`;
  }
  return `${(sizeBytes / (1024 * 1024)).toFixed(1)} MB`;
}

function isImageAttachment(att: AttachmentRef): boolean {
  if (att.kind === "image") return true;
  if ((att.mimeType ?? "").toLowerCase().startsWith("image/")) return true;
  return /\.(png|jpe?g|gif|webp|svg|bmp|ico|avif)$/i.test(att.name);
}

/**
 * 按附件类型渲染克制的单色矢量图标，确保文件、图片、目录与连接器可一眼区分。
 *
 * @author ding.shichen
 */
function renderAttachmentIcon(att: AttachmentRef): React.ReactNode {
  if (att.kind === "folder") {
    return <Folder className="h-3.5 w-3.5 shrink-0 text-fg-secondary" aria-hidden="true" />;
  }
  if (att.kind === "connector") {
    return <Plug className="h-3.5 w-3.5 shrink-0 text-fg-secondary" aria-hidden="true" />;
  }
  return <FileTypeIcon name={att.name} mimeType={att.mimeType ?? (att.kind === "image" ? "image/*" : undefined)} className="h-3.5 w-3.5" />;
}

interface AffectedFileSummary {
  filePath: string;
  additions: number;
  deletions: number;
  willDelete: boolean;
  diffId: string;
}

interface MessageActionDialogState {
  kind: "edit" | "regenerate" | "rewind";
  title: string;
  description: string;
  confirmLabel: string;
  messageId: string;
  userMessageId?: string;
  editedContent?: string;
  attachments?: AttachmentRef[];
  checkpointId?: string;
  beforeMessageId?: string;
  affectedTurnCount: number;
  affectedFiles: AffectedFileSummary[];
  onConfirmedSuccess?: () => void;
}

interface MessageActionsContextValue {
  openEditConfirm: (input: {
    userMessageId: string;
    content: string;
    attachments?: AttachmentRef[];
    onConfirmedSuccess?: () => void;
  }) => void;
  openRegenerateConfirm: (input: { messageId: string; userMessageId: string }) => void;
  openRewindConfirm: (input: {
    checkpointId?: string;
    beforeMessageId?: string;
    title?: string;
  }) => void;
  forkFromMessage: (input: {
    messageId?: string;
    userMessageId?: string;
    checkpointId?: string;
  }) => void;
  jumpToMessage?: (targetMessageId: string) => void;
  canFork?: boolean;
}

const MessageActionsContext = createContext<MessageActionsContextValue | null>(null);

function formatImMessageTime(isoOrDate?: string | Date): string {
  const ms =
    isoOrDate instanceof Date
      ? isoOrDate.getTime()
      : isoOrDate
        ? Date.parse(isoOrDate)
        : NaN;
  if (!Number.isFinite(ms)) return "";
  return new Date(ms).toLocaleTimeString("zh-CN", {
    hour: "2-digit",
    minute: "2-digit"
  });
}

function getLocalCalendarDayKey(isoOrDate?: string | Date): string | null {
  const ms =
    isoOrDate instanceof Date
      ? isoOrDate.getTime()
      : isoOrDate
        ? Date.parse(isoOrDate)
        : NaN;
  if (!Number.isFinite(ms)) return null;
  const d = new Date(ms);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function formatImDayDividerLabel(isoOrDate?: string | Date): string {
  const ms =
    isoOrDate instanceof Date
      ? isoOrDate.getTime()
      : isoOrDate
        ? Date.parse(isoOrDate)
        : NaN;
  if (!Number.isFinite(ms)) return "";
  const d = new Date(ms);
  const now = new Date();
  const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const targetStart = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const diffDays = Math.round((todayStart - targetStart) / 86_400_000);
  if (diffDays === 0) return "今天";
  if (diffDays === 1) return "昨天";
  if (d.getFullYear() === now.getFullYear()) {
    return `${d.getMonth() + 1}月${d.getDate()}日`;
  }
  return `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日`;
}

function formatReplySnippet(rawText: string, attachments?: AttachmentRef[]): string {
  const cleaned = rawText.replace(/\s+/g, " ").trim();
  if (cleaned) {
    return cleaned.length > 120 ? `${cleaned.slice(0, 120)}...` : cleaned;
  }
  if (attachments && attachments.length > 0) {
    const first = attachments[0]!;
    return first.kind === "image" ? `[图片] ${first.name}` : `[附件] ${first.name}`;
  }
  return "引用消息";
}

function resolveImDayDividerForMessage(
  messages: UiChatMessage[],
  messageId: string,
  fallbackCreatedAt?: string | Date
): { dayKey: string; label: string } | null {
  const idx = messages.findIndex((m) => m.id === messageId);
  if (idx < 0) return null;
  const currentCreatedAt = messages[idx]?.createdAt ?? fallbackCreatedAt;
  const dayKey = getLocalCalendarDayKey(currentCreatedAt);
  if (!dayKey) return null;
  if (idx > 0) {
    const prevDayKey = getLocalCalendarDayKey(messages[idx - 1]?.createdAt);
    if (prevDayKey === dayKey) return null;
  }
  const label = formatImDayDividerLabel(currentCreatedAt);
  return label ? { dayKey, label } : null;
}

const ImDayDivider: React.FC<{ dayKey: string; label: string }> = ({ dayKey, label }) => (
  <div
    data-testid="im-timeline-day-divider"
    data-day-key={dayKey}
    className="my-3 flex items-center gap-3 select-none"
  >
    <span className="h-px flex-1 bg-subtle" aria-hidden="true" />
    <span className="text-[11px] text-fg-muted">{label}</span>
    <span className="h-px flex-1 bg-subtle" aria-hidden="true" />
  </div>
);

/**
 * 汇总消息切片内涉及的文件差异，统计增删行数及是否因新建文件而将在还原时删除。
 *
 * @author ding.shichen
 */
function summarizeAffectedFiles(slice: UiChatMessage[]): AffectedFileSummary[] {
  const map = new Map<string, AffectedFileSummary>();
  for (const msg of slice) {
    for (const diff of msg.diffs ?? []) {
      const existing = map.get(diff.filePath);
      if (!existing) {
        map.set(diff.filePath, {
          filePath: diff.filePath,
          additions: diff.additions,
          deletions: diff.deletions,
          willDelete: diff.existedBefore === false,
          diffId: diff.diffId
        });
      } else {
        existing.additions += diff.additions;
        existing.deletions += diff.deletions;
        existing.diffId = diff.diffId;
      }
    }
  }
  return Array.from(map.values());
}

/**
 * 查找指定消息之前的最近一条用户消息 ID。
 *
 * @author ding.shichen
 */
function findPrecedingUserMessageId(
  messages: UiChatMessage[],
  messageId: string
): string | undefined {
  const idx = messages.findIndex((m) => m.id === messageId);
  if (idx < 0) return undefined;
  for (let i = idx; i >= 0; i--) {
    if (messages[i]!.role === "user") {
      return messages[i]!.id;
    }
  }
  return undefined;
}

/**
 * 判断助手消息是否为其所在回合的最后一条助手回复，用于避免在工具调用过渡气泡重复渲染操作栏。
 *
 * @author ding.shichen
 */
function isLastAssistantInTurn(messages: UiChatMessage[], messageId: string): boolean {
  const idx = messages.findIndex((m) => m.id === messageId);
  if (idx < 0) return false;
  const current = messages[idx]!;
  if (current.role !== "assistant") return false;
  const next = messages[idx + 1];
  return !next || next.role === "user";
}

const MessageActionConfirmDialog: React.FC<{
  modal: MessageActionDialogState;
  onClose: () => void;
}> = ({ modal, onClose }) => {
  const editAndResendMessage = useHarnessStore((s) => s.editAndResendMessage);
  const regenerateMessage = useHarnessStore((s) => s.regenerateMessage);
  const rewindSession = useHarnessStore((s) => s.rewindSession);
  const [restoreFiles, setRestoreFiles] = useState(false);
  const [submitting, setSubmitting] = useState(false);

  const hasAffectedFiles = modal.affectedFiles.length > 0;

  useEffect(() => {
    setRestoreFiles(false);
    setSubmitting(false);
  }, [modal]);

  const handleConfirm = async () => {
    if (submitting) return;
    setSubmitting(true);
    try {
      const shouldRestore = hasAffectedFiles ? restoreFiles : false;
      let ok = false;
      if (modal.kind === "edit") {
        ok = await editAndResendMessage({
          messageId: modal.messageId,
          content: modal.editedContent ?? "",
          attachments: modal.attachments,
          restoreFiles: shouldRestore
        });
      } else if (modal.kind === "regenerate") {
        ok = await regenerateMessage({
          messageId: modal.messageId,
          userMessageId: modal.userMessageId,
          restoreFiles: shouldRestore
        });
      } else {
        ok = await rewindSession({
          checkpointId: modal.checkpointId,
          beforeMessageId: modal.beforeMessageId,
          restoreFiles: shouldRestore
        });
      }
      if (ok) {
        modal.onConfirmedSuccess?.();
        onClose();
      }
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <ModalBackdrop title={modal.title} onClose={onClose} maxWidthClass="max-w-lg">
      <div className="space-y-4 text-sm" data-testid="message-action-dialog">
        <p className="leading-relaxed text-fg">
          {modal.description}
        </p>

        {/* 非文件类外部副作用不可自动撤回明确警示 */}
        <div
          role="note"
          data-testid="rewind-nonfile-warning"
          className="flex items-start gap-2.5 rounded-xl px-3.5 py-2.5 text-xs leading-relaxed bg-sidebar border border-strong text-fg-secondary"
        >
          <AlertTriangle
            className="mt-0.5 h-4 w-4 shrink-0 text-warn"
            aria-hidden="true"
          />
          <span>
            注意：检查点与文件还原仅覆盖由文件工具记录的工作区文件快照；外部网络请求、数据库写入、第三方 API 或 Shell 产生的外部副作用无法自动撤回。
          </span>
        </div>

        {/* 受影响文件列表 */}
        <div
          className="rounded-xl p-3 bg-composer border border-subtle"
        >
          <div
            className="mb-2 flex items-center justify-between text-xs font-medium text-fg-secondary"
          >
            <span>受影响的工作区文件变更（{modal.affectedFiles.length}）</span>
            <span>受影响回合：{modal.affectedTurnCount}</span>
          </div>
          {hasAffectedFiles ? (
            <ul className="slim-scroll max-h-36 space-y-1.5 overflow-y-auto text-xs">
              {modal.affectedFiles.map((file) => (
                <li
                  key={file.filePath}
                  className="flex items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 bg-canvas border border-subtle"
                >
                  <span className="font-code min-w-0 truncate" title={file.filePath}>
                    {file.filePath}
                  </span>
                  <span className="font-code shrink-0 text-[11px]">
                    {file.willDelete ? (
                      <span className="text-diff-del-fg">新建文件（还原将删除）</span>
                    ) : (
                      <>
                        <span className="text-diff-add-fg">+{file.additions}</span>{" "}
                        <span className="text-diff-del-fg">-{file.deletions}</span>
                      </>
                    )}
                  </span>
                </li>
              ))}
            </ul>
          ) : (
            <p className="text-xs text-fg-muted">
              该范围内未检测到工作区文件变更记录。
            </p>
          )}
        </div>

        {/* 回退模式单选 */}
        <div role="radiogroup" aria-label="选择回退策略" className="space-y-2">
          <label
            data-testid="rewind-mode-chat-only"
            className={`flex cursor-pointer items-start gap-2.5 rounded-xl px-3.5 py-2.5 transition border ${!restoreFiles ? "bg-accent-soft" : "bg-sidebar"} ${!restoreFiles ? "border-accent" : "border-subtle"}`}
          >
            <input
              type="radio"
              name="rewind-restore-mode"
              className="mt-0.5 shrink-0"
              checked={!restoreFiles}
              onChange={() => setRestoreFiles(false)}
            />
            <div className="min-w-0">
              <div className="text-xs font-medium text-fg">
                仅回退对话
              </div>
              <div className="mt-0.5 text-[11px] text-fg-secondary">
                仅裁剪对话历史与检查点状态，保留当前工作区中的全部文件修改。
              </div>
            </div>
          </label>

          <label
            data-testid="rewind-mode-restore-files"
            className={`flex items-start gap-2.5 rounded-xl px-3.5 py-2.5 transition ${
              hasAffectedFiles ? "cursor-pointer" : "cursor-not-allowed opacity-55"
            } border ${restoreFiles && hasAffectedFiles ? "bg-accent-soft" : "bg-sidebar"} ${restoreFiles && hasAffectedFiles ? "border-accent" : "border-subtle"}`}
          >
            <input
              type="radio"
              name="rewind-restore-mode"
              className="mt-0.5 shrink-0"
              disabled={!hasAffectedFiles}
              checked={restoreFiles && hasAffectedFiles}
              onChange={() => {
                if (hasAffectedFiles) setRestoreFiles(true);
              }}
            />
            <div className="min-w-0">
              <div className="text-xs font-medium text-fg">
                回退对话并还原该回合文件变更
              </div>
              <div className="mt-0.5 text-[11px] text-fg-secondary">
                {hasAffectedFiles
                  ? `将受影响的 ${modal.affectedFiles.length} 个文件恢复到修改前内容（回合内新建的文件将被移除）。`
                  : "当前范围内无文件变更快照可还原。"}
              </div>
            </div>
          </label>
        </div>

        <div className="flex items-center justify-end gap-2 pt-1">
          <button
            type="button"
            disabled={submitting}
            onClick={onClose}
            className="rounded-lg px-3 py-1.5 text-xs font-medium transition hover:opacity-85 disabled:opacity-50 bg-sidebar border border-subtle text-fg-secondary"
          >
            取消
          </button>
          <button
            type="button"
            data-testid="message-action-confirm-btn"
            disabled={submitting}
            onClick={() => void handleConfirm()}
            className="inline-flex items-center gap-1.5 rounded-lg px-3.5 py-1.5 text-xs font-medium transition hover:opacity-90 disabled:opacity-50 bg-accent text-on-solid"
          >
            {submitting && <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />}
            <span>{modal.confirmLabel}</span>
          </button>
        </div>
      </div>
    </ModalBackdrop>
  );
};

/**
 * 消息底部复用复制按钮，支持点击反馈与无障碍标签。
 *
 * @author ding.shichen
 */
const MessageCopyActionButton: React.FC<{
  text: string;
  title: string;
  toastMessage: string;
  onToast: (msg: string) => void;
}> = ({ text, title, toastMessage, onToast }) => {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current) clearTimeout(timerRef.current);
    };
  }, []);

  const handleCopy = async () => {
    if (!text) return;
    const ok = await copyTextToClipboard(text, onToast, toastMessage);
    if (ok) {
      setCopied(true);
      if (timerRef.current) clearTimeout(timerRef.current);
      timerRef.current = setTimeout(() => setCopied(false), 1500);
    }
  };

  return (
    <button
      type="button"
      data-testid="msg-action-copy"
      aria-label={copied ? "已复制" : "复制"}
      title={text ? title : "无可复制的文本内容"}
      disabled={!text}
      onClick={() => void handleCopy()}
      className="inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[11px] transition hover:bg-hover hover:text-fg disabled:cursor-not-allowed disabled:opacity-40 text-fg-secondary bg-transparent"
    >
      {copied ? (
        <Check className="h-3 w-3 shrink-0" aria-hidden="true" />
      ) : (
        <Copy className="h-3 w-3 shrink-0" aria-hidden="true" />
      )}
      <span>{copied ? "已复制" : "复制"}</span>
    </button>
  );
};

const UserMessageRow: React.FC = () => {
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
    ? storeMessage?.replyPreview?.snippet ||
      (referencedMsg
        ? formatReplySnippet(referencedMsg.text, referencedMsg.attachments)
        : "查看原消息")
    : "";

  return (
    <>
    {dayDivider && <ImDayDivider dayKey={dayDivider.dayKey} label={dayDivider.label} />}
    <div
      className={`group flex flex-col py-2 ${isOtherMember ? "items-start" : "items-end"}`}
      data-message-role="user"
      data-user-message-id={message.id}
      data-search-highlighted={highlighted ? "true" : undefined}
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
      {isGroupChat && senderDisplayName ? (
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
            />
            <span className="truncate">{senderDisplayName}</span>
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
      )}
      <div
        className={
          isUserDmChat && isOtherMember
            ? "flex max-w-[85%] items-start gap-2.5"
            : isEditing
              ? "flex w-full max-w-[82%] flex-col"
              : "flex max-w-[82%] flex-col"
        }
      >
        {isUserDmChat && isOtherMember && (
          <ParticipantAvatarView
            type="user"
            seed={senderUserId}
            avatar={senderAvatar}
            name={senderDisplayName || activeSession?.title || "?"}
            size="md"
            className="mt-1"
            testId={`dm-msg-sender-avatar-${message.id}`}
          />
        )}
        <div className={`flex min-w-0 flex-col gap-2 ${isOtherMember ? "items-start" : "items-end"}`}>
          {(isEditing ||
            Boolean(userCopyText.trim()) ||
            (!isEditing && showQuotedRef && Boolean(storeMessage?.replyToMessageId))) && (
            <div
              className={`flex min-w-0 flex-col gap-2 break-words rounded-2xl px-4 py-2.5 leading-relaxed transition-shadow duration-300 ${
                isOtherMember ? "bg-sidebar" : "bg-composer"
              } border text-fg text-chat-user ${
                highlighted || isEditing ? "border-accent ring-2 ring-accent-soft" : "border-subtle"
              }`}
            >
              {!isEditing && showQuotedRef && storeMessage?.replyToMessageId && (
                <button
                  type="button"
                  data-testid={`msg-reply-ref-${message.id}`}
                  data-reply-to-message-id={storeMessage.replyToMessageId}
                  aria-label={`回复 ${refSenderName}：${refSnippet}`}
                  onClick={() => actions?.jumpToMessage?.(storeMessage.replyToMessageId!)}
                  className="flex max-w-full items-center gap-1.5 border-l-2 border-strong pl-2 py-0.5 text-left text-[11px] text-fg-secondary transition hover:border-accent hover:text-fg"
                >
                  <span className="shrink-0 font-medium">{refSenderName}：</span>
                  <span className="min-w-0 truncate text-fg-muted">{refSnippet}</span>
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

const AssistantMessageRow: React.FC = () => {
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
  const hasSubsequentTurns =
    msgIdx >= 0 && messages.slice(msgIdx + 1).some((m) => m.role === "user");
  const isRunning = activeSessionStatus === "running" || Boolean(storeMsg?.isStreaming);
  const anyStreaming = messages.some((m) => m.isStreaming);
  const isActionBusy = !activeSessionId || isRunning || anyStreaming;
  const isRegenerateBlocked = isActionBusy || isAwaitingInterruptStatus(activeSessionStatus);
  const isImSession = isBotOrGroupSession(activeSession);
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

  const isAwaitingMessage = useMemo(() => {
    if (!isAwaitingSession) return false;
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const m = messages[i]!;
      if (
        m.role === "assistant" &&
        (m.toolCalls.some((tc) => tc.status === "running") || m.isStreaming)
      ) {
        return m.id === message.id;
      }
    }
    return false;
  }, [isAwaitingSession, message.id, messages]);

  const timelineSegments = useMemo(
    () => (storeMsg ? resolveMessageTimelineSegments(storeMsg) : []),
    [storeMsg]
  );

  const toolCallById = useMemo(
    () => new Map((storeMsg?.toolCalls ?? []).map((tc) => [tc.toolCallId, tc])),
    [storeMsg?.toolCalls]
  );

  const matchedTraceRun = useMemo(() => {
    if (!storeMsg?.runId || traceRuns.length === 0) return null;
    const targetRunId = storeMsg.runId;
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const m = messages[i]!;
      if (m.role === "assistant" && m.runId === targetRunId) {
        if (m.id !== storeMsg.id) return null;
        break;
      }
    }
    return traceRuns.find((r) => r.runId === targetRunId) ?? null;
  }, [messages, storeMsg?.id, storeMsg?.runId, traceRuns]);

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
            ? `group flex flex-col items-start rounded-2xl py-2 transition-colors duration-300 ${
                highlighted ? "bg-accent-soft px-3 ring-1 ring-accent" : ""
              }`
            : `group rounded-2xl py-3 transition-colors duration-300 ${
                highlighted ? "bg-accent-soft px-3 ring-1 ring-accent" : ""
              }`
        }
        data-message-id={message.id}
        data-message-role="assistant"
        data-checkpoint-id={resolvedCheckpointId ?? undefined}
        data-turn-user-message-id={turnUserMsgId ?? undefined}
        data-search-highlighted={highlighted ? "true" : undefined}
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
      {isCloudImSession && botSenderName ? (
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
      )}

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
              } else if (seg.text.trim()) {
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
                      className={`flex min-w-0 max-w-[88%] flex-col gap-2 break-words rounded-2xl border bg-sidebar px-4 py-2.5 leading-relaxed text-fg text-chat-user transition-shadow duration-300 ${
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
                    className={`flex min-w-0 max-w-[88%] flex-col gap-2 break-words rounded-2xl border bg-sidebar px-4 py-2.5 leading-relaxed text-fg text-chat-user transition-shadow duration-300 ${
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
        <div className="space-y-2" data-testid="assistant-timeline-segments">
          {timelineSegments.map((seg, segIdx) => {
            if (seg.kind === "activity") {
              const segTools = seg.toolCallIds
                .map((id) => toolCallById.get(id))
                .filter((item): item is UiToolCallRecord => Boolean(item));
              const isLastSegment = segIdx === timelineSegments.length - 1;
              const isSegmentActive = Boolean(
                storeMsg.isStreaming && isLastSegment && !seg.completedAt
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
                  renderToolCapsule={renderCapsuleForTool}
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
            <div className="space-y-2">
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

        const hasCards =
          finalArtifacts.length > 0 ||
          openableAssistantAttachments.length > 0 ||
          writableFileCards.length > 0;
        if (visibleDiffs.length === 0 && !hasCards) return null;

        return (
          <div className="mt-2.5 flex w-full flex-col items-start gap-2" data-message-pills>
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

      {showAssistantActions && (
        <div
          className="mt-2 flex flex-wrap items-center gap-1 opacity-0 pointer-events-none transition-opacity group-hover:opacity-100 group-hover:pointer-events-auto focus-within:opacity-100 focus-within:pointer-events-auto"
          data-testid="assistant-message-actions"
        >
          <MessageCopyActionButton
            text={assistantCopyText}
            title="复制回复内容"
            toastMessage="已复制回复内容"
            onToast={showToast}
          />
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

      {!isImSession && matchedTraceRun && (
        <div className="mt-1.5 flex items-center">
          <button
            type="button"
            data-testid="msg-trace-summary-pill"
            onClick={() => void openTracePanel(matchedTraceRun.runId)}
            className="inline-flex items-center gap-1.5 rounded-full border border-subtle bg-sidebar px-2.5 py-0.5 text-[11px] text-fg-secondary transition hover:bg-hover hover:text-fg"
          >
            <Activity className="h-3 w-3 shrink-0 text-accent" aria-hidden="true" />
            <span className="font-code">
              {matchedTraceRun.llmCallCount} 次推理 · {matchedTraceRun.toolCallCount} 次工具 ·{" "}
              {formatDurationCompact(matchedTraceRun.totalDurationMs)}
            </span>
          </button>
        </div>
      )}
    </div>
    </>
  );
};

export const LiveTodoStrip: React.FC = () => {
  const todos = useHarnessStore((s) => s.todos);
  const activeSessionId = useHarnessStore((s) => s.activeSessionId);
  const activeSessionStatus = useHarnessStore((s) => s.activeSessionStatus);
  const isImSession = useHarnessStore((s) => isBotOrGroupSession(resolveActiveSession(s)));
  const [expanded, setExpanded] = useState(false);
  const contentId = React.useId();

  useEffect(() => {
    setExpanded(false);
  }, [activeSessionId]);

  if (isImSession || todos.length === 0) return null;

  const isRunning = activeSessionStatus === "running";
  const completedCount = todos.filter((t) => t.status === "completed").length;
  const activeTodo =
    todos.find((t) => t.status === "in_progress") ??
    todos.find((t) => t.status === "pending") ??
    null;

  return (
    <div data-live-todo-container className="min-w-0 shrink-0 px-6 pb-2">
      <section
        aria-label="待办清单"
        data-testid="live-todo-strip"
        className="mx-auto w-full min-w-0 max-w-[740px]"
      >
        <button
          type="button"
          aria-expanded={expanded}
          aria-controls={contentId}
          aria-label={expanded ? "收起待办清单" : "展开待办清单"}
          onClick={() => setExpanded((v) => !v)}
          className="flex w-full min-w-0 items-center gap-2 rounded-lg px-2 py-1 text-left text-xs text-fg-secondary transition hover:bg-hover hover:text-fg focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
        >
          {activeTodo ? (
            activeTodo.status === "in_progress" ? (
              isRunning ? (
                <Loader2
                  data-todo-spinner="active"
                  className="h-3.5 w-3.5 shrink-0 animate-spin text-accent"
                />
              ) : (
                <Clock
                  data-todo-spinner="paused"
                  className="h-3.5 w-3.5 shrink-0 text-warn"
                />
              )
            ) : (
              <Circle className="h-3.5 w-3.5 shrink-0 text-fg-muted" />
            )
          ) : (
            <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-diff-add-fg" />
          )}
          <span
            data-todo-summary-label
            className="min-w-0 flex-1 truncate"
          >
            {activeTodo ? activeTodo.content : "待办清单"}
          </span>
          <span
            data-todo-progress
            className="font-code shrink-0 text-[11px] tabular-nums text-fg-muted"
          >
            {completedCount}/{todos.length}
          </span>
          {expanded ? (
            <ChevronDown className="h-3 w-3 shrink-0 text-fg-muted" />
          ) : (
            <ChevronRight className="h-3 w-3 shrink-0 text-fg-muted" />
          )}
        </button>
        {expanded && (
          <div
            id={contentId}
            className="slim-scroll mt-1 ml-2 max-h-[128px] space-y-1 overflow-y-auto border-l border-subtle py-0.5 pl-3 pr-0.5"
            data-todo-list
          >
            {todos.map((todo) => (
              <div
                key={todo.id}
                data-todo-status={todo.status}
                className="flex min-w-0 items-start gap-2 text-[12px] leading-5"
              >
                {todo.status === "completed" ? (
                  <CheckCircle2 className="mt-[3px] h-3.5 w-3.5 shrink-0 text-diff-add-fg" />
                ) : todo.status === "cancelled" ? (
                  <XCircle className="mt-[3px] h-3.5 w-3.5 shrink-0 text-fg-muted" />
                ) : todo.status === "in_progress" ? (
                  isRunning ? (
                    <Loader2
                      data-todo-spinner="active"
                      className="mt-[3px] h-3.5 w-3.5 shrink-0 animate-spin text-accent"
                    />
                  ) : (
                    <Clock
                      data-todo-spinner="paused"
                      className="mt-[3px] h-3.5 w-3.5 shrink-0 text-warn"
                    />
                  )
                ) : (
                  <Circle className="mt-[3px] h-3.5 w-3.5 shrink-0 text-fg-muted" />
                )}
                <span
                  className={`min-w-0 break-words ${
                    todo.status === "completed" || todo.status === "cancelled"
                      ? "line-through text-fg-muted"
                      : "text-fg"
                  }`}
                >
                  {todo.content}
                </span>
              </div>
            ))}
          </div>
        )}
      </section>
    </div>
  );
};

function isQuestionAnswered(
  q: ClarifyingQuestion,
  answers: Record<string, string | string[]>,
  freeText: Record<string, string>
): boolean {
  const custom = q.allowFreeText ? (freeText[q.id] ?? "").trim() : "";
  if (custom.length > 0) return true;
  const val = answers[q.id];
  if (q.multiSelect) {
    return Array.isArray(val) && val.length > 0;
  }
  return typeof val === "string" && val.trim().length > 0;
}

function isClarificationValid(
  questions: ClarifyingQuestion[],
  answers: Record<string, string | string[]>,
  freeText: Record<string, string>
): boolean {
  return questions.length > 0 && questions.every((q) => isQuestionAnswered(q, answers, freeText));
}

function buildClarificationPayload(
  questions: ClarifyingQuestion[],
  answers: Record<string, string | string[]>,
  freeText: Record<string, string>
): Record<string, string | string[]> {
  const merged: Record<string, string | string[]> = {};
  for (const q of questions) {
    const custom = q.allowFreeText ? (freeText[q.id] ?? "").trim() : "";
    if (q.multiSelect) {
      const selected = Array.isArray(answers[q.id]) ? (answers[q.id] as string[]) : [];
      const combined = custom ? [...selected, custom] : [...selected];
      if (combined.length > 0) {
        merged[q.id] = combined;
      }
    } else if (custom) {
      merged[q.id] = custom;
    } else {
      const selected = answers[q.id];
      if (typeof selected === "string" && selected.trim().length > 0) {
        merged[q.id] = selected;
      }
    }
  }
  return merged;
}

function useInterruptSubmit(
  interruptId: string,
  storeSubmitting: boolean,
  storeError: string | null
) {
  const [submittingAction, setSubmittingAction] = useState<string | null>(null);
  const [localError, setLocalError] = useState<string | null>(null);
  const submittingRef = useRef(false);
  const currentIdRef = useRef(interruptId);

  useEffect(() => {
    currentIdRef.current = interruptId;
    return () => {
      currentIdRef.current = "";
    };
  }, [interruptId]);

  const runAction = async (actionKey: string, task: () => Promise<void>) => {
    if (submittingRef.current || storeSubmitting) return;
    submittingRef.current = true;
    setSubmittingAction(actionKey);
    setLocalError(null);
    try {
      await task();
    } catch (err) {
      if (currentIdRef.current === interruptId) {
        setLocalError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (currentIdRef.current === interruptId) {
        submittingRef.current = false;
        setSubmittingAction(null);
      }
    }
  };

  return {
    isSubmitting: storeSubmitting || submittingAction !== null,
    submittingAction,
    displayError: localError ?? storeError,
    runAction
  };
}

const InterruptErrorAlert: React.FC<{ message: string | null }> = ({ message }) => {
  if (!message) return null;
  return (
    <div
      role="alert"
      className="mt-3 break-words rounded-lg px-2.5 py-1.5 text-[11px] bg-diff-del-bg text-diff-del-fg"
    >
      {message}
    </div>
  );
};

const InterruptActionButton: React.FC<{
  variant: "primary" | "secondary";
  disabled?: boolean;
  loading?: boolean;
  muted?: boolean;
  "data-testid"?: string;
  onClick: () => void;
  children: React.ReactNode;
}> = ({
  variant,
  disabled = false,
  loading = false,
  muted = false,
  "data-testid": dataTestId,
  onClick,
  children
}) => {
  const buttonVariant =
    variant === "primary" ? (muted ? "secondary" : "primary") : "secondary";
  const stateClasses =
    variant === "primary" && muted
      ? "bg-hover text-fg-muted border border-subtle"
      : variant === "secondary"
        ? "bg-hover text-fg border-0 font-normal"
        : "";

  return (
    <Button
      variant={buttonVariant}
      size="md"
      data-testid={dataTestId}
      disabled={disabled}
      loading={loading}
      onClick={onClick}
      className={`${variant === "primary" ? "px-3.5 py-1.5" : "px-3 py-1.5"} ${
        loading
          ? "cursor-wait opacity-75"
          : disabled
            ? "cursor-not-allowed opacity-65"
            : "hover:opacity-90"
      } ${stateClasses}`.trim()}
    >
      {loading && <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />}
      <span>{children}</span>
    </Button>
  );
};

const ClarificationOptionIndicator: React.FC<{
  multiSelect: boolean;
  selected: boolean;
}> = ({ multiSelect, selected }) => (
  <span
    aria-hidden="true"
    className={`flex h-4 w-4 shrink-0 items-center justify-center border-[1.5px] ${
      multiSelect ? "rounded-[5px]" : "rounded-full"
    } ${selected ? "border-accent bg-accent" : "border-strong bg-transparent"}`}
  >
    {selected &&
      (multiSelect ? (
        <Check className="h-3 w-3 text-on-solid" strokeWidth={2.5} />
      ) : (
        <span className="h-1.5 w-1.5 rounded-full bg-on-solid" />
      ))}
  </span>
);

const ClarificationCard: React.FC<{
  interrupt: Extract<PendingInterruptState, { kind: "clarification" }>;
  storeSubmitting: boolean;
  storeError: string | null;
  readOnly?: boolean;
  onSubmit: (answers: Record<string, string | string[]>) => Promise<void>;
}> = ({ interrupt, storeSubmitting, storeError, readOnly = false, onSubmit }) => {
  const [answers, setAnswers] = useState<Record<string, string | string[]>>({});
  const [freeText, setFreeText] = useState<Record<string, string>>({});
  const { isSubmitting, submittingAction, displayError, runAction } = useInterruptSubmit(
    interrupt.interruptId,
    storeSubmitting,
    storeError
  );

  const answeredCount = interrupt.questions.filter((q) =>
    isQuestionAnswered(q, answers, freeText)
  ).length;
  const canSubmit = isClarificationValid(interrupt.questions, answers, freeText);

  const handleOptionSelect = (q: ClarifyingQuestion, optionId: string) => {
    if (isSubmitting) return;
    if (q.multiSelect) {
      setAnswers((prev) => {
        const current = Array.isArray(prev[q.id]) ? (prev[q.id] as string[]) : [];
        const next = current.includes(optionId)
          ? current.filter((id) => id !== optionId)
          : [...current, optionId];
        return { ...prev, [q.id]: next };
      });
      return;
    }

    setAnswers((prev) => ({ ...prev, [q.id]: optionId }));
    // 单选切换为预设选项时清空自定义输入，避免视觉选中项与提交文本不一致
    setFreeText((prev) => {
      if (!prev[q.id]) return prev;
      const next = { ...prev };
      delete next[q.id];
      return next;
    });
  };

  const handleFreeTextChange = (q: ClarifyingQuestion, value: string) => {
    setFreeText((prev) => ({ ...prev, [q.id]: value }));
    if (!q.multiSelect && value.trim().length > 0) {
      setAnswers((prev) => {
        if (!(q.id in prev)) return prev;
        const next = { ...prev };
        delete next[q.id];
        return next;
      });
    }
  };

  const handleContinue = async () => {
    if (!canSubmit || isSubmitting) return;
    const payload = buildClarificationPayload(interrupt.questions, answers, freeText);
    if (Object.keys(payload).length === 0) return;
    await runAction("clarify", () => onSubmit(payload));
  };

  return (
    <div
      data-testid="chat-clarification-card"
      className="mx-auto my-3 w-full max-w-[740px] rounded-2xl p-4 bg-elevated border border-strong shadow-popover"
    >
      <div className="flex items-start justify-between gap-2">
        <div>
          <div className="text-sm font-semibold text-fg">
            {interrupt.title}
          </div>
          {interrupt.description && (
            <div className="mt-1 text-xs text-fg-secondary">
              {interrupt.description}
            </div>
          )}
        </div>
        {interrupt.questions.length > 1 && (
          <span className="shrink-0 text-[11px] text-fg-muted">
            已回答 {answeredCount}/{interrupt.questions.length}
          </span>
        )}
      </div>

      <div className="mt-3 space-y-3">
        {interrupt.questions.map((q) => {
          const hasFreeText = Boolean(
            q.allowFreeText && (freeText[q.id] ?? "").trim().length > 0
          );
          return (
            <div key={q.id} className="space-y-1.5">
              <div className="flex flex-wrap items-baseline justify-between gap-2">
                <div className="text-xs font-medium text-fg">
                  {q.question}
                </div>
                {q.multiSelect && (
                  <span className="text-[11px] text-fg-muted">
                    可多选
                  </span>
                )}
              </div>
              <div
                role={q.multiSelect ? "group" : "radiogroup"}
                aria-label={q.question}
                className="grid gap-1.5"
              >
                {q.options.map((opt) => {
                  const selected = q.multiSelect
                    ? Array.isArray(answers[q.id]) &&
                      (answers[q.id] as string[]).includes(opt.id)
                    : answers[q.id] === opt.id;
                  return (
                    <button
                      key={opt.id}
                      type="button"
                      role={q.multiSelect ? "checkbox" : "radio"}
                      aria-checked={selected}
                      disabled={isSubmitting}
                      onClick={() => handleOptionSelect(q, opt.id)}
                      className={`flex items-center justify-between gap-3 rounded-xl px-3 py-2 text-left text-xs disabled:cursor-not-allowed disabled:opacity-65 border ${selected ? "bg-accent-soft" : "bg-sidebar"} ${selected ? "border-accent" : "border-subtle"}`}
                    >
                      <span className="flex min-w-0 items-center gap-2.5">
                        <ClarificationOptionIndicator
                          multiSelect={q.multiSelect}
                          selected={selected}
                        />
                        <span className="min-w-0">
                          <span
                            className="block break-words font-medium text-fg"
                          >
                            {opt.label}
                          </span>
                          {opt.description && (
                            <span
                              className="mt-0.5 block break-words text-[11px] text-fg-secondary"
                            >
                              {opt.description}
                            </span>
                          )}
                        </span>
                      </span>
                      {opt.recommended && (
                        <span
                          className={`shrink-0 rounded-full px-2 py-0.5 text-[10px] font-medium ${selected ? "bg-accent" : "bg-accent-soft"} ${selected ? "text-on-solid" : "text-accent"}`}
                        >
                          推荐
                        </span>
                      )}
                    </button>
                  );
                })}
              </div>
              {q.allowFreeText && (
                <input
                  type="text"
                  aria-label={`${q.question} 的自定义回答`}
                  placeholder="或输入自定义偏好..."
                  disabled={isSubmitting}
                  value={freeText[q.id] ?? ""}
                  onChange={(e) => handleFreeTextChange(q, e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                      e.preventDefault();
                      void handleContinue();
                    }
                  }}
                  className={`w-full rounded-lg px-2.5 py-1.5 text-xs outline-none transition disabled:cursor-not-allowed disabled:opacity-65 bg-sidebar text-fg border ${hasFreeText ? "border-accent" : "border-subtle"}`}
                />
              )}
            </div>
          );
        })}
      </div>

      <InterruptErrorAlert message={displayError} />

      {readOnly && (
        <div
          data-testid="interrupt-remote-readonly-notice"
          className="mt-2 text-xs text-fg-secondary"
        >
          当前会话正由其他设备控制，请先接管此会话后再确认。
        </div>
      )}

      <div className="mt-3 flex items-center justify-between gap-2">
        <span className="text-[11px] text-fg-muted">
          {!canSubmit ? "请选择一个选项或输入自定义回答后继续。" : ""}
        </span>
        <InterruptActionButton
          variant="primary"
          disabled={!canSubmit || isSubmitting || readOnly}
          loading={submittingAction === "clarify"}
          muted={!canSubmit && !isSubmitting}
          onClick={() => void handleContinue()}
        >
          继续
        </InterruptActionButton>
      </div>
    </div>
  );
};

interface ApprovalSubmitOptions {
  editedArgs?: Record<string, unknown>;
  note?: string;
  rememberForSession?: boolean;
  switchPermissionMode?: PermissionMode;
}

const ApprovalCard: React.FC<{
  interrupt: Extract<PendingInterruptState, { kind: "approval" }>;
  storeSubmitting: boolean;
  storeError: string | null;
  readOnly?: boolean;
  allowedPermissionModes?: readonly PermissionMode[];
  onSubmit: (
    decision: "approve" | "edit" | "reject",
    options?: ApprovalSubmitOptions
  ) => Promise<void>;
}> = ({
  interrupt,
  storeSubmitting,
  storeError,
  readOnly = false,
  allowedPermissionModes,
  onSubmit
}) => {
  const { isSubmitting, submittingAction, displayError, runAction } = useInterruptSubmit(
    interrupt.interruptId,
    storeSubmitting,
    storeError
  );
  const [rejectNote, setRejectNote] = useState("");

  const isAutoEscalation =
    interrupt.riskSource === "static_rule" ||
    interrupt.riskSource === "llm_classifier" ||
    interrupt.riskSource === "classifier_fallback";

  const canSwitchToAcceptEdits =
    interrupt.suggestSwitchMode === "accept_edits" &&
    (!allowedPermissionModes ||
      allowedPermissionModes.length === 0 ||
      allowedPermissionModes.includes("accept_edits"));

  const showAllowForSession = interrupt.canAllowForSession !== false;

  return (
    <div
      data-testid="chat-approval-card"
      className="mx-auto my-3 w-full max-w-[740px] rounded-2xl p-4 bg-elevated border border-accent"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2 text-sm font-semibold">
          <AlertTriangle className="h-4 w-4 shrink-0 text-accent" />
          <span>需要工具审批：{interrupt.toolName}</span>
        </div>
        {isAutoEscalation && (
          <Badge tone="warn" size="sm" data-testid="approval-risk-source-badge">
            {interrupt.riskSource === "classifier_fallback"
              ? "智能评估兜底"
              : "自动模式风险拦截"}
          </Badge>
        )}
      </div>

      {interrupt.riskReason ? (
        <div
          data-testid="approval-risk-reason"
          className="mt-2 rounded-xl bg-accent-soft px-3 py-2 text-xs text-fg"
        >
          {interrupt.riskReason}
        </div>
      ) : (
        <p className="mt-1 text-xs text-fg-secondary">{interrupt.description}</p>
      )}

      <pre className="font-code slim-scroll mt-2 max-h-36 overflow-auto rounded-lg p-2 text-[11px] bg-sidebar">
        {JSON.stringify(interrupt.args, null, 2)}
      </pre>

      <div className="mt-2.5">
        <input
          type="text"
          data-testid="approval-reject-note-input"
          aria-label="拒绝原因或修改建议"
          disabled={isSubmitting || readOnly}
          value={rejectNote}
          onChange={(e) => setRejectNote(e.target.value)}
          placeholder="可选：填写拒绝理由或调整建议给助手..."
          className="w-full rounded-xl border border-subtle bg-composer px-3 py-1.5 text-xs text-fg outline-none transition placeholder:text-fg-muted focus:border-accent disabled:opacity-50"
        />
      </div>

      <InterruptErrorAlert message={displayError} />
      {readOnly && (
        <div
          data-testid="interrupt-remote-readonly-notice"
          className="mt-2 text-xs text-fg-secondary"
        >
          当前会话正由其他设备控制，请先接管此会话后再确认。
        </div>
      )}
      <div className="mt-3 flex flex-wrap items-center justify-end gap-2">
        <InterruptActionButton
          variant="secondary"
          disabled={isSubmitting || readOnly}
          loading={submittingAction === "reject"}
          onClick={() =>
            void runAction("reject", () =>
              onSubmit("reject", rejectNote.trim() ? { note: rejectNote.trim() } : undefined)
            )
          }
        >
          拒绝
        </InterruptActionButton>
        {showAllowForSession && (
          <InterruptActionButton
            variant="secondary"
            data-testid="approval-allow-session-btn"
            disabled={isSubmitting || readOnly}
            loading={submittingAction === "approve_session"}
            onClick={() =>
              void runAction("approve_session", () =>
                onSubmit("approve", { rememberForSession: true })
              )
            }
          >
            本会话始终允许
          </InterruptActionButton>
        )}
        {canSwitchToAcceptEdits && (
          <InterruptActionButton
            variant="secondary"
            data-testid="approval-switch-accept-edits-btn"
            disabled={isSubmitting || readOnly}
            loading={submittingAction === "approve_accept_edits"}
            onClick={() =>
              void runAction("approve_accept_edits", () =>
                onSubmit("approve", { switchPermissionMode: "accept_edits" })
              )
            }
          >
            允许并切至自动接受编辑
          </InterruptActionButton>
        )}
        <InterruptActionButton
          variant="primary"
          disabled={isSubmitting || readOnly}
          loading={submittingAction === "approve"}
          onClick={() => void runAction("approve", () => onSubmit("approve"))}
        >
          批准执行
        </InterruptActionButton>
      </div>
    </div>
  );
};

const PlanApprovalCard: React.FC<{
  interrupt: Extract<PendingInterruptState, { kind: "approval" }>;
  storeSubmitting: boolean;
  storeError: string | null;
  readOnly?: boolean;
  onSubmit: (
    decision: "approve" | "edit" | "reject",
    options?: ApprovalSubmitOptions
  ) => Promise<void>;
}> = ({ interrupt, storeSubmitting, storeError, readOnly = false, onSubmit }) => {
  const { isSubmitting, submittingAction, displayError, runAction } = useInterruptSubmit(
    interrupt.interruptId,
    storeSubmitting,
    storeError
  );
  const targetModes: PermissionMode[] =
    interrupt.availableTargetModes && interrupt.availableTargetModes.length > 0
      ? interrupt.availableTargetModes
      : ["auto", "accept_edits", "manual"];
  const [selectedMode, setSelectedMode] = useState<PermissionMode>(
    interrupt.suggestSwitchMode && targetModes.includes(interrupt.suggestSwitchMode)
      ? interrupt.suggestSwitchMode
      : targetModes[0]!
  );
  const [feedback, setFeedback] = useState("");

  useEffect(() => {
    const nextDefault =
      interrupt.suggestSwitchMode && targetModes.includes(interrupt.suggestSwitchMode)
        ? interrupt.suggestSwitchMode
        : targetModes[0]!;
    setSelectedMode(nextDefault);
    setFeedback("");
  }, [interrupt.interruptId, interrupt.suggestSwitchMode, targetModes.join(",")]);

  const planTitle = interrupt.planTitle || "实施计划";
  const planBody = interrupt.planContent || interrupt.description;

  return (
    <div
      data-testid="chat-plan-approval-card"
      className="mx-auto my-3 w-full max-w-[740px] rounded-2xl p-4 bg-elevated border border-accent"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2 text-sm font-semibold">
          <Sparkles className="h-4 w-4 shrink-0 text-accent" />
          <span>实施计划待确认：{planTitle}</span>
        </div>
        {interrupt.planFilePath && (
          <span
            data-testid="plan-approval-file-path"
            className="font-code rounded-md bg-sidebar border border-subtle px-2 py-0.5 text-[11px] text-fg-secondary"
          >
            {interrupt.planFilePath}
          </span>
        )}
      </div>

      <div
        data-testid="plan-approval-content"
        className="slim-scroll mt-2.5 max-h-80 overflow-auto rounded-xl bg-sidebar border border-subtle p-3 text-xs leading-relaxed text-fg"
      >
        <MarkdownContent content={planBody} />
      </div>

      <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
        <span className="text-xs font-medium text-fg-secondary">批准后切换执行模式：</span>
        <div className="flex flex-wrap gap-1.5" role="radiogroup" aria-label="批准后执行模式">
          {targetModes.map((mode) => {
            const active = selectedMode === mode;
            return (
              <button
                key={mode}
                type="button"
                role="radio"
                aria-checked={active}
                data-testid={`plan-target-mode-${mode}`}
                disabled={isSubmitting || readOnly}
                onClick={() => setSelectedMode(mode)}
                className={`rounded-lg px-2.5 py-1 text-xs font-medium transition border cursor-pointer disabled:opacity-50 ${
                  active
                    ? "bg-accent-soft text-accent border-accent"
                    : "bg-sidebar text-fg-secondary border-subtle hover:bg-hover hover:text-fg"
                }`}
              >
                {formatPermissionModeLabel(mode)}
              </button>
            );
          })}
        </div>
      </div>

      <div className="mt-2.5">
        <input
          type="text"
          data-testid="plan-revision-feedback-input"
          aria-label="计划修改意见"
          disabled={isSubmitting || readOnly}
          value={feedback}
          onChange={(e) => setFeedback(e.target.value)}
          placeholder="如需调整方案，可在此输入修改意见后退回继续规划..."
          className="w-full rounded-xl border border-subtle bg-composer px-3 py-1.5 text-xs text-fg outline-none transition placeholder:text-fg-muted focus:border-accent disabled:opacity-50"
        />
      </div>

      <InterruptErrorAlert message={displayError} />
      {readOnly && (
        <div
          data-testid="interrupt-remote-readonly-notice"
          className="mt-2 text-xs text-fg-secondary"
        >
          当前会话正由其他设备控制，请先接管此会话后再确认。
        </div>
      )}

      <div className="mt-3 flex flex-wrap items-center justify-end gap-2">
        <InterruptActionButton
          variant="secondary"
          data-testid="plan-reject-btn"
          disabled={isSubmitting || readOnly}
          loading={submittingAction === "reject"}
          onClick={() =>
            void runAction("reject", () =>
              onSubmit("reject", feedback.trim() ? { note: feedback.trim() } : undefined)
            )
          }
        >
          退回修改计划
        </InterruptActionButton>
        <InterruptActionButton
          variant="primary"
          data-testid="plan-approve-btn"
          disabled={isSubmitting || readOnly}
          loading={submittingAction === "approve"}
          onClick={() =>
            void runAction("approve", () =>
              onSubmit("approve", { switchPermissionMode: selectedMode })
            )
          }
        >
          批准并按「{formatPermissionModeLabel(selectedMode)}」执行
        </InterruptActionButton>
      </div>
    </div>
  );
};

const TakeoverCard: React.FC<{
  interrupt: Extract<PendingInterruptState, { kind: "takeover" }>;
  platformBridge: IPlatformBridge;
  storeSubmitting: boolean;
  storeError: string | null;
  readOnly?: boolean;
  onSubmit: (resolution: "resumed" | "aborted") => Promise<void>;
}> = ({ interrupt, platformBridge, storeSubmitting, storeError, readOnly = false, onSubmit }) => {
  const openPanels = useHarnessStore((s) => s.openPanels);
  const activeArtifactId = useHarnessStore((s) => s.activeArtifactId);
  const openBrowserPanel = useHarnessStore((s) => s.openBrowserPanel);
  const { showBrowser } = resolveRightPaneVisibility(openPanels, activeArtifactId);
  const { isSubmitting, submittingAction, displayError, runAction } = useInterruptSubmit(
    interrupt.interruptId,
    storeSubmitting,
    storeError
  );
  const screenshotSrc = interrupt.screenshotBase64
    ? /^data:image\//i.test(interrupt.screenshotBase64)
      ? interrupt.screenshotBase64
      : `data:image/png;base64,${interrupt.screenshotBase64}`
    : null;
  const canOpenExternal =
    Boolean(platformBridge.openExternalUrl) && /^https?:\/\//i.test(interrupt.url.trim());

  return (
    <div
      data-testid="chat-takeover-card"
      className="mx-auto my-3 w-full max-w-[740px] rounded-2xl p-4 bg-elevated border border-accent"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2 text-sm font-semibold">
          {interrupt.target === "desktop" ? (
            <Monitor className="h-4 w-4 text-accent" aria-hidden="true" />
          ) : (
            <MonitorPlay className="h-4 w-4 text-accent" aria-hidden="true" />
          )}
          <span>需要人工接管（{formatTakeoverReasonLabel(interrupt.reason)}）</span>
          <Badge tone="neutral" size="xs">
            {formatTakeoverTargetLabel(interrupt.target)}
          </Badge>
        </div>
        <span
          title={interrupt.url}
          className="font-code max-w-[260px] truncate text-xs text-fg-muted"
        >
          {interrupt.url}
        </span>
      </div>
      <p className="mt-1.5 text-xs leading-relaxed text-fg-secondary">
        {interrupt.message}
      </p>

      {!showBrowser && screenshotSrc && (
        <img
          alt="接管页面截图"
          src={screenshotSrc}
          className="mt-3 max-h-52 rounded-xl border border-subtle object-contain bg-sidebar"
        />
      )}

      <InterruptErrorAlert message={displayError} />

      {readOnly && (
        <div
          data-testid="interrupt-remote-readonly-notice"
          className="mt-2 text-xs text-fg-secondary"
        >
          当前会话正由其他设备控制，请先接管此会话后再确认。
        </div>
      )}

      <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1.5">
          <Button
            variant="soft"
            size="sm"
            data-testid="takeover-card-open-pane-btn"
            onClick={() => openBrowserPanel("browser")}
          >
            {showBrowser ? "查看接管画面" : "打开接管画面"}
          </Button>
          <Button
            variant="secondary"
            size="sm"
            data-testid="takeover-card-open-desktop-btn"
            onClick={() => openBrowserPanel("desktop")}
          >
            接手桌面
          </Button>
          {canOpenExternal && (
            <Button
              variant="ghost"
              size="sm"
              onClick={() => void platformBridge.openExternalUrl?.(interrupt.url)}
            >
              外部浏览器打开
            </Button>
          )}
        </div>

        <div className="flex items-center gap-2">
          <InterruptActionButton
            variant="secondary"
            disabled={isSubmitting || readOnly}
            loading={submittingAction === "aborted"}
            onClick={() => void runAction("aborted", () => onSubmit("aborted"))}
          >
            取消接管
          </InterruptActionButton>
          <InterruptActionButton
            variant="primary"
            disabled={isSubmitting || readOnly}
            loading={submittingAction === "resumed"}
            onClick={() => void runAction("resumed", () => onSubmit("resumed"))}
          >
            交还继续
          </InterruptActionButton>
        </div>
      </div>
    </div>
  );
};

export const PendingInterruptCard: React.FC<{ platformBridge: IPlatformBridge }> = ({
  platformBridge
}) => {
  const {
    pendingInterrupt,
    interruptSubmitting,
    interruptError,
    clientId,
    activeSessionStatus,
    activeSessionControl,
    sessionControlTakenOverBy,
    effectiveCatalog,
    submitClarification,
    submitApproval,
    submitTakeover
  } = useHarnessStore();

  if (!pendingInterrupt) return null;

  const isRemoteReadOnly =
    resolveSessionControlRole({
      clientId,
      activeSessionStatus,
      activeSessionControl,
      sessionControlTakenOverBy
    }) !== "controller";

  if (pendingInterrupt.kind === "clarification") {
    return (
      <ClarificationCard
        key={pendingInterrupt.interruptId}
        interrupt={pendingInterrupt}
        storeSubmitting={interruptSubmitting}
        storeError={interruptError}
        readOnly={isRemoteReadOnly}
        onSubmit={submitClarification}
      />
    );
  }

  if (pendingInterrupt.kind === "approval") {
    if (pendingInterrupt.approvalKind === "plan") {
      return (
        <PlanApprovalCard
          key={pendingInterrupt.interruptId}
          interrupt={pendingInterrupt}
          storeSubmitting={interruptSubmitting}
          storeError={interruptError}
          readOnly={isRemoteReadOnly}
          onSubmit={submitApproval}
        />
      );
    }
    return (
      <ApprovalCard
        key={pendingInterrupt.interruptId}
        interrupt={pendingInterrupt}
        storeSubmitting={interruptSubmitting}
        storeError={interruptError}
        readOnly={isRemoteReadOnly}
        allowedPermissionModes={effectiveCatalog?.policy?.allowedPermissionModes}
        onSubmit={submitApproval}
      />
    );
  }

  return (
    <TakeoverCard
      key={pendingInterrupt.interruptId}
      interrupt={pendingInterrupt}
      platformBridge={platformBridge}
      storeSubmitting={interruptSubmitting}
      storeError={interruptError}
      readOnly={false}
      onSubmit={submitTakeover}
    />
  );
};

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
  const openSettings = useHarnessStore((s) => s.openSettings);
  const clearSessionError = useHarnessStore((s) => s.clearSessionError);

  if (!sessionError) return null;

  const isSendFailure = sessionError.code === "SEND_MESSAGE_ERROR";
  const titleText = isSendFailure ? "发送消息失败" : "执行失败";
  const guidanceText = isSendFailure
    ? "请检查网关连接或模型设置后重新发送。"
    : "请核对供应商凭据或模型设置，或直接发送消息重试。";

  return (
    <div
      role="alert"
      data-testid="session-error-card"
      className="mx-auto my-3 w-full max-w-[740px] rounded-2xl px-4 py-3 text-xs bg-diff-del-bg border border-diff-del-fg text-fg"
    >
      <div className="flex items-start justify-between gap-3">
        <div className="flex min-w-0 items-start gap-2.5">
          <AlertTriangle
            className="mt-0.5 h-4 w-4 shrink-0 text-diff-del-fg"
            aria-hidden="true"
          />
          <div className="min-w-0 space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-[13px] font-semibold text-diff-del-fg">
                {titleText}
              </span>
              {sessionError.code && (
                <span
                  data-testid="session-error-code"
                  className="font-code rounded-md px-1.5 py-0.5 text-[10px] font-medium bg-elevated border border-subtle text-fg-secondary"
                >
                  {sessionError.code}
                </span>
              )}
            </div>
            <p
              data-testid="session-error-message"
              className="break-words text-[12.5px] leading-relaxed text-fg"
            >
              {sessionError.message}
            </p>
            <div className="flex flex-wrap items-center gap-2 pt-1">
              <span className="text-[11px] text-fg-secondary">
                {guidanceText}
              </span>
              <button
                type="button"
                onClick={() => openSettings("providers")}
                className="inline-flex items-center gap-1 rounded-lg px-2 py-1 text-[11px] font-medium transition hover:bg-hover bg-elevated border border-strong text-fg"
              >
                <SlidersHorizontal className="h-3 w-3" aria-hidden="true" />
                <span>打开设置</span>
              </button>
            </div>
          </div>
        </div>
        <button
          type="button"
          aria-label="关闭错误提示"
          title="关闭错误提示"
          onClick={clearSessionError}
          className="shrink-0 rounded-lg p-1 transition hover:bg-hover text-fg-secondary"
        >
          <X className="h-3.5 w-3.5" aria-hidden="true" />
        </button>
      </div>
    </div>
  );
};

/**
 * MCP 连接器运行时装载失败提醒卡片：仅在存在失败连接器时渲染，展示脱敏原因并引导打开设置。
 *
 * @author ding.shichen
 */
export const McpRuntimeWarningCard: React.FC = () => {
  const mcpWarnings = useHarnessStore((s) => s.mcpWarnings);
  const executionMode = useHarnessStore((s) => s.executionMode);
  const settings = useHarnessStore((s) => s.settings);
  const openSettings = useHarnessStore((s) => s.openSettings);
  const clearMcpWarnings = useHarnessStore((s) => s.clearMcpWarnings);

  const isCloudMode = executionMode === "cloud";
  const visibleWarnings = useMemo(() => {
    if (!isCloudMode) return mcpWarnings;
    const serverById = new Map((settings?.mcpServers ?? []).map((srv) => [srv.id, srv]));
    return mcpWarnings.filter((item) => {
      const matched = serverById.get(item.serverId);
      return Boolean(matched && isCloudOneClickMcpServer(matched));
    });
  }, [isCloudMode, mcpWarnings, settings?.mcpServers]);

  if (visibleWarnings.length === 0) return null;

  const titleText =
    visibleWarnings.length === 1
      ? isCloudMode
        ? `连接「${visibleWarnings[0]!.serverName}」不可用`
        : `MCP 连接器「${visibleWarnings[0]!.serverName}」不可用`
      : isCloudMode
        ? `${visibleWarnings.length} 个连接不可用`
        : `${visibleWarnings.length} 个 MCP 连接器不可用`;

  return (
    <div
      role="alert"
      data-testid="mcp-runtime-warning-card"
      className="mx-auto my-3 w-full max-w-[740px] rounded-2xl px-4 py-3 text-xs bg-status-warn-bg border border-strong text-fg"
    >
      <div className="flex items-start justify-between gap-3">
        <div className="flex min-w-0 items-start gap-2.5">
          <Plug
            className="mt-0.5 h-4 w-4 shrink-0 text-status-warn-fg"
            aria-hidden="true"
          />
          <div className="min-w-0 space-y-1.5">
            <div className="text-[13px] font-semibold text-status-warn-fg">
              {titleText}
            </div>
            <ul className="space-y-1 text-[12px] leading-relaxed text-fg">
              {visibleWarnings.map((item) => (
                <li key={item.serverId} className="break-words">
                  {visibleWarnings.length > 1 && (
                    <span className="font-medium">{item.serverName}：</span>
                  )}
                  <span>{item.error}</span>
                </li>
              ))}
            </ul>
            <div className="pt-0.5">
              <button
                type="button"
                onClick={() => openSettings("mcp")}
                className="inline-flex items-center gap-1 rounded-lg px-2 py-1 text-[11px] font-medium transition hover:bg-hover bg-elevated border border-strong text-fg"
              >
                <SlidersHorizontal className="h-3 w-3" aria-hidden="true" />
                <span>打开设置</span>
              </button>
            </div>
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

/**
 * 空会话首屏欢迎态：提供克制的标题引导、预设入口与无模型一步直达配置引导。
 * @author ding.shichen
 */
const EmptySessionWelcome: React.FC = () => {
  const settings = useHarnessStore((s) => s.settings);
  const connected = useHarnessStore((s) => s.connected);
  const authStatus = useHarnessStore((s) => s.authStatus);
  const executionMode = useHarnessStore((s) => s.executionMode);
  const activeSessionId = useHarnessStore((s) => s.activeSessionId);
  const pendingSessionIsEphemeral = useHarnessStore((s) => s.pendingSessionIsEphemeral);
  const activeEphemeralSession = useHarnessStore((s) => s.activeEphemeralSession);
  const createNewSession = useHarnessStore((s) => s.createNewSession);
  const pendingSessionGroupId = useHarnessStore((s) => s.pendingSessionGroupId);
  const sessionGroups = useHarnessStore((s) => s.sessionGroups);
  const bots = useHarnessStore((s) => s.bots);
  const orgMembers = useHarnessStore((s) => s.orgMembers);
  const currentUser = useHarnessStore((s) => s.currentUser);
  const activeSessionBotProfile = useHarnessStore((s) => s.activeSessionBotProfile);
  const openSettings = useHarnessStore((s) => s.openSettings);
  const presets = useHarnessStore((s) => s.presets);
  const activePresetId = useHarnessStore((s) => s.activePresetId);
  const applyPreset = useHarnessStore((s) => s.applyPreset);
  const [busyPresetId, setBusyPresetId] = useState<string | null>(null);

  const activeSession = useHarnessStore(
    useShallow((s) => s.sessions.find((item) => item.id === s.activeSessionId))
  );
  const isCloudImSession = executionMode === "cloud" && isBotOrGroupSession(activeSession);
  const isEphemeralMode = Boolean(pendingSessionIsEphemeral || activeEphemeralSession);

  const botsById = useMemo(() => {
    const map = new Map<string, (typeof bots)[number]>();
    for (const bot of bots) {
      map.set(bot.id, bot);
    }
    return map;
  }, [bots]);
  const usersById = useMemo(() => {
    const map = new Map<string, (typeof orgMembers)[number]>();
    for (const member of orgMembers) {
      map.set(member.userId, member);
    }
    return map;
  }, [orgMembers]);

  const pendingGroup = useMemo(
    () =>
      activeSessionId === null && !isEphemeralMode && pendingSessionGroupId
        ? sessionGroups.find((g) => g.id === pendingSessionGroupId) ?? null
        : null,
    [activeSessionId, isEphemeralMode, pendingSessionGroupId, sessionGroups]
  );

  const enabledModels = useMemo(() => getEnabledModels(settings), [settings]);
  const showModelSetup = (settings !== null || connected) && enabledModels.length === 0;

  const handleUsePreset = async (presetId: string) => {
    if (busyPresetId !== null) return;
    setBusyPresetId(presetId);
    try {
      await applyPreset(presetId);
    } catch {
      // 错误提示已由 applyPreset 统一弹出 Toast
    } finally {
      setBusyPresetId(null);
    }
  };

  if (isCloudImSession && activeSession) {
    if (activeSession.kind === "group") {
      return (
        <div
          data-testid="empty-im-session"
          className="mx-auto flex w-full max-w-[640px] flex-col items-center py-6 text-center"
        >
          <GroupAvatarView
            participants={activeSession.participants ?? []}
            botsById={botsById}
            usersById={usersById}
            size="lg"
            className="mb-2.5"
            testId="empty-im-group-avatar"
          />
          <h1 className="text-lg font-medium text-fg">{activeSession.title || "群聊"}</h1>
        </div>
      );
    }

    if (activeSession.kind === "user_dm") {
      const peer = activeSession.participants?.find(
        (p) => p.type === "user" && p.id !== currentUser?.id
      );
      const peerMember = peer ? orgMembers.find((m) => m.userId === peer.id) : undefined;
      const peerName = peerMember?.displayName || peer?.name || activeSession.title;
      return (
        <div
          data-testid="empty-im-session"
          className="mx-auto flex w-full max-w-[640px] flex-col items-center py-6 text-center"
        >
          <ParticipantAvatarView
            type="user"
            seed={peer?.id || activeSession.id}
            avatar={peerMember?.avatar ?? peer?.avatar}
            name={peerName}
            size="lg"
            className="mb-2.5"
            testId="empty-im-user-avatar"
          />
          <h1 className="text-lg font-medium text-fg">{peerName}</h1>
        </div>
      );
    }

    const matchedBot = activeSession.botId ? botsById.get(activeSession.botId) : undefined;
    const matchedProfile =
      activeSessionBotProfile && activeSessionBotProfile.sessionId === activeSession.id
        ? activeSessionBotProfile
        : undefined;
    const botName = matchedBot?.name || matchedProfile?.name || activeSession.title || "Bot";
    const botAvatar = matchedBot?.avatar ?? matchedProfile?.avatar;

    return (
      <div
        data-testid="empty-im-session"
        className="mx-auto flex w-full max-w-[640px] flex-col items-center py-6 text-center"
      >
        <BotAvatarView
          avatar={botAvatar}
          name={botName}
          size="lg"
          className="mb-2.5"
          testId="empty-im-bot-avatar"
        />
        <h1 className="text-lg font-medium text-fg">{botName}</h1>
      </div>
    );
  }

  return (
    <div
      data-testid="empty-session-welcome"
      data-draft-new-session={activeSessionId === null ? "true" : "false"}
      className="mx-auto flex w-full max-w-[640px] flex-col items-center py-4 text-center"
    >
      <div
        data-testid="empty-session-welcome-icon"
        className="mb-3 flex h-10 w-10 items-center justify-center rounded-2xl bg-accent-soft"
      >
        <Sparkles className="h-5 w-5 text-accent" />
      </div>

      <h1
        className="font-editorial text-[26px] font-normal leading-tight text-fg"
      >
        今天想一起完成什么？
      </h1>

      {isEphemeralMode && (
        <div
          data-testid="ephemeral-session-welcome-banner"
          className="mt-4 flex w-full flex-wrap items-center justify-between gap-3 rounded-2xl px-4 py-3 text-left bg-accent-soft border border-accent"
        >
          <div className="flex min-w-0 items-center gap-2.5">
            <EyeOff className="h-4 w-4 shrink-0 text-accent" />
            <span className="text-[12.5px] font-semibold text-fg">临时会话</span>
          </div>
          <button
            type="button"
            data-testid="switch-to-normal-session-btn"
            onClick={() => void createNewSession({ isEphemeral: false })}
            className="shrink-0 rounded-xl px-3 py-1.5 text-xs font-medium transition hover:bg-hover bg-elevated border border-subtle text-fg"
          >
            切回普通对话
          </button>
        </div>
      )}

      {pendingGroup && (
        <div
          data-testid="draft-session-group-hint"
          className="mt-3 inline-flex flex-wrap items-center justify-center gap-1.5 rounded-full px-3 py-1 text-[11.5px] bg-accent-soft border border-subtle text-accent"
        >
          <span>将在分组「{pendingGroup.name}」中创建</span>
          {(pendingGroup.systemInstructions?.trim() || (pendingGroup.references?.length ?? 0) > 0) && (
            <span className="opacity-85">
              ·{" "}
              {[
                pendingGroup.systemInstructions?.trim() ? "含专属指令" : "",
                pendingGroup.references?.length ? `${pendingGroup.references.length} 份参考资料` : ""
              ]
                .filter(Boolean)
                .join("、")}
            </span>
          )}
        </div>
      )}

      {showModelSetup && (
        <div
          role="region"
          aria-label="模型配置引导"
          data-welcome-model-setup
          className="mt-5 flex w-full flex-wrap items-center justify-between gap-3 rounded-2xl px-4 py-3 text-left bg-sidebar border border-strong"
        >
          <div className="flex min-w-0 items-center gap-3">
            <span
              className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-accent-soft text-accent"
            >
              <SlidersHorizontal className="h-4 w-4" />
            </span>
            <div className="min-w-0">
              <div className="text-[13px] font-medium text-fg">
                暂未配置可用模型
              </div>
            </div>
          </div>
          <button
            type="button"
            aria-label="前往设置配置模型"
            onClick={() => openSettings("providers")}
            className="shrink-0 rounded-xl px-3 py-1.5 text-xs font-medium text-on-solid transition hover:opacity-90 bg-accent"
          >
            配置模型
          </button>
        </div>
      )}

      {presets.length > 0 && (
        <div
          role="region"
          aria-label="新会话环境预设"
          className="mt-4 flex w-full flex-wrap items-center justify-center gap-1.5"
        >
          <span className="text-[11px] font-medium text-fg-muted">
            预设：
          </span>
          {presets.map((preset) => {
            const isActive = activePresetId === preset.id;
            const isBusy = busyPresetId === preset.id;
            return (
              <button
                key={preset.id}
                type="button"
                aria-label={`使用预设 ${preset.name}`}
                aria-pressed={isActive}
                disabled={busyPresetId !== null}
                onClick={() => void handleUsePreset(preset.id)}
                className={`inline-flex max-w-[200px] items-center gap-1.5 rounded-full px-2.5 py-1 text-[11px] transition hover:bg-hover disabled:opacity-60 border ${isActive ? "bg-accent-soft" : "bg-sidebar"} ${isActive ? "border-accent" : "border-subtle"} ${isActive ? "text-accent" : "text-fg-secondary"}`}
                title={
                  executionMode === "cloud"
                    ? preset.connectorIds.length > 0
                      ? `${preset.name} · ${formatPermissionModeLabel(preset.permissionMode)} · ${preset.connectorIds.length} 连接`
                      : `${preset.name} · ${formatPermissionModeLabel(preset.permissionMode)}`
                    : `${preset.name} · ${formatPermissionModeLabel(preset.permissionMode)} · ${preset.connectorIds.length} 连接`
                }
              >
                <span className="truncate font-medium">{preset.name}</span>
                <span className="font-code shrink-0 text-[10px] opacity-75">
                  {isBusy ? "..." : formatPermissionModeLabel(preset.permissionMode)}
                </span>
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
};

export const ChatThread: React.FC<{ platformBridge: IPlatformBridge }> = ({
  platformBridge
}) => {
  const messages = useHarnessStore((s) => s.messages);
  const activeSessionId = useHarnessStore((s) => s.activeSessionId);
  const isImSession = useHarnessStore((s) => isBotOrGroupSession(resolveActiveSession(s)));
  const sessionsLoading = useHarnessStore((s) => s.sessionsLoading);
  const sessionsCount = useHarnessStore((s) => s.sessions.length);
  const loadingSessionId = useHarnessStore((s) => s.loadingSessionId);
  const sessionLoadError = useHarnessStore((s) => s.sessionLoadError);
  const selectSession = useHarnessStore((s) => s.selectSession);
  const clearSessionLoadError = useHarnessStore((s) => s.clearSessionLoadError);
  const pendingSearchTarget = useHarnessStore((s) => s.pendingSearchTarget);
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
    if (!pendingSearchTarget || pendingSearchTarget.sessionId !== activeSessionId) {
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

    if (targetMsgId) {
      highlightMessageTemporarily(targetMsgId);
    }
    clearPendingSearchTarget();

    const container = threadRootRef.current ?? document;
    const immediateEl = locateMessageElementInContainer(
      container,
      targetMsgId,
      pendingSearchTarget.toolCallId
    );
    if (immediateEl instanceof HTMLElement) {
      immediateEl.scrollIntoView?.({ behavior: "smooth", block: "center" });
      return;
    }

    const rafId =
      typeof requestAnimationFrame === "function"
        ? requestAnimationFrame(() => {
            const el = locateMessageElementInContainer(
              container,
              targetMsgId,
              pendingSearchTarget.toolCallId
            );
            if (el instanceof HTMLElement) {
              el.scrollIntoView?.({ behavior: "smooth", block: "center" });
            }
          })
        : null;

    return () => {
      if (rafId !== null && typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(rafId);
      }
    };
  }, [
    activeSessionId,
    clearPendingSearchTarget,
    highlightMessageTemporarily,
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
      <ThreadPrimitive.Viewport
        ref={viewportRef}
        autoScroll={!isEmptyThread && !isLoadingSessionDetail && !showSessionLoadError}
        scrollToBottomOnInitialize={!isEmptyThread && !isLoadingSessionDetail && !showSessionLoadError}
        scrollToBottomOnThreadSwitch={!isEmptyThread && !isLoadingSessionDetail && !showSessionLoadError}
        className="slim-scroll flex-1 overflow-y-auto px-6 py-6"
      >
        {isLoadingSessionDetail ? (
          showThreadSkeleton ? (
            <ChatThreadSkeleton />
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
      {!isImSession && <LiveTodoStrip />}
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
