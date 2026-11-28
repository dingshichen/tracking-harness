import React, { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import {
  MessagePrimitive,
  ThreadPrimitive,
  useAuiState,
  type ToolCallMessagePartProps
} from "@assistant-ui/react";
import {
  AlertTriangle,
  ArrowUpRight,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Circle,
  Clock,
  Compass,
  EyeOff,
  FileDiff,
  FileText,
  Folder,
  GitBranch,
  GitCompare,
  Globe,
  Image as ImageIcon,
  Loader2,
  MonitorPlay,
  Pencil,
  Plug,
  RefreshCw,
  RotateCcw,
  SlidersHorizontal,
  Sparkles,
  Terminal,
  X,
  XCircle
} from "lucide-react";
import {
  DEFAULT_WORKTREE_BRANCH_PREFIX,
  getEnabledModels,
  type AttachmentRef,
  type ClarifyingQuestion,
  type FileDiffRecord
} from "@tracking-harness/protocol";
import type { IPlatformBridge } from "../bridge/platform-bridge.js";
import { formatPermissionModeLabel, formatTakeoverReasonLabel } from "../utils/labels.js";
import {
  isAwaitingInterruptStatus,
  isEnvironmentGitRepo,
  useHarnessStore,
  type PendingInterruptState,
  type UiChatMessage
} from "../store/useHarnessStore.js";
import { copyTextToClipboard, useOptionalContextMenu } from "./ContextMenu.js";
import { MarkdownContent } from "./MarkdownContent.js";
import { ModalBackdrop } from "./Modals.js";
import { formatCompactTokens } from "../utils/context-metrics.js";
import { formatTokenCount, formatUsageSourceLabel } from "../utils/token-usage.js";

const EditorialTextPart: React.FC<{ text: string }> = ({ text }) => {
  if (!text.trim()) return null;
  return (
    <div
      data-testid="editorial-prose-block"
      className="leading-[1.72]"
      style={{
        color: "var(--text-primary)",
        fontSize: "var(--prose-font-size, 16px)"
      }}
    >
      <MarkdownContent content={text} />
    </div>
  );
};

const ReasoningPart: React.FC<{ text: string }> = ({ text }) => {
  const density = useHarnessStore((s) => s.viewDensity);
  const [open, setOpen] = useState(false);
  if (density === "summary" || !text.trim()) return null;
  const expanded = density === "verbose" || open;

  return (
    <div
      className="mb-2 rounded-xl px-3 py-2 text-xs"
      style={{
        backgroundColor: "var(--bg-sidebar)",
        border: "1px solid var(--border-subtle)"
      }}
    >
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="flex items-center gap-1.5 font-medium"
        style={{ color: "var(--text-secondary)" }}
      >
        {expanded ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
        <span>思考过程</span>
      </button>
      {expanded && (
        <div
          className="mt-1.5 whitespace-pre-wrap leading-relaxed"
          style={{ color: "var(--text-muted)" }}
        >
          {text}
        </div>
      )}
    </div>
  );
};

export const ToolCallCapsule: React.FC<ToolCallMessagePartProps> = ({
  toolCallId,
  toolName,
  args,
  result,
  isError,
  status,
  interrupt
}) => {
  const density = useHarnessStore((s) => s.viewDensity);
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

  const webHeaderTitle = useMemo(() => {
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
    return toolName;
  }, [toolName, args]);

  // Summary 视图折叠常规工具胶囊，但保留失败与等待用户决策的工具调用以便及时排查或操作
  if (density === "summary" && !isFailed && !isAwaitingInput) return null;
  const isVerbose = density === "verbose" || expanded;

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
      className="my-1.5 rounded-xl px-3 py-2 text-xs"
      style={{
        backgroundColor: "var(--bg-sidebar)",
        border: isFailed
          ? "1px solid var(--diff-del-fg)"
          : isAwaitingInput
            ? "1px solid var(--accent)"
            : "1px solid var(--border-subtle)"
      }}
    >
      <button
        type="button"
        aria-expanded={isVerbose}
        onClick={() => setExpanded((v) => !v)}
        className="flex w-full items-center justify-between gap-2"
      >
        <div className="flex min-w-0 items-center gap-2">
          {isAwaitingInput ? (
            <Clock
              className="h-3.5 w-3.5 shrink-0"
              style={{ color: "var(--accent)" }}
              aria-hidden="true"
            />
          ) : isRunning ? (
            <Loader2
              className="h-3.5 w-3.5 shrink-0 animate-spin"
              style={{ color: "var(--accent)" }}
              aria-hidden="true"
            />
          ) : isFailed ? (
            <XCircle
              className="h-3.5 w-3.5 shrink-0"
              style={{ color: "var(--diff-del-fg)" }}
              aria-hidden="true"
            />
          ) : toolName === "web_search" || toolName === "web_fetch" ? (
            <Globe
              className="h-3.5 w-3.5 shrink-0"
              style={{ color: "var(--accent)" }}
              aria-hidden="true"
            />
          ) : (
            <CheckCircle2
              className="h-3.5 w-3.5 shrink-0"
              style={{ color: "var(--diff-add-fg)" }}
              aria-hidden="true"
            />
          )}
          <span
            className={`truncate font-medium ${
              toolName === "web_search" || toolName === "web_fetch" ? "" : "font-code"
            }`}
            style={{ color: "var(--text-primary)" }}
          >
            {webHeaderTitle}
          </span>
          {webSearchResults && !isFailed && (
            <span
              data-testid="web-search-result-count"
              className="shrink-0 rounded-full px-1.5 py-0.5 text-[10px] font-medium"
              style={{
                backgroundColor: "var(--accent-soft)",
                color: "var(--accent)"
              }}
            >
              {webSearchResults.length} 条结果
            </span>
          )}
          {isAwaitingInput && (
            <span
              data-testid="tool-call-awaiting-badge"
              className="shrink-0 rounded-full px-1.5 py-0.5 text-[10px] font-medium"
              style={{
                backgroundColor: "var(--accent-soft)",
                color: "var(--accent)"
              }}
            >
              等待输入
            </span>
          )}
          {isFailed && (
            <span
              data-testid="tool-call-failed-badge"
              className="shrink-0 rounded-full px-1.5 py-0.5 text-[10px] font-medium"
              style={{
                backgroundColor: "var(--diff-del-bg)",
                color: "var(--diff-del-fg)"
              }}
            >
              失败
            </span>
          )}
        </div>
        <span className="shrink-0" style={{ color: isFailed ? "var(--diff-del-fg)" : "var(--text-muted)" }}>
          {isVerbose ? "收起" : "详情"}
        </span>
      </button>

      {isVerbose && (
        <div className="mt-2 space-y-1.5 pt-2" style={{ borderTop: "1px solid var(--border-subtle)" }}>
          {(webSearchResults || webFetchDoc) && !showRawJson ? (
            <div className="space-y-2">
              {webSearchResults && (
                <div className="space-y-1.5" data-testid="web-search-results-card">
                  {webSearchResults.length === 0 ? (
                    <div className="text-[11px]" style={{ color: "var(--text-muted)" }}>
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
                          className="rounded-lg px-2.5 py-2"
                          style={{
                            backgroundColor: "var(--bg-elevated)",
                            border: "1px solid var(--border-subtle)"
                          }}
                        >
                          <div className="flex items-center justify-between gap-2">
                            <a
                              href={item.url}
                              target="_blank"
                              rel="noreferrer"
                              className="truncate text-[11.5px] font-medium hover:underline"
                              style={{ color: "var(--accent)" }}
                            >
                              {item.title || item.url}
                            </a>
                            {typeof item.score === "number" && (
                              <span
                                className="font-code shrink-0 text-[10px]"
                                style={{ color: "var(--text-muted)" }}
                              >
                                相关度 {item.score.toFixed(2)}
                              </span>
                            )}
                          </div>
                          {host && (
                            <div className="font-code truncate text-[10px]" style={{ color: "var(--text-muted)" }}>
                              {host}
                            </div>
                          )}
                          {(item.snippet || item.summary) && (
                            <p
                              className="mt-1 line-clamp-2 text-[11px] leading-relaxed"
                              style={{ color: "var(--text-secondary)" }}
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
                  className="space-y-1.5 rounded-lg px-2.5 py-2"
                  data-testid="web-fetch-result-card"
                  style={{
                    backgroundColor: "var(--bg-elevated)",
                    border: "1px solid var(--border-subtle)"
                  }}
                >
                  <div className="flex items-center justify-between gap-2">
                    <a
                      href={webFetchDoc.url}
                      target="_blank"
                      rel="noreferrer"
                      className="truncate text-[11.5px] font-medium hover:underline"
                      style={{ color: "var(--accent)" }}
                    >
                      {webFetchDoc.title || webFetchDoc.url}
                    </a>
                    <span className="font-code shrink-0 text-[10px]" style={{ color: "var(--text-muted)" }}>
                      {webFetchDoc.totalChars ?? (webFetchDoc.content?.length ?? 0)} 字符
                      {webFetchDoc.truncated ? "（已截断）" : ""}
                    </span>
                  </div>
                  {webFetchDoc.content && (
                    <pre
                      className="slim-scroll max-h-40 overflow-auto whitespace-pre-wrap text-[11px] leading-relaxed"
                      style={{ color: "var(--text-secondary)" }}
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
                  onClick={() => setShowRawJson(true)}
                  className="text-[10.5px] hover:underline"
                  style={{ color: "var(--text-muted)" }}
                >
                  查看原始 JSON
                </button>
              </div>
            </div>
          ) : (
            <>
              {(webSearchResults || webFetchDoc) && showRawJson && (
                <div className="flex justify-end">
                  <button
                    type="button"
                    onClick={() => setShowRawJson(false)}
                    className="text-[10.5px] hover:underline"
                    style={{ color: "var(--text-muted)" }}
                  >
                    返回卡片视图
                  </button>
                </div>
              )}
              {/* Verbose 工具参数/结果：长行不折行但保留可见横滑（.slim-scroll），可滚到行尾（Issue #21） */}
              <pre className="font-code slim-scroll overflow-x-auto text-[11px]" style={{ color: "var(--text-secondary)" }}>
                {JSON.stringify(args, null, 2)}
              </pre>
              {result !== undefined && (
                <pre
                  data-testid={isFailed ? "tool-call-error-output" : "tool-call-output"}
                  className={`font-code slim-scroll max-h-40 overflow-auto text-[11px] ${
                    isFailed ? "rounded-lg p-2" : ""
                  }`}
                  style={
                    isFailed
                      ? {
                          backgroundColor: "var(--diff-del-bg)",
                          border: "1px solid var(--diff-del-fg)",
                          color: "var(--diff-del-fg)"
                        }
                      : { color: "var(--text-muted)" }
                  }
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
  if (isImageAttachment(att)) {
    return <ImageIcon className="h-3.5 w-3.5 shrink-0" style={{ color: "var(--accent)" }} aria-hidden="true" />;
  }
  if (att.kind === "folder") {
    return <Folder className="h-3.5 w-3.5 shrink-0" style={{ color: "var(--text-secondary)" }} aria-hidden="true" />;
  }
  if (att.kind === "connector") {
    return <Plug className="h-3.5 w-3.5 shrink-0" style={{ color: "var(--text-secondary)" }} aria-hidden="true" />;
  }
  return <FileText className="h-3.5 w-3.5 shrink-0" style={{ color: "var(--text-secondary)" }} aria-hidden="true" />;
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
}

const MessageActionsContext = createContext<MessageActionsContextValue | null>(null);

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
        <p className="leading-relaxed" style={{ color: "var(--text-primary)" }}>
          {modal.description}
        </p>

        {/* 非文件类外部副作用不可自动撤回明确警示 */}
        <div
          role="note"
          data-testid="rewind-nonfile-warning"
          className="flex items-start gap-2.5 rounded-xl px-3.5 py-2.5 text-xs leading-relaxed"
          style={{
            backgroundColor: "var(--bg-sidebar)",
            border: "1px solid var(--border-strong)",
            color: "var(--text-secondary)"
          }}
        >
          <AlertTriangle
            className="mt-0.5 h-4 w-4 shrink-0"
            style={{ color: "var(--status-warn-fg, var(--accent))" }}
            aria-hidden="true"
          />
          <span>
            注意：检查点与文件还原仅覆盖由文件工具记录的工作区文件快照；外部网络请求、数据库写入、第三方 API 或 Shell 产生的外部副作用无法自动撤回。
          </span>
        </div>

        {/* 受影响文件列表 */}
        <div
          className="rounded-xl p-3"
          style={{
            backgroundColor: "var(--bg-composer)",
            border: "1px solid var(--border-subtle)"
          }}
        >
          <div
            className="mb-2 flex items-center justify-between text-xs font-medium"
            style={{ color: "var(--text-secondary)" }}
          >
            <span>受影响的工作区文件变更（{modal.affectedFiles.length}）</span>
            <span>受影响回合：{modal.affectedTurnCount}</span>
          </div>
          {hasAffectedFiles ? (
            <ul className="slim-scroll max-h-36 space-y-1.5 overflow-y-auto text-xs">
              {modal.affectedFiles.map((file) => (
                <li
                  key={file.filePath}
                  className="flex items-center justify-between gap-2 rounded-lg px-2.5 py-1.5"
                  style={{
                    backgroundColor: "var(--bg-canvas)",
                    border: "1px solid var(--border-subtle)"
                  }}
                >
                  <span className="font-code min-w-0 truncate" title={file.filePath}>
                    {file.filePath}
                  </span>
                  <span className="font-code shrink-0 text-[11px]">
                    {file.willDelete ? (
                      <span style={{ color: "var(--diff-del-fg)" }}>新建文件（还原将删除）</span>
                    ) : (
                      <>
                        <span style={{ color: "var(--diff-add-fg)" }}>+{file.additions}</span>{" "}
                        <span style={{ color: "var(--diff-del-fg)" }}>-{file.deletions}</span>
                      </>
                    )}
                  </span>
                </li>
              ))}
            </ul>
          ) : (
            <p className="text-xs" style={{ color: "var(--text-muted)" }}>
              该范围内未检测到工作区文件变更记录。
            </p>
          )}
        </div>

        {/* 回退模式单选 */}
        <div role="radiogroup" aria-label="选择回退策略" className="space-y-2">
          <label
            data-testid="rewind-mode-chat-only"
            className="flex cursor-pointer items-start gap-2.5 rounded-xl px-3.5 py-2.5 transition"
            style={{
              backgroundColor: !restoreFiles ? "var(--accent-soft)" : "var(--bg-sidebar)",
              border: !restoreFiles ? "1px solid var(--accent)" : "1px solid var(--border-subtle)"
            }}
          >
            <input
              type="radio"
              name="rewind-restore-mode"
              className="mt-0.5 shrink-0"
              checked={!restoreFiles}
              onChange={() => setRestoreFiles(false)}
            />
            <div className="min-w-0">
              <div className="text-xs font-medium" style={{ color: "var(--text-primary)" }}>
                仅回退对话
              </div>
              <div className="mt-0.5 text-[11px]" style={{ color: "var(--text-secondary)" }}>
                仅裁剪对话历史与检查点状态，保留当前工作区中的全部文件修改。
              </div>
            </div>
          </label>

          <label
            data-testid="rewind-mode-restore-files"
            className={`flex items-start gap-2.5 rounded-xl px-3.5 py-2.5 transition ${
              hasAffectedFiles ? "cursor-pointer" : "cursor-not-allowed opacity-55"
            }`}
            style={{
              backgroundColor:
                restoreFiles && hasAffectedFiles ? "var(--accent-soft)" : "var(--bg-sidebar)",
              border:
                restoreFiles && hasAffectedFiles
                  ? "1px solid var(--accent)"
                  : "1px solid var(--border-subtle)"
            }}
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
              <div className="text-xs font-medium" style={{ color: "var(--text-primary)" }}>
                回退对话并还原该回合文件变更
              </div>
              <div className="mt-0.5 text-[11px]" style={{ color: "var(--text-secondary)" }}>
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
            className="rounded-lg px-3 py-1.5 text-xs font-medium transition hover:opacity-85 disabled:opacity-50"
            style={{
              backgroundColor: "var(--bg-sidebar)",
              border: "1px solid var(--border-subtle)",
              color: "var(--text-secondary)"
            }}
          >
            取消
          </button>
          <button
            type="button"
            data-testid="message-action-confirm-btn"
            disabled={submitting}
            onClick={() => void handleConfirm()}
            className="inline-flex items-center gap-1.5 rounded-lg px-3.5 py-1.5 text-xs font-medium transition hover:opacity-90 disabled:opacity-50"
            style={{
              backgroundColor: "var(--accent)",
              color: "#ffffff"
            }}
          >
            {submitting && <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />}
            <span>{modal.confirmLabel}</span>
          </button>
        </div>
      </div>
    </ModalBackdrop>
  );
};

const UserMessageRow: React.FC = () => {
  const message = useAuiState((s) => s.message);
  const storeMessage = useHarnessStore(
    useShallow((s) => s.messages.find((m) => m.id === message.id))
  );
  const attachments = storeMessage?.attachments ?? EMPTY_ATTACHMENTS;
  const highlighted = useHarnessStore((s) => s.highlightedMessageId === message.id);
  const activeSessionId = useHarnessStore((s) => s.activeSessionId);
  const activeSessionStatus = useHarnessStore((s) => s.activeSessionStatus);
  const anyStreaming = useHarnessStore((s) => s.messages.some((m) => m.isStreaming));
  const sendShortcut = useHarnessStore((s) => s.sendShortcut);
  const ctxMenu = useOptionalContextMenu();
  const insertIntoComposer = useHarnessStore((s) => s.insertIntoComposer);
  const showToast = useHarnessStore((s) => s.showToast);
  const actions = useContext(MessageActionsContext);

  const [isEditing, setIsEditing] = useState(false);
  const [draftText, setDraftText] = useState("");
  const editTextareaRef = useRef<HTMLTextAreaElement>(null);

  const isRunning = activeSessionStatus === "running" || anyStreaming;
  const isMutationBlocked =
    !activeSessionId || isRunning || isAwaitingInterruptStatus(activeSessionStatus);

  useEffect(() => {
    setIsEditing(false);
  }, [message.id, activeSessionId]);

  useEffect(() => {
    if (isEditing) {
      editTextareaRef.current?.focus();
    }
  }, [isEditing]);

  const startEditing = () => {
    if (isMutationBlocked) return;
    const raw = extractAuiMessageText(message) || storeMessage?.text || "";
    setDraftText(raw);
    setIsEditing(true);
  };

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

  return (
    <div
      className="group flex flex-col items-end py-2"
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
            {
              id: "msg-user-quote-sel",
              label: "引用到输入框",
              onSelect: () => {
                insertIntoComposer(`> ${selected.replace(/\n/g, "\n> ")}\n\n`, "append");
              }
            },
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
          {
            id: "msg-user-fork",
            label: "从此消息分叉新会话",
            disabled: !activeSessionId || isRunning,
            onSelect: () =>
              actions?.forkFromMessage({ messageId: message.id, userMessageId: message.id })
          },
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
      <div
        className={`flex min-w-0 flex-col gap-2 break-words rounded-2xl px-4 py-2.5 leading-relaxed transition-shadow duration-300 ${
          isEditing ? "w-full max-w-[82%]" : "max-w-[82%]"
        }`}
        style={{
          backgroundColor: "var(--bg-composer)",
          border:
            highlighted || isEditing
              ? "1px solid var(--accent)"
              : "1px solid var(--border-subtle)",
          boxShadow: highlighted || isEditing ? "0 0 0 2px var(--accent-soft)" : undefined,
          color: "var(--text-primary)",
          fontSize: "var(--chat-user-font-size, 14.5px)"
        }}
      >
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
              className="w-full resize-y rounded-xl px-3 py-2 text-sm outline-none"
              style={{
                backgroundColor: "var(--bg-canvas)",
                border: "1px solid var(--border-strong)",
                color: "var(--text-primary)"
              }}
            />
            <div className="flex items-center justify-end gap-2">
              <button
                type="button"
                data-testid="user-message-edit-cancel"
                onClick={() => setIsEditing(false)}
                className="rounded-lg px-2.5 py-1 text-xs transition hover:opacity-85"
                style={{
                  backgroundColor: "var(--bg-sidebar)",
                  border: "1px solid var(--border-subtle)",
                  color: "var(--text-secondary)"
                }}
              >
                取消
              </button>
              <button
                type="button"
                data-testid="user-message-edit-submit"
                disabled={isMutationBlocked}
                onClick={submitEdit}
                className="rounded-lg px-3 py-1 text-xs font-medium transition hover:opacity-90 disabled:opacity-50"
                style={{
                  backgroundColor: "var(--accent)",
                  color: "#ffffff"
                }}
              >
                保存并重发
              </button>
            </div>
          </div>
        ) : (
          <MessagePrimitive.Parts />
        )}
        {attachments.length > 0 && (
          <div
            data-testid="user-message-attachments"
            className="flex min-w-0 flex-wrap gap-1.5"
          >
            {attachments.map((att) => {
              const sizeLabel = formatAttachmentSize(att.sizeBytes);
              return (
                <span
                  key={att.id}
                  title={att.name}
                  data-attachment-id={att.id}
                  data-attachment-kind={att.kind}
                  className="inline-flex max-w-full min-w-0 items-center gap-1.5 rounded-full px-2.5 py-1 text-xs"
                  style={{
                    backgroundColor: "var(--bg-sidebar)",
                    border: "1px solid var(--border-strong)",
                    color: "var(--text-primary)"
                  }}
                >
                  {renderAttachmentIcon(att)}
                  <span className="min-w-0 truncate font-medium">{att.name}</span>
                  {sizeLabel && (
                    <span
                      className="shrink-0 text-[10px]"
                      style={{ color: "var(--text-muted)" }}
                    >
                      {sizeLabel}
                    </span>
                  )}
                </span>
              );
            })}
          </div>
        )}
      </div>

      {!isEditing && (
        <div
          className="mt-1 flex flex-wrap items-center justify-end gap-1 opacity-75 transition-opacity group-hover:opacity-100 focus-within:opacity-100"
          data-testid="user-message-actions"
        >
          <button
            type="button"
            data-testid="msg-action-edit"
            aria-label="编辑重发"
            title={isMutationBlocked ? "当前回合运行中，暂不可编辑重发" : "编辑并重发此消息"}
            disabled={isMutationBlocked}
            onClick={startEditing}
            className="inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[11px] transition hover:opacity-100 disabled:cursor-not-allowed disabled:opacity-40"
            style={{
              color: "var(--text-secondary)",
              backgroundColor: "transparent"
            }}
          >
            <Pencil className="h-3 w-3 shrink-0" aria-hidden="true" />
            <span>编辑重发</span>
          </button>
          <button
            type="button"
            data-testid="msg-action-fork"
            aria-label="从此分叉"
            title={!activeSessionId || isRunning ? "当前回合运行中，暂不可分叉" : "从此消息分叉新会话"}
            disabled={!activeSessionId || isRunning}
            onClick={() =>
              actions?.forkFromMessage({ messageId: message.id, userMessageId: message.id })
            }
            className="inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[11px] transition hover:opacity-100 disabled:cursor-not-allowed disabled:opacity-40"
            style={{
              color: "var(--text-secondary)",
              backgroundColor: "transparent"
            }}
          >
            <GitBranch className="h-3 w-3 shrink-0" aria-hidden="true" />
            <span>从此分叉</span>
          </button>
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
            className="inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[11px] transition hover:opacity-100 disabled:cursor-not-allowed disabled:opacity-40"
            style={{
              color: "var(--text-secondary)",
              backgroundColor: "transparent"
            }}
          >
            <RotateCcw className="h-3 w-3 shrink-0" aria-hidden="true" />
            <span>回退到此处前</span>
          </button>
        </div>
      )}
    </div>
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
  const activeSessionStatus = useHarnessStore((s) => s.activeSessionStatus);
  const diffs = storeMsg?.diffs ?? [];
  const artifacts = storeMsg?.artifacts ?? [];
  const highlighted = useHarnessStore((s) => s.highlightedMessageId === message.id);
  const usage = useHarnessStore(
    useShallow((s) => s.messages.find((m) => m.id === message.id)?.usage)
  );
  const openDiff = useHarnessStore((s) => s.openDiff);
  const openArtifact = useHarnessStore((s) => s.openArtifact);
  const viewDensity = useHarnessStore((s) => s.viewDensity);
  const cycleViewDensity = useHarnessStore((s) => s.cycleViewDensity);
  const insertIntoComposer = useHarnessStore((s) => s.insertIntoComposer);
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
  const showTurnActions =
    isTurnTail && !storeMsg?.isStreaming && Boolean(turnUserMsgId || resolvedCheckpointId);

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

  return (
    <div
      className="group rounded-2xl py-3 transition-colors duration-300"
      data-message-id={message.id}
      data-message-role="assistant"
      data-checkpoint-id={resolvedCheckpointId ?? undefined}
      data-turn-user-message-id={turnUserMsgId ?? undefined}
      data-search-highlighted={highlighted ? "true" : undefined}
      style={
        highlighted
          ? {
              backgroundColor: "var(--accent-soft)",
              boxShadow: "0 0 0 1px var(--accent)",
              paddingLeft: "12px",
              paddingRight: "12px"
            }
          : undefined
      }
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
            {
              id: "msg-ast-quote",
              label: "引用到输入框",
              onSelect: () => {
                insertIntoComposer(`> ${selected.replace(/\n/g, "\n> ")}\n\n`, "append");
              }
            },
            {
              id: "msg-ast-side",
              label: "在侧边对话中追问",
              shortcut: "Ctrl+;",
              onSelect: () => {
                setModalOpen("sideChat", true);
                void sendSideChat(`请结合上下文进一步解释：\n\n${selected}`);
              }
            },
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
          {
            id: "msg-ast-side-open",
            label: "在侧边对话中继续追问",
            shortcut: "Ctrl+;",
            onSelect: () => {
              setModalOpen("sideChat", true);
            }
          }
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
            },
            {
              id: "msg-ast-rewind",
              label: hasSubsequentTurns && resolvedCheckpointId ? "回退到此检查点" : "撤销本回合",
              disabled: isActionBusy,
              onSelect: triggerRewind
            }
          );
        }

        menuItems.push(
          { id: "msg-ast-div-2", type: "divider" },
          {
            id: "msg-ast-density",
            label: `切换视图密度（当前：${VIEW_DENSITY_LABEL[viewDensity] ?? viewDensity}）`,
            shortcut: "Ctrl+O",
            onSelect: cycleViewDensity
          }
        );

        ctxMenu.openContextMenu(e, menuItems);
      }}
    >
      <MessagePrimitive.Parts
        components={{
          Text: EditorialTextPart,
          Reasoning: ReasoningPart,
          tools: {
            Fallback: ToolCallCapsule
          }
        }}
      />

      {/* Inline Diff & Artifact Pills */}
      {(diffs.length > 0 || artifacts.length > 0) && (
        <div className="mt-2.5 flex flex-wrap gap-2" data-message-pills>
          {diffs.slice(-3).map((d) => (
            <button
              key={d.diffId}
              type="button"
              data-pill-kind="diff"
              onClick={() => openDiff(d.diffId)}
              className="flex items-center gap-1.5 rounded-full px-2.5 py-1 text-xs transition hover:opacity-85"
              style={{
                backgroundColor: "var(--bg-sidebar)",
                border: "1px solid var(--border-subtle)"
              }}
            >
              <FileDiff className="h-3.5 w-3.5" style={{ color: "var(--text-secondary)" }} />
              <span className="font-code">{d.filePath}</span>
              <span className="font-code" style={{ color: "var(--diff-add-fg)" }}>
                +{d.additions}
              </span>
              <span className="font-code" style={{ color: "var(--diff-del-fg)" }}>
                -{d.deletions}
              </span>
            </button>
          ))}
          {artifacts.slice(-2).map((a) => (
            <button
              key={a.artifactId}
              type="button"
              data-pill-kind="artifact"
              onClick={() => openArtifact(a.artifactId)}
              className="flex items-center gap-1.5 rounded-full px-2.5 py-1 text-xs transition hover:opacity-85"
              style={{
                backgroundColor: "var(--accent-soft)",
                color: "var(--accent)"
              }}
            >
              <Sparkles className="h-3.5 w-3.5" />
              <span>
                {a.title} (v{a.version})
              </span>
            </button>
          ))}
        </div>
      )}

      {showTurnActions && (
        <div
          className="mt-2 flex flex-wrap items-center gap-1 opacity-75 transition-opacity group-hover:opacity-100 focus-within:opacity-100"
          data-testid="assistant-message-actions"
        >
          {turnUserMsgId && (
            <button
              type="button"
              data-testid="msg-action-regenerate"
              aria-label="重新生成"
              title={isRegenerateBlocked ? "当前回合运行中，暂不可重新生成" : "基于原用户指令重新生成本回合回复"}
              disabled={isRegenerateBlocked}
              onClick={() =>
                actions?.openRegenerateConfirm({
                  messageId: message.id,
                  userMessageId: turnUserMsgId
                })
              }
              className="inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[11px] transition hover:opacity-100 disabled:cursor-not-allowed disabled:opacity-40"
              style={{
                color: "var(--text-secondary)",
                backgroundColor: "transparent"
              }}
            >
              <RefreshCw className="h-3 w-3 shrink-0" aria-hidden="true" />
              <span>重新生成</span>
            </button>
          )}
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
            className="inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[11px] transition hover:opacity-100 disabled:cursor-not-allowed disabled:opacity-40"
            style={{
              color: "var(--text-secondary)",
              backgroundColor: "transparent"
            }}
          >
            <GitBranch className="h-3 w-3 shrink-0" aria-hidden="true" />
            <span>从此分叉</span>
          </button>
          {(hasSubsequentTurns && resolvedCheckpointId) || turnUserMsgId ? (
            <button
              type="button"
              data-testid="msg-action-rewind"
              aria-label={hasSubsequentTurns && resolvedCheckpointId ? "回退到此检查点" : "撤销本回合"}
              title={
                isActionBusy
                  ? "当前回合运行中，暂不可回退"
                  : hasSubsequentTurns && resolvedCheckpointId
                    ? "保留至此检查点为止的对话并回退后续回合"
                    : "回退到本回合开始前"
              }
              disabled={isActionBusy}
              onClick={triggerRewind}
              className="inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[11px] transition hover:opacity-100 disabled:cursor-not-allowed disabled:opacity-40"
              style={{
                color: "var(--text-secondary)",
                backgroundColor: "transparent"
              }}
            >
              <RotateCcw className="h-3 w-3 shrink-0" aria-hidden="true" />
              <span>
                {hasSubsequentTurns && resolvedCheckpointId ? "回退到此检查点" : "撤销本回合"}
              </span>
            </button>
          ) : null}
          {resolvedCheckpointId && (
            <span
              className="font-code ml-1 text-[10px] select-none"
              style={{ color: "var(--text-muted)" }}
              title={`LangGraph 检查点：${resolvedCheckpointId}`}
              data-testid="msg-checkpoint-badge"
            >
              cp:{resolvedCheckpointId.slice(-6)}
            </span>
          )}
        </div>
      )}

      {usage && (usage.totalTokens > 0 || usage.inputTokens > 0 || usage.outputTokens > 0) && (
        <div
          data-testid="message-token-usage"
          className="font-code mt-2 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[10.5px]"
          style={{ color: "var(--text-muted)" }}
        >
          <span>{formatUsageSourceLabel(usage.source)}</span>
          {usage.modelLabel && <span>· {usage.modelLabel}</span>}
          <span>
            · {formatTokenCount(usage.totalTokens)} Token（输入 {formatTokenCount(usage.inputTokens)} / 输出{" "}
            {formatTokenCount(usage.outputTokens)}
            {usage.cachedInputTokens > 0 ? ` / 缓存 ${formatTokenCount(usage.cachedInputTokens)}` : ""}
            ）
          </span>
        </div>
      )}
    </div>
  );
};

export const LiveTodoStrip: React.FC = () => {
  const todos = useHarnessStore((s) => s.todos);
  const [expanded, setExpanded] = useState(true);
  const contentId = React.useId();
  if (todos.length === 0) return null;

  return (
    <div data-live-todo-container className="min-w-0 shrink-0 px-6 pb-3">
      <section
        aria-label="实时执行计划"
        className="mx-auto w-full min-w-0 max-w-[740px] rounded-xl px-3 py-2"
        style={{
          backgroundColor: "var(--bg-sidebar)",
          border: "1px solid var(--border-subtle)"
        }}
      >
        <div className="flex min-w-0 items-center gap-2">
          <Sparkles className="h-3.5 w-3.5 shrink-0" style={{ color: "var(--accent)" }} />
          <span
            className="min-w-0 truncate text-[11px] font-medium tracking-[0.06em]"
            style={{ color: "var(--text-secondary)" }}
          >
            实时执行计划
          </span>
          <button
            type="button"
            aria-expanded={expanded}
            aria-controls={contentId}
            aria-label={expanded ? "收起执行计划" : "展开执行计划"}
            onClick={() => setExpanded((v) => !v)}
            className="ml-auto flex min-h-6 shrink-0 items-center gap-1 rounded-md px-1.5 py-1 transition hover:bg-[var(--bg-hover)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--accent)]"
            style={{ color: "var(--text-secondary)" }}
          >
            <span className="text-[10px]">
              已完成 {todos.filter((t) => t.status === "completed").length}/{todos.length}
            </span>
            {expanded ? <ChevronDown className="h-3 w-3" /> : <ChevronRight className="h-3 w-3" />}
          </button>
        </div>
        {expanded && (
          <div
            id={contentId}
            className="slim-scroll mt-1.5 max-h-[128px] space-y-1 overflow-y-auto pr-0.5"
            data-todo-list
          >
            {todos.map((todo) => (
              <div key={todo.id} className="flex min-w-0 items-start gap-2 text-[12px] leading-5">
                {todo.status === "completed" ? (
                  <CheckCircle2 className="mt-[3px] h-3.5 w-3.5 shrink-0" style={{ color: "var(--diff-add-fg)" }} />
                ) : todo.status === "in_progress" ? (
                  <Loader2 className="mt-[3px] h-3.5 w-3.5 shrink-0 animate-spin" style={{ color: "var(--accent)" }} />
                ) : (
                  <Circle className="mt-[3px] h-3.5 w-3.5 shrink-0" style={{ color: "var(--text-muted)" }} />
                )}
                <span
                  className="min-w-0 break-words"
                  style={{
                    color: todo.status === "completed" ? "var(--text-muted)" : "var(--text-primary)",
                    textDecoration: todo.status === "completed" ? "line-through" : "none"
                  }}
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
      className="mt-3 break-words rounded-lg px-2.5 py-1.5 text-[11px]"
      style={{
        backgroundColor: "var(--diff-del-bg)",
        color: "var(--diff-del-fg)"
      }}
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
  onClick: () => void;
  children: React.ReactNode;
}> = ({ variant, disabled = false, loading = false, muted = false, onClick, children }) => {
  const baseStyle: React.CSSProperties =
    variant === "primary"
      ? muted
        ? {
            backgroundColor: "var(--bg-hover)",
            color: "var(--text-muted)",
            border: "1px solid var(--border-subtle)"
          }
        : {
            backgroundColor: "var(--accent)",
            color: "#ffffff"
          }
      : {
          backgroundColor: "var(--bg-hover)",
          color: "var(--text-primary)"
        };

  return (
    <button
      type="button"
      disabled={disabled}
      aria-busy={loading || undefined}
      onClick={onClick}
      className={`inline-flex items-center gap-1.5 rounded-xl text-xs ${
        variant === "primary" ? "px-3.5 py-1.5 font-medium" : "px-3 py-1.5"
      } ${
        loading
          ? "cursor-wait opacity-75"
          : disabled
            ? "cursor-not-allowed opacity-65"
            : "cursor-pointer hover:opacity-90"
      }`}
      style={baseStyle}
    >
      {loading && <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />}
      <span>{children}</span>
    </button>
  );
};

const ClarificationOptionIndicator: React.FC<{
  multiSelect: boolean;
  selected: boolean;
}> = ({ multiSelect, selected }) => (
  <span
    aria-hidden="true"
    className={`flex h-4 w-4 shrink-0 items-center justify-center ${
      multiSelect ? "rounded-[5px]" : "rounded-full"
    }`}
    style={{
      backgroundColor: selected ? "var(--accent)" : "transparent",
      border: selected ? "1.5px solid var(--accent)" : "1.5px solid var(--border-strong)"
    }}
  >
    {selected &&
      (multiSelect ? (
        <Check className="h-3 w-3 text-white" strokeWidth={2.5} />
      ) : (
        <span className="h-1.5 w-1.5 rounded-full bg-white" />
      ))}
  </span>
);

const ClarificationCard: React.FC<{
  interrupt: Extract<PendingInterruptState, { kind: "clarification" }>;
  storeSubmitting: boolean;
  storeError: string | null;
  onSubmit: (answers: Record<string, string | string[]>) => Promise<void>;
}> = ({ interrupt, storeSubmitting, storeError, onSubmit }) => {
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
      className="mx-auto my-3 w-full max-w-[740px] rounded-2xl p-4"
      style={{
        backgroundColor: "var(--bg-elevated)",
        border: "1px solid var(--border-strong)",
        boxShadow: "var(--shadow-popover)"
      }}
    >
      <div className="flex items-start justify-between gap-2">
        <div>
          <div className="text-sm font-semibold" style={{ color: "var(--text-primary)" }}>
            {interrupt.title}
          </div>
          {interrupt.description && (
            <div className="mt-1 text-xs" style={{ color: "var(--text-secondary)" }}>
              {interrupt.description}
            </div>
          )}
        </div>
        {interrupt.questions.length > 1 && (
          <span className="shrink-0 text-[11px]" style={{ color: "var(--text-muted)" }}>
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
                <div className="text-xs font-medium" style={{ color: "var(--text-primary)" }}>
                  {q.question}
                </div>
                {q.multiSelect && (
                  <span className="text-[11px]" style={{ color: "var(--text-muted)" }}>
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
                      className="flex items-center justify-between gap-3 rounded-xl px-3 py-2 text-left text-xs disabled:cursor-not-allowed disabled:opacity-65"
                      style={{
                        backgroundColor: selected ? "var(--accent-soft)" : "var(--bg-sidebar)",
                        border: selected
                          ? "1px solid var(--accent)"
                          : "1px solid var(--border-subtle)"
                      }}
                    >
                      <span className="flex min-w-0 items-center gap-2.5">
                        <ClarificationOptionIndicator
                          multiSelect={q.multiSelect}
                          selected={selected}
                        />
                        <span className="min-w-0">
                          <span
                            className="block break-words font-medium"
                            style={{ color: "var(--text-primary)" }}
                          >
                            {opt.label}
                          </span>
                          {opt.description && (
                            <span
                              className="mt-0.5 block break-words text-[11px]"
                              style={{ color: "var(--text-secondary)" }}
                            >
                              {opt.description}
                            </span>
                          )}
                        </span>
                      </span>
                      {opt.recommended && (
                        <span
                          className="shrink-0 rounded-full px-2 py-0.5 text-[10px] font-medium"
                          style={{
                            backgroundColor: selected
                              ? "var(--accent)"
                              : "var(--accent-soft)",
                            color: selected ? "#ffffff" : "var(--accent)"
                          }}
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
                  className="w-full rounded-lg px-2.5 py-1.5 text-xs outline-none transition disabled:cursor-not-allowed disabled:opacity-65"
                  style={{
                    backgroundColor: "var(--bg-sidebar)",
                    color: "var(--text-primary)",
                    border: hasFreeText
                      ? "1px solid var(--accent)"
                      : "1px solid var(--border-subtle)"
                  }}
                />
              )}
            </div>
          );
        })}
      </div>

      <InterruptErrorAlert message={displayError} />

      <div className="mt-3 flex items-center justify-between gap-2">
        <span className="text-[11px]" style={{ color: "var(--text-muted)" }}>
          {!canSubmit ? "请选择一个选项或输入自定义回答后继续。" : ""}
        </span>
        <InterruptActionButton
          variant="primary"
          disabled={!canSubmit || isSubmitting}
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

const ApprovalCard: React.FC<{
  interrupt: Extract<PendingInterruptState, { kind: "approval" }>;
  storeSubmitting: boolean;
  storeError: string | null;
  onSubmit: (decision: "approve" | "edit" | "reject") => Promise<void>;
}> = ({ interrupt, storeSubmitting, storeError, onSubmit }) => {
  const { isSubmitting, submittingAction, displayError, runAction } = useInterruptSubmit(
    interrupt.interruptId,
    storeSubmitting,
    storeError
  );

  return (
    <div
      className="mx-auto my-3 w-full max-w-[740px] rounded-2xl p-4"
      style={{
        backgroundColor: "var(--bg-elevated)",
        border: "1px solid var(--accent)"
      }}
    >
      <div className="flex items-center gap-2 text-sm font-semibold">
        <AlertTriangle className="h-4 w-4" style={{ color: "var(--accent)" }} />
        <span>需要工具审批：{interrupt.toolName}</span>
      </div>
      <p className="mt-1 text-xs" style={{ color: "var(--text-secondary)" }}>
        {interrupt.description}
      </p>
      <pre
        className="font-code slim-scroll mt-2 max-h-36 overflow-auto rounded-lg p-2 text-[11px]"
        style={{ backgroundColor: "var(--bg-sidebar)" }}
      >
        {JSON.stringify(interrupt.args, null, 2)}
      </pre>
      <InterruptErrorAlert message={displayError} />
      <div className="mt-3 flex justify-end gap-2">
        <InterruptActionButton
          variant="secondary"
          disabled={isSubmitting}
          loading={submittingAction === "reject"}
          onClick={() => void runAction("reject", () => onSubmit("reject"))}
        >
          拒绝
        </InterruptActionButton>
        <InterruptActionButton
          variant="primary"
          disabled={isSubmitting}
          loading={submittingAction === "approve"}
          onClick={() => void runAction("approve", () => onSubmit("approve"))}
        >
          批准执行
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
  onSubmit: (resolution: "resumed" | "aborted") => Promise<void>;
}> = ({ interrupt, platformBridge, storeSubmitting, storeError, onSubmit }) => {
  const { isSubmitting, submittingAction, displayError, runAction } = useInterruptSubmit(
    interrupt.interruptId,
    storeSubmitting,
    storeError
  );

  return (
    <div
      className="mx-auto my-3 w-full max-w-[740px] rounded-2xl p-4"
      style={{
        backgroundColor: "var(--bg-elevated)",
        border: "1px solid var(--accent)"
      }}
    >
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-2 text-sm font-semibold">
          <MonitorPlay className="h-4 w-4" style={{ color: "var(--accent)" }} />
          <span>需要人工接管（{formatTakeoverReasonLabel(interrupt.reason)}）</span>
        </div>
        <span className="font-code text-xs" style={{ color: "var(--text-muted)" }}>
          {interrupt.url}
        </span>
      </div>
      <p className="mt-1 text-xs" style={{ color: "var(--text-secondary)" }}>
        {interrupt.message}
      </p>

      {interrupt.vncUrl && platformBridge.renderTakeoverViewport ? (
        <div className="mt-3 h-72 w-full overflow-hidden rounded-xl border border-[var(--border-subtle)]">
          {platformBridge.renderTakeoverViewport({ vncUrl: interrupt.vncUrl })}
        </div>
      ) : interrupt.screenshotBase64 ? (
        <img
          alt="接管页面截图"
          src={`data:image/png;base64,${interrupt.screenshotBase64}`}
          className="mt-3 max-h-60 rounded-xl border border-[var(--border-subtle)]"
        />
      ) : null}

      <InterruptErrorAlert message={displayError} />

      <div className="mt-3 flex justify-end gap-2">
        <InterruptActionButton
          variant="secondary"
          disabled={isSubmitting}
          loading={submittingAction === "aborted"}
          onClick={() => void runAction("aborted", () => onSubmit("aborted"))}
        >
          中止任务
        </InterruptActionButton>
        <InterruptActionButton
          variant="primary"
          disabled={isSubmitting}
          loading={submittingAction === "resumed"}
          onClick={() => void runAction("resumed", () => onSubmit("resumed"))}
        >
          已完成处理，继续执行
        </InterruptActionButton>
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
    submitClarification,
    submitApproval,
    submitTakeover
  } = useHarnessStore();

  if (!pendingInterrupt) return null;

  if (pendingInterrupt.kind === "clarification") {
    return (
      <ClarificationCard
        key={pendingInterrupt.interruptId}
        interrupt={pendingInterrupt}
        storeSubmitting={interruptSubmitting}
        storeError={interruptError}
        onSubmit={submitClarification}
      />
    );
  }

  if (pendingInterrupt.kind === "approval") {
    return (
      <ApprovalCard
        key={pendingInterrupt.interruptId}
        interrupt={pendingInterrupt}
        storeSubmitting={interruptSubmitting}
        storeError={interruptError}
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
      onSubmit={submitTakeover}
    />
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
      className="mx-auto my-3 w-full max-w-[740px] rounded-2xl px-4 py-3 text-xs"
      style={{
        backgroundColor: "var(--diff-del-bg)",
        border: "1px solid var(--diff-del-fg)",
        color: "var(--text-primary)"
      }}
    >
      <div className="flex items-start justify-between gap-3">
        <div className="flex min-w-0 items-start gap-2.5">
          <AlertTriangle
            className="mt-0.5 h-4 w-4 shrink-0"
            style={{ color: "var(--diff-del-fg)" }}
            aria-hidden="true"
          />
          <div className="min-w-0 space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-[13px] font-semibold" style={{ color: "var(--diff-del-fg)" }}>
                {titleText}
              </span>
              {sessionError.code && (
                <span
                  data-testid="session-error-code"
                  className="font-code rounded-md px-1.5 py-0.5 text-[10px] font-medium"
                  style={{
                    backgroundColor: "var(--bg-elevated)",
                    border: "1px solid var(--border-subtle)",
                    color: "var(--text-secondary)"
                  }}
                >
                  {sessionError.code}
                </span>
              )}
            </div>
            <p
              data-testid="session-error-message"
              className="break-words text-[12.5px] leading-relaxed"
              style={{ color: "var(--text-primary)" }}
            >
              {sessionError.message}
            </p>
            <div className="flex flex-wrap items-center gap-2 pt-1">
              <span className="text-[11px]" style={{ color: "var(--text-secondary)" }}>
                {guidanceText}
              </span>
              <button
                type="button"
                onClick={() => openSettings("providers")}
                className="inline-flex items-center gap-1 rounded-lg px-2 py-1 text-[11px] font-medium transition hover:bg-[var(--bg-hover)]"
                style={{
                  backgroundColor: "var(--bg-elevated)",
                  border: "1px solid var(--border-strong)",
                  color: "var(--text-primary)"
                }}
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
          className="shrink-0 rounded-lg p-1 transition hover:bg-[var(--bg-hover)]"
          style={{ color: "var(--text-secondary)" }}
        >
          <X className="h-3.5 w-3.5" aria-hidden="true" />
        </button>
      </div>
    </div>
  );
};

interface StarterPromptItem {
  id: string;
  title: string;
  description: string;
  prompt: string;
  Icon: React.FC<{ className?: string; style?: React.CSSProperties }>;
}

const STARTER_PROMPTS: StarterPromptItem[] = [
  {
    id: "architecture",
    title: "梳理仓库架构",
    description: "查看核心包结构、入口文件与事件流转",
    prompt: "请梳理当前工作区的整体架构、核心子包、入口文件以及请求/事件流转方式。",
    Icon: Compass
  },
  {
    id: "git-review",
    title: "审查本地 Git 变更",
    description: "汇总 Diff 变动并排查潜在边界问题",
    prompt: "请审查当前工作区的本地 Git 变更，重点指出潜在边界情况或回归风险。",
    Icon: GitCompare
  },
  {
    id: "diagnostics",
    title: "诊断构建与测试",
    description: "运行检查并定位失败原因",
    prompt: "请检查当前项目的构建、类型检查与测试套件，并汇总失败项及根因。",
    Icon: Terminal
  },
  {
    id: "plan-artifact",
    title: "起草实施方案",
    description: "拆解需求范围并生成 Markdown 产物",
    prompt: "请帮我分步骤规划一个新功能，并输出结构化的 Markdown 方案摘要产物。",
    Icon: FileText
  }
];

/**
 * 空会话首屏欢迎态：提供克制的模型配置一步直达引导与可点击快捷提示卡片。
 * @author ding.shichen
 */
const EmptySessionWelcome: React.FC = () => {
  const settings = useHarnessStore((s) => s.settings);
  const connected = useHarnessStore((s) => s.connected);
  const authStatus = useHarnessStore((s) => s.authStatus);
  const executionMode = useHarnessStore((s) => s.executionMode);
  const activeSessionId = useHarnessStore((s) => s.activeSessionId);
  const environment = useHarnessStore((s) => s.environment);
  const pendingSessionUseWorktree = useHarnessStore((s) => s.pendingSessionUseWorktree);
  const setPendingSessionUseWorktree = useHarnessStore((s) => s.setPendingSessionUseWorktree);
  const pendingSessionIsEphemeral = useHarnessStore((s) => s.pendingSessionIsEphemeral);
  const activeEphemeralSession = useHarnessStore((s) => s.activeEphemeralSession);
  const createNewSession = useHarnessStore((s) => s.createNewSession);
  const openSettings = useHarnessStore((s) => s.openSettings);
  const pendingSessionGroupId = useHarnessStore((s) => s.pendingSessionGroupId);
  const sessionGroups = useHarnessStore((s) => s.sessionGroups);
  const insertIntoComposer = useHarnessStore((s) => s.insertIntoComposer);
  const setModalOpen = useHarnessStore((s) => s.setModalOpen);
  const presets = useHarnessStore((s) => s.presets);
  const activePresetId = useHarnessStore((s) => s.activePresetId);
  const applyPreset = useHarnessStore((s) => s.applyPreset);
  const [busyPresetId, setBusyPresetId] = useState<string | null>(null);

  const isEphemeralMode = Boolean(pendingSessionIsEphemeral || activeEphemeralSession);
  const canToggleWorktree =
    activeSessionId === null && !isEphemeralMode && isEnvironmentGitRepo(environment);
  const worktreeBranchPrefix =
    settings?.worktreePreferences?.worktreeBranchPrefix ?? DEFAULT_WORKTREE_BRANCH_PREFIX;

  const pendingGroup = useMemo(
    () =>
      activeSessionId === null && !isEphemeralMode && pendingSessionGroupId
        ? sessionGroups.find((g) => g.id === pendingSessionGroupId) ?? null
        : null,
    [activeSessionId, isEphemeralMode, pendingSessionGroupId, sessionGroups]
  );

  const enabledModels = useMemo(() => getEnabledModels(settings), [settings]);
  const showModelSetup = (settings !== null || connected) && enabledModels.length === 0;
  const isCloudManagedOnly = authStatus === "authenticated" && executionMode === "cloud";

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

  return (
    <div
      data-testid="empty-session-welcome"
      data-draft-new-session={activeSessionId === null ? "true" : "false"}
      className="mx-auto flex w-full max-w-[640px] flex-col items-center py-4 text-center"
    >
      <div
        data-testid="empty-session-welcome-icon"
        className="mb-3 flex h-10 w-10 items-center justify-center rounded-2xl"
        style={{ backgroundColor: "var(--accent-soft)" }}
      >
        <Sparkles className="h-5 w-5" style={{ color: "var(--accent)" }} />
      </div>

      <h1
        className="font-editorial text-[26px] font-normal leading-tight"
        style={{ color: "var(--text-primary)" }}
      >
        今天想一起完成什么？
      </h1>
      <p
        className="mt-2 max-w-lg text-[12.5px] leading-relaxed"
        style={{ color: "var(--text-secondary)" }}
      >
        可以直接提出问题，输入 <code className="font-code">@</code> 引用工作区文件，或点击{" "}
        <code className="font-code">+</code> 挂载本地仓库、连接器与插件。
      </p>

      {isEphemeralMode && (
        <div
          data-testid="ephemeral-session-welcome-banner"
          className="mt-4 flex w-full flex-wrap items-center justify-between gap-3 rounded-2xl px-4 py-3 text-left"
          style={{
            backgroundColor: "var(--accent-soft)",
            border: "1px solid var(--accent)"
          }}
        >
          <div className="flex min-w-0 items-start gap-2.5">
            <EyeOff className="mt-0.5 h-4 w-4 shrink-0" style={{ color: "var(--accent)" }} />
            <div className="min-w-0">
              <div className="text-[12.5px] font-semibold" style={{ color: "var(--text-primary)" }}>
                临时会话模式（关闭即彻底清理）
              </div>
              <p className="mt-0.5 text-[11px] leading-relaxed" style={{ color: "var(--text-secondary)" }}>
                不会写入历史记录、全文索引或本地缓存；禁止置顶、归档、分组、Worktree 与组织分享。模型请求仍受企业中控配额与审计管控。
              </p>
            </div>
          </div>
          <button
            type="button"
            data-testid="switch-to-normal-session-btn"
            onClick={() => void createNewSession({ isEphemeral: false })}
            className="shrink-0 rounded-xl px-3 py-1.5 text-xs font-medium transition hover:bg-[var(--bg-hover)]"
            style={{
              backgroundColor: "var(--bg-elevated)",
              border: "1px solid var(--border-subtle)",
              color: "var(--text-primary)"
            }}
          >
            切回普通对话
          </button>
        </div>
      )}

      {pendingGroup && (
        <div
          data-testid="draft-session-group-hint"
          className="mt-3 inline-flex flex-wrap items-center justify-center gap-1.5 rounded-full px-3 py-1 text-[11.5px]"
          style={{
            backgroundColor: "var(--accent-soft)",
            border: "1px solid var(--border-subtle)",
            color: "var(--accent)"
          }}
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

      {canToggleWorktree && (
        <div
          data-testid="new-session-worktree-toggle-bar"
          className="mt-4 flex w-full flex-wrap items-center justify-between gap-2.5 rounded-2xl px-4 py-2.5 text-left"
          style={{
            backgroundColor: "var(--bg-sidebar)",
            border: pendingSessionUseWorktree
              ? "1px solid var(--accent)"
              : "1px solid var(--border-strong)"
          }}
        >
          <div className="flex min-w-0 items-center gap-2.5">
            <span
              className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg"
              style={{
                backgroundColor: pendingSessionUseWorktree
                  ? "var(--accent-soft)"
                  : "var(--bg-hover)",
                color: pendingSessionUseWorktree ? "var(--accent)" : "var(--text-secondary)"
              }}
            >
              <GitBranch className="h-3.5 w-3.5" />
            </span>
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-[12.5px] font-medium" style={{ color: "var(--text-primary)" }}>
                  使用独立 Git Worktree
                </span>
                <span
                  className="rounded-md px-1.5 py-0.5 font-code text-[10.5px]"
                  style={{
                    backgroundColor: "var(--bg-hover)",
                    color: "var(--text-secondary)"
                  }}
                >
                  分支前缀：{worktreeBranchPrefix}
                </span>
              </div>
              <p className="text-[11px]" style={{ color: "var(--text-muted)" }}>
                新建隔离分支与工作区目录，避免多会话并行改码互相覆盖
              </p>
            </div>
          </div>
          <div className="flex shrink-0 items-center gap-2">
            <button
              type="button"
              onClick={() => openSettings("worktree")}
              className="rounded-lg px-2 py-1 text-[11px] transition hover:bg-[var(--bg-hover)]"
              style={{ color: "var(--text-secondary)" }}
            >
              修改前缀
            </button>
            <button
              type="button"
              role="switch"
              aria-checked={pendingSessionUseWorktree}
              aria-label="使用独立 Git Worktree"
              data-testid="new-session-worktree-toggle"
              onClick={() => setPendingSessionUseWorktree(!pendingSessionUseWorktree)}
              className="relative inline-flex h-5 w-9 shrink-0 cursor-pointer items-center rounded-full transition"
              style={{
                backgroundColor: pendingSessionUseWorktree
                  ? "var(--accent)"
                  : "var(--border-strong)"
              }}
            >
              <span
                className="inline-block h-3.5 w-3.5 rounded-full bg-white transition-transform"
                style={{
                  transform: pendingSessionUseWorktree ? "translateX(18px)" : "translateX(3px)"
                }}
              />
            </button>
          </div>
        </div>
      )}

      {showModelSetup && (
        <div
          role="region"
          aria-label="模型配置引导"
          data-welcome-model-setup
          className="mt-5 flex w-full flex-wrap items-center justify-between gap-3 rounded-2xl px-4 py-3 text-left"
          style={{
            backgroundColor: "var(--bg-sidebar)",
            border: "1px solid var(--border-strong)"
          }}
        >
          <div className="flex min-w-0 items-center gap-3">
            <span
              className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl"
              style={{ backgroundColor: "var(--accent-soft)", color: "var(--accent)" }}
            >
              <SlidersHorizontal className="h-4 w-4" />
            </span>
            <div className="min-w-0">
              <div className="text-[13px] font-medium" style={{ color: "var(--text-primary)" }}>
                暂未配置可用模型
              </div>
              <div className="text-[11.5px]" style={{ color: "var(--text-secondary)" }}>
                {isCloudManagedOnly
                  ? "请联系组织管理员在中控台分配可用模型，或打开设置查看已分配模型。"
                  : "请在设置中配置 API 供应商或本地模型后开始对话。"}
              </div>
            </div>
          </div>
          <button
            type="button"
            aria-label="前往设置配置模型"
            onClick={() => setModalOpen("settings", true)}
            className="shrink-0 rounded-xl px-3 py-1.5 text-xs font-medium text-white transition hover:opacity-90"
            style={{ backgroundColor: "var(--accent)" }}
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
          <span className="text-[11px] font-medium" style={{ color: "var(--text-muted)" }}>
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
                className="inline-flex max-w-[200px] items-center gap-1.5 rounded-full px-2.5 py-1 text-[11px] transition hover:bg-[var(--bg-hover)] disabled:opacity-60"
                style={{
                  backgroundColor: isActive ? "var(--accent-soft)" : "var(--bg-sidebar)",
                  border: isActive
                    ? "1px solid var(--accent)"
                    : "1px solid var(--border-subtle)",
                  color: isActive ? "var(--accent)" : "var(--text-secondary)"
                }}
                title={`${preset.name} · ${formatPermissionModeLabel(preset.permissionMode)} · ${preset.connectorIds.length} MCP`}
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

      <div className="mt-5 w-full @container">
        <div
          aria-label="快捷开始提示"
          className="grid grid-cols-1 gap-2.5 @md:grid-cols-2"
        >
          {STARTER_PROMPTS.map((item) => {
            const Icon = item.Icon;
            return (
              <button
                key={item.id}
                type="button"
                data-starter-prompt={item.id}
                onClick={() => insertIntoComposer(item.prompt, "replace")}
                className="group flex flex-col justify-between rounded-2xl px-3.5 py-3 text-left transition hover:bg-[var(--bg-hover)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--accent)]"
                style={{
                  backgroundColor: "var(--bg-sidebar)",
                  border: "1px solid var(--border-subtle)"
                }}
              >
                <div className="flex w-full items-center gap-2">
                  <Icon className="h-3.5 w-3.5 shrink-0" style={{ color: "var(--accent)" }} />
                  <span
                    className="truncate text-[13px] font-medium"
                    style={{ color: "var(--text-primary)" }}
                  >
                    {item.title}
                  </span>
                  <ArrowUpRight
                    className="ml-auto h-3.5 w-3.5 shrink-0 opacity-0 transition-opacity group-hover:opacity-70 group-focus-visible:opacity-70"
                    style={{ color: "var(--text-secondary)" }}
                  />
                </div>
                <span
                  className="mt-1 text-[11.5px] leading-snug"
                  style={{ color: "var(--text-secondary)" }}
                >
                  {item.description}
                </span>
              </button>
            );
          })}
        </div>
      </div>
    </div>
  );
};

export const ChatThread: React.FC<{ platformBridge: IPlatformBridge }> = ({
  platformBridge
}) => {
  const messages = useHarnessStore((s) => s.messages);
  const activeSessionId = useHarnessStore((s) => s.activeSessionId);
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

  useEffect(() => {
    setActionDialog(null);
  }, [activeSessionId]);

  // 空会话首次渲染或从已有消息切换至空会话时始终重置到顶部，防止残留滚动位裁切欢迎页图标与标题
  useLayoutEffect(() => {
    if (!isEmptyThread) return;
    const resetTop = () => {
      if (viewportRef.current) {
        viewportRef.current.scrollTop = 0;
      }
    };
    resetTop();
    if (typeof requestAnimationFrame !== "function") return;
    const rafId = requestAnimationFrame(resetTop);
    return () => cancelAnimationFrame(rafId);
  }, [isEmptyThread, activeSessionId]);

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
      const currentMessages = useHarnessStore.getState().messages;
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
      void forkSession(input);
    },
    [forkSession]
  );

  const messageActionsValue = useMemo<MessageActionsContextValue>(
    () => ({
      openEditConfirm,
      openRegenerateConfirm,
      openRewindConfirm,
      forkFromMessage
    }),
    [forkFromMessage, openEditConfirm, openRegenerateConfirm, openRewindConfirm]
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
    const locateElement = (): Element | null => {
      if (pendingSearchTarget.toolCallId) {
        const tcEl = Array.from(container.querySelectorAll("[data-tool-call-id]")).find(
          (node) => node.getAttribute("data-tool-call-id") === pendingSearchTarget.toolCallId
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
    };

    const immediateEl = locateElement();
    if (immediateEl instanceof HTMLElement) {
      immediateEl.scrollIntoView?.({ behavior: "smooth", block: "center" });
      return;
    }

    const rafId =
      typeof requestAnimationFrame === "function"
        ? requestAnimationFrame(() => {
            const el = locateElement();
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
            {
              id: "thread-quote-sel",
              label: "引用到输入框",
              onSelect: () => {
                useHarnessStore
                  .getState()
                  .insertIntoComposer(`> ${selected.replace(/\n/g, "\n> ")}\n\n`, "append");
              }
            }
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
        ]);
      }}
      className="flex h-full flex-col overflow-hidden"
    >
      <ThreadPrimitive.Viewport
        ref={viewportRef}
        autoScroll={!isEmptyThread}
        scrollToBottomOnInitialize={!isEmptyThread}
        scrollToBottomOnThreadSwitch={!isEmptyThread}
        className="slim-scroll flex-1 overflow-y-auto px-6 py-6"
      >
        {isEmptyThread ? (
          <div className="mx-auto flex min-h-full w-full max-w-[740px] flex-col">
            <div data-testid="empty-session-welcome-wrapper" className="my-auto w-full">
              <EmptySessionWelcome />
            </div>
            <SessionErrorCard />
          </div>
        ) : (
          <div className="mx-auto max-w-[740px]">
            <ThreadPrimitive.Messages
              components={{
                UserMessage: UserMessageRow,
                AssistantMessage: AssistantMessageRow
              }}
            />
            {compactions.length > 0 && (
              <div
                data-testid="chat-compaction-banner"
                className="my-3 flex items-center justify-center"
              >
                <span
                  className="font-code inline-flex max-w-full items-center gap-1.5 truncate rounded-full px-3 py-1 text-[11px]"
                  style={{
                    backgroundColor: "var(--bg-sidebar)",
                    border: "1px solid var(--border-subtle)",
                    color: "var(--text-secondary)"
                  }}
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
            <PendingInterruptCard platformBridge={platformBridge} />
            <SessionErrorCard />
          </div>
        )}
      </ThreadPrimitive.Viewport>
      <LiveTodoStrip />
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
