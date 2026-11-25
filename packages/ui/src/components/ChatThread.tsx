import React, { useEffect, useMemo, useRef, useState } from "react";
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
  FileDiff,
  FileText,
  Folder,
  GitCompare,
  Image as ImageIcon,
  Loader2,
  MonitorPlay,
  Plug,
  SlidersHorizontal,
  Sparkles,
  Terminal,
  X,
  XCircle
} from "lucide-react";
import {
  getEnabledModels,
  type AttachmentRef,
  type ClarifyingQuestion
} from "@tracking-harness/protocol";
import type { IPlatformBridge } from "../bridge/platform-bridge.js";
import { useHarnessStore, type PendingInterruptState } from "../store/useHarnessStore.js";
import { copyTextToClipboard, useOptionalContextMenu } from "./ContextMenu.js";
import { MarkdownContent } from "./MarkdownContent.js";
import { formatCompactTokens } from "../utils/context-metrics.js";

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
        <span>Thinking</span>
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

const ToolCallCapsule: React.FC<ToolCallMessagePartProps> = ({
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

  const isAwaitingInput = status.type === "requires-action" && Boolean(interrupt);
  const isRunning = status.type === "running";
  const isFailed =
    !isRunning && !isAwaitingInput && (Boolean(isError) || status.type === "incomplete");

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
          ) : (
            <CheckCircle2
              className="h-3.5 w-3.5 shrink-0"
              style={{ color: "var(--diff-add-fg)" }}
              aria-hidden="true"
            />
          )}
          <span className="truncate font-code font-medium" style={{ color: "var(--text-primary)" }}>
            {toolName}
          </span>
          {isAwaitingInput && (
            <span
              data-testid="tool-call-awaiting-badge"
              className="shrink-0 rounded-full px-1.5 py-0.5 text-[10px] font-medium"
              style={{
                backgroundColor: "var(--accent-soft)",
                color: "var(--accent)"
              }}
            >
              Awaiting input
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
              Failed
            </span>
          )}
        </div>
        <span className="shrink-0" style={{ color: isFailed ? "var(--diff-del-fg)" : "var(--text-muted)" }}>
          {isVerbose ? "Hide" : "Details"}
        </span>
      </button>

      {isVerbose && (
        <div className="mt-2 space-y-1.5 pt-2" style={{ borderTop: "1px solid var(--border-subtle)" }}>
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
              {typeof result === "string" ? result : JSON.stringify(result, null, 2)}
            </pre>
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

const UserMessageRow: React.FC = () => {
  const message = useAuiState((s) => s.message);
  const attachments = useHarnessStore(
    useShallow((s) => s.messages.find((m) => m.id === message.id)?.attachments ?? EMPTY_ATTACHMENTS)
  );
  const highlighted = useHarnessStore((s) => s.highlightedMessageId === message.id);
  const ctxMenu = useOptionalContextMenu();
  const insertIntoComposer = useHarnessStore((s) => s.insertIntoComposer);
  const showToast = useHarnessStore((s) => s.showToast);

  return (
    <div
      className="flex justify-end py-2"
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
          }
        ]);
      }}
    >
      <div
        className="flex max-w-[82%] min-w-0 flex-col gap-2 break-words rounded-2xl px-4 py-2.5 leading-relaxed transition-shadow duration-300"
        style={{
          backgroundColor: "var(--bg-composer)",
          border: highlighted ? "1px solid var(--accent)" : "1px solid var(--border-subtle)",
          boxShadow: highlighted ? "0 0 0 2px var(--accent-soft)" : undefined,
          color: "var(--text-primary)",
          fontSize: "var(--chat-user-font-size, 14.5px)"
        }}
      >
        <MessagePrimitive.Parts />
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
    </div>
  );
};

const AssistantMessageRow: React.FC = () => {
  const message = useAuiState((s) => s.message);
  const diffs = useHarnessStore(
    useShallow((s) => s.messages.find((m) => m.id === message.id)?.diffs ?? [])
  );
  const artifacts = useHarnessStore(
    useShallow((s) => s.messages.find((m) => m.id === message.id)?.artifacts ?? [])
  );
  const highlighted = useHarnessStore((s) => s.highlightedMessageId === message.id);
  const openDiff = useHarnessStore((s) => s.openDiff);
  const openArtifact = useHarnessStore((s) => s.openArtifact);
  const viewDensity = useHarnessStore((s) => s.viewDensity);
  const cycleViewDensity = useHarnessStore((s) => s.cycleViewDensity);
  const insertIntoComposer = useHarnessStore((s) => s.insertIntoComposer);
  const setModalOpen = useHarnessStore((s) => s.setModalOpen);
  const sendSideChat = useHarnessStore((s) => s.sendSideChat);
  const showToast = useHarnessStore((s) => s.showToast);
  const ctxMenu = useOptionalContextMenu();

  return (
    <div
      className="rounded-2xl py-3 transition-colors duration-300"
      data-message-id={message.id}
      data-message-role="assistant"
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

        ctxMenu.openContextMenu(e, [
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
          },
          { id: "msg-ast-div-2", type: "divider" },
          {
            id: "msg-ast-density",
            label: `切换视图密度（当前：${VIEW_DENSITY_LABEL[viewDensity] ?? viewDensity}）`,
            shortcut: "Ctrl+O",
            onSelect: cycleViewDensity
          }
        ]);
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
        aria-label="Live Execution Plan"
        className="mx-auto w-full min-w-0 max-w-[740px] rounded-xl px-3 py-2"
        style={{
          backgroundColor: "var(--bg-sidebar)",
          border: "1px solid var(--border-subtle)"
        }}
      >
        <div className="flex min-w-0 items-center gap-2">
          <Sparkles className="h-3.5 w-3.5 shrink-0" style={{ color: "var(--accent)" }} />
          <span
            className="min-w-0 truncate text-[11px] font-medium uppercase tracking-[0.12em]"
            style={{ color: "var(--text-secondary)" }}
          >
            Live Execution Plan
          </span>
          <button
            type="button"
            aria-expanded={expanded}
            aria-controls={contentId}
            aria-label={expanded ? "Collapse execution plan" : "Expand execution plan"}
            onClick={() => setExpanded((v) => !v)}
            className="ml-auto flex min-h-6 shrink-0 items-center gap-1 rounded-md px-1.5 py-1 transition hover:bg-[var(--bg-hover)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--accent)]"
            style={{ color: "var(--text-secondary)" }}
          >
            <span className="text-[10px]">
              {todos.filter((t) => t.status === "completed").length}/{todos.length} completed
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
            {answeredCount}/{interrupt.questions.length} answered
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
                    Select all that apply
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
                          Recommended
                        </span>
                      )}
                    </button>
                  );
                })}
              </div>
              {q.allowFreeText && (
                <input
                  type="text"
                  aria-label={`Custom answer for ${q.question}`}
                  placeholder="Or specify custom preference..."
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
          {!canSubmit ? "Select an option or enter a custom answer to continue." : ""}
        </span>
        <InterruptActionButton
          variant="primary"
          disabled={!canSubmit || isSubmitting}
          loading={submittingAction === "clarify"}
          muted={!canSubmit && !isSubmitting}
          onClick={() => void handleContinue()}
        >
          Continue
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
        <span>Approval Required: {interrupt.toolName}</span>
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
          Reject
        </InterruptActionButton>
        <InterruptActionButton
          variant="primary"
          disabled={isSubmitting}
          loading={submittingAction === "approve"}
          onClick={() => void runAction("approve", () => onSubmit("approve"))}
        >
          Approve Execution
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
          <span>Human Takeover Required ({interrupt.reason})</span>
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
          alt="Takeover Screenshot"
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
          Abort Task
        </InterruptActionButton>
        <InterruptActionButton
          variant="primary"
          disabled={isSubmitting}
          loading={submittingAction === "resumed"}
          onClick={() => void runAction("resumed", () => onSubmit("resumed"))}
        >
          I Solved It — Resume Agent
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
  const titleText = isSendFailure ? "Failed to send message" : "Execution failed";
  const guidanceText = isSendFailure
    ? "Check your gateway connection or model settings, then try sending again."
    : "Review your provider credentials or model settings, or send a message to retry.";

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
                <span>Open Settings</span>
              </button>
            </div>
          </div>
        </div>
        <button
          type="button"
          aria-label="Dismiss error"
          title="Dismiss error"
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
    title: "Map repository architecture",
    description: "Inspect packages, entry points, and event flow",
    prompt:
      "Map out the architecture of this workspace, key packages, entry points, and request/event flow.",
    Icon: Compass
  },
  {
    id: "git-review",
    title: "Review local Git changes",
    description: "Summarize diffs and spot potential edge cases",
    prompt:
      "Review current local Git changes in this workspace and highlight any edge cases or regressions.",
    Icon: GitCompare
  },
  {
    id: "diagnostics",
    title: "Diagnose build & tests",
    description: "Run checks and pinpoint failing root causes",
    prompt:
      "Check the project build, typecheck, and test suite, and summarize any issues with root causes.",
    Icon: Terminal
  },
  {
    id: "plan-artifact",
    title: "Draft an implementation plan",
    description: "Break down scope and emit a Markdown artifact",
    prompt:
      "Help me plan a new feature step by step and produce a structured Markdown summary artifact.",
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
  const insertIntoComposer = useHarnessStore((s) => s.insertIntoComposer);
  const setModalOpen = useHarnessStore((s) => s.setModalOpen);
  const presets = useHarnessStore((s) => s.presets);
  const activePresetId = useHarnessStore((s) => s.activePresetId);
  const applyPreset = useHarnessStore((s) => s.applyPreset);
  const [busyPresetId, setBusyPresetId] = useState<string | null>(null);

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
    <div className="mx-auto flex min-h-full w-full max-w-[640px] flex-col items-center justify-center py-4 text-center">
      <div
        className="mb-3 flex h-10 w-10 items-center justify-center rounded-2xl"
        style={{ backgroundColor: "var(--accent-soft)" }}
      >
        <Sparkles className="h-5 w-5" style={{ color: "var(--accent)" }} />
      </div>

      <h1
        className="font-editorial text-[26px] font-normal leading-tight"
        style={{ color: "var(--text-primary)" }}
      >
        What shall we work on today?
      </h1>
      <p
        className="mt-2 max-w-lg text-[12.5px] leading-relaxed"
        style={{ color: "var(--text-secondary)" }}
      >
        Start with a quick question, type <code className="font-code">@</code> to reference workspace
        files, or press <code className="font-code">+</code> to mount a local repository,
        connectors, or plugins.
      </p>

      {showModelSetup && (
        <div
          role="region"
          aria-label="Model setup guidance"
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
                No model configured yet
              </div>
              <div className="text-[11.5px]" style={{ color: "var(--text-secondary)" }}>
                {isCloudManagedOnly
                  ? "Ask your organization administrator to assign a model in Control Center, or open Settings to inspect assigned models."
                  : "Connect an API provider or local model in Settings to start chatting."}
              </div>
            </div>
          </div>
          <button
            type="button"
            aria-label="Set up a model in Settings"
            onClick={() => setModalOpen("settings", true)}
            className="shrink-0 rounded-xl px-3 py-1.5 text-xs font-medium text-white transition hover:opacity-90"
            style={{ backgroundColor: "var(--accent)" }}
          >
            Set up model
          </button>
        </div>
      )}

      {presets.length > 0 && (
        <div
          role="region"
          aria-label="Environment presets for new session"
          className="mt-4 flex w-full flex-wrap items-center justify-center gap-1.5"
        >
          <span className="text-[11px] font-medium" style={{ color: "var(--text-muted)" }}>
            Preset:
          </span>
          {presets.map((preset) => {
            const isActive = activePresetId === preset.id;
            const isBusy = busyPresetId === preset.id;
            return (
              <button
                key={preset.id}
                type="button"
                aria-label={`Use preset ${preset.name}`}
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
                title={`${preset.name} · ${preset.permissionMode} · ${preset.connectorIds.length} MCP`}
              >
                <span className="truncate font-medium">{preset.name}</span>
                <span className="font-code shrink-0 text-[10px] opacity-75">
                  {isBusy ? "..." : preset.permissionMode}
                </span>
              </button>
            );
          })}
        </div>
      )}

      <div className="mt-5 w-full @container">
        <div
          aria-label="Starter prompts"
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
  const ctxMenu = useOptionalContextMenu();
  const threadRootRef = useRef<HTMLDivElement>(null);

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
      <ThreadPrimitive.Viewport className="slim-scroll flex-1 overflow-y-auto px-6 py-6">
        {messages.length === 0 ? (
          <div className="mx-auto flex min-h-full w-full max-w-[740px] flex-col">
            <div className="flex flex-1 items-center justify-center">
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
                    {formatCompactTokens(compactions[compactions.length - 1]!.afterTokens)} tokens
                    {compactions[compactions.length - 1]!.focus
                      ? ` · focus: ${compactions[compactions.length - 1]!.focus}`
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
    </div>
  );
};
