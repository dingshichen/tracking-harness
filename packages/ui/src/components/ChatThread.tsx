import React, { useState } from "react";
import {
  MessagePrimitive,
  ThreadPrimitive,
  useAuiState,
  type ToolCallMessagePartProps
} from "@assistant-ui/react";
import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Circle,
  FileDiff,
  Loader2,
  MonitorPlay,
  Sparkles
} from "lucide-react";
import type { IPlatformBridge } from "../bridge/platform-bridge.js";
import { useHarnessStore } from "../store/useHarnessStore.js";
import { copyTextToClipboard, useOptionalContextMenu } from "./ContextMenu.js";
import { MarkdownContent } from "./MarkdownContent.js";

const EditorialTextPart: React.FC<{ text: string }> = ({ text }) => {
  if (!text.trim()) return null;
  return (
    <div className="text-[16px] leading-[1.72]" style={{ color: "var(--text-primary)" }}>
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
  toolName,
  args,
  result,
  status
}) => {
  const density = useHarnessStore((s) => s.viewDensity);
  const [expanded, setExpanded] = useState(false);

  if (density === "summary") return null;
  const isVerbose = density === "verbose" || expanded;
  const isRunning = status.type === "running";

  return (
    <div
      className="my-1.5 rounded-xl px-3 py-2 text-xs"
      style={{
        backgroundColor: "var(--bg-sidebar)",
        border: "1px solid var(--border-subtle)"
      }}
    >
      <button
        type="button"
        onClick={() => setExpanded((v) => !v)}
        className="flex w-full items-center justify-between gap-2"
      >
        <div className="flex items-center gap-2">
          {isRunning ? (
            <Loader2 className="h-3.5 w-3.5 animate-spin" style={{ color: "var(--accent)" }} />
          ) : (
            <CheckCircle2 className="h-3.5 w-3.5" style={{ color: "var(--diff-add-fg)" }} />
          )}
          <span className="font-code font-medium" style={{ color: "var(--text-primary)" }}>
            {toolName}
          </span>
        </div>
        <span style={{ color: "var(--text-muted)" }}>
          {isVerbose ? "Hide" : "Details"}
        </span>
      </button>

      {isVerbose && (
        <div className="mt-2 space-y-1.5 pt-2" style={{ borderTop: "1px solid var(--border-subtle)" }}>
          <pre className="font-code overflow-x-auto text-[11px]" style={{ color: "var(--text-secondary)" }}>
            {JSON.stringify(args, null, 2)}
          </pre>
          {result !== undefined && (
            <pre className="font-code max-h-40 overflow-auto text-[11px]" style={{ color: "var(--text-muted)" }}>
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

const UserMessageRow: React.FC = () => {
  const message = useAuiState((s) => s.message);
  const ctxMenu = useOptionalContextMenu();
  const insertIntoComposer = useHarnessStore((s) => s.insertIntoComposer);
  const showToast = useHarnessStore((s) => s.showToast);

  return (
    <div
      className="flex justify-end py-2"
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
        className="max-w-[82%] rounded-2xl px-4 py-2.5 text-[14.5px] leading-relaxed"
        style={{
          backgroundColor: "var(--bg-composer)",
          border: "1px solid var(--border-subtle)",
          color: "var(--text-primary)"
        }}
      >
        <MessagePrimitive.Parts />
      </div>
    </div>
  );
};

const AssistantMessageRow: React.FC = () => {
  const message = useAuiState((s) => s.message);
  const diffs = useHarnessStore((s) => s.diffs);
  const openDiff = useHarnessStore((s) => s.openDiff);
  const artifacts = useHarnessStore((s) => s.artifacts);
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
      className="py-3"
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
        <div className="mt-2.5 flex flex-wrap gap-2">
          {diffs.slice(-3).map((d) => (
            <button
              key={d.diffId}
              type="button"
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
  if (todos.length === 0) return null;

  return (
    <div
      className="mx-auto mb-3 w-full max-w-[740px] rounded-2xl px-4 py-2.5 text-xs"
      style={{
        backgroundColor: "var(--bg-sidebar)",
        border: "1px solid var(--border-subtle)"
      }}
    >
      <div className="mb-1.5 font-medium" style={{ color: "var(--text-secondary)" }}>
        Live Execution Plan
      </div>
      <div className="space-y-1">
        {todos.map((t) => (
          <div key={t.id} className="flex items-center gap-2">
            {t.status === "completed" ? (
              <CheckCircle2 className="h-3.5 w-3.5 shrink-0" style={{ color: "var(--diff-add-fg)" }} />
            ) : t.status === "in_progress" ? (
              <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" style={{ color: "var(--accent)" }} />
            ) : (
              <Circle className="h-3.5 w-3.5 shrink-0" style={{ color: "var(--text-muted)" }} />
            )}
            <span
              style={{
                color: t.status === "completed" ? "var(--text-muted)" : "var(--text-primary)",
                textDecoration: t.status === "completed" ? "line-through" : "none"
              }}
            >
              {t.content}
            </span>
          </div>
        ))}
      </div>
    </div>
  );
};

export const PendingInterruptCard: React.FC<{ platformBridge: IPlatformBridge }> = ({
  platformBridge
}) => {
  const {
    pendingInterrupt,
    submitClarification,
    submitApproval,
    submitTakeover
  } = useHarnessStore();
  const [answers, setAnswers] = useState<Record<string, string | string[]>>({});
  const [freeText, setFreeText] = useState<Record<string, string>>({});

  if (!pendingInterrupt) return null;

  if (pendingInterrupt.kind === "clarification") {
    return (
      <div
        className="mx-auto my-3 w-full max-w-[740px] rounded-2xl p-4"
        style={{
          backgroundColor: "var(--bg-elevated)",
          border: "1px solid var(--border-strong)",
          boxShadow: "var(--shadow-popover)"
        }}
      >
        <div className="text-sm font-semibold" style={{ color: "var(--text-primary)" }}>
          {pendingInterrupt.title}
        </div>
        {pendingInterrupt.description && (
          <div className="mt-1 text-xs" style={{ color: "var(--text-secondary)" }}>
            {pendingInterrupt.description}
          </div>
        )}
        <div className="mt-3 space-y-3">
          {pendingInterrupt.questions.map((q) => (
            <div key={q.id} className="space-y-1.5">
              <div className="text-xs font-medium" style={{ color: "var(--text-primary)" }}>
                {q.question}
              </div>
              <div className="grid gap-1.5">
                {q.options.map((opt) => {
                  const selected = q.multiSelect
                    ? Array.isArray(answers[q.id]) && (answers[q.id] as string[]).includes(opt.id)
                    : answers[q.id] === opt.id;
                  return (
                    <button
                      key={opt.id}
                      type="button"
                      onClick={() => {
                        if (q.multiSelect) {
                          const prev = Array.isArray(answers[q.id])
                            ? (answers[q.id] as string[])
                            : [];
                          const next = prev.includes(opt.id)
                            ? prev.filter((x) => x !== opt.id)
                            : [...prev, opt.id];
                          setAnswers({ ...answers, [q.id]: next });
                        } else {
                          setAnswers({ ...answers, [q.id]: opt.id });
                        }
                      }}
                      className="flex items-center justify-between rounded-xl px-3 py-2 text-left text-xs transition"
                      style={{
                        backgroundColor: selected ? "var(--accent-soft)" : "var(--bg-sidebar)",
                        border: selected
                          ? "1px solid var(--accent)"
                          : "1px solid var(--border-subtle)"
                      }}
                    >
                      <span>{opt.label}</span>
                      {opt.recommended && (
                        <span className="text-[10px] font-medium" style={{ color: "var(--accent)" }}>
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
                  placeholder="Or specify custom preference..."
                  value={freeText[q.id] ?? ""}
                  onChange={(e) => setFreeText({ ...freeText, [q.id]: e.target.value })}
                  className="w-full rounded-lg px-2.5 py-1.5 text-xs outline-none"
                  style={{
                    backgroundColor: "var(--bg-sidebar)",
                    border: "1px solid var(--border-subtle)"
                  }}
                />
              )}
            </div>
          ))}
        </div>
        <div className="mt-3 flex justify-end">
          <button
            type="button"
            onClick={() => {
              const merged: Record<string, string | string[]> = { ...answers };
              for (const [qid, text] of Object.entries(freeText)) {
                if (text.trim()) merged[qid] = text.trim();
              }
              void submitClarification(merged);
            }}
            className="rounded-xl px-3.5 py-1.5 text-xs font-medium text-white"
            style={{ backgroundColor: "var(--accent)" }}
          >
            Continue
          </button>
        </div>
      </div>
    );
  }

  if (pendingInterrupt.kind === "approval") {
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
          <span>Approval Required: {pendingInterrupt.toolName}</span>
        </div>
        <p className="mt-1 text-xs" style={{ color: "var(--text-secondary)" }}>
          {pendingInterrupt.description}
        </p>
        <pre
          className="font-code mt-2 max-h-36 overflow-auto rounded-lg p-2 text-[11px]"
          style={{ backgroundColor: "var(--bg-sidebar)" }}
        >
          {JSON.stringify(pendingInterrupt.args, null, 2)}
        </pre>
        <div className="mt-3 flex justify-end gap-2">
          <button
            type="button"
            onClick={() => void submitApproval("reject")}
            className="rounded-xl px-3 py-1.5 text-xs"
            style={{ backgroundColor: "var(--bg-hover)" }}
          >
            Reject
          </button>
          <button
            type="button"
            onClick={() => void submitApproval("approve")}
            className="rounded-xl px-3.5 py-1.5 text-xs font-medium text-white"
            style={{ backgroundColor: "var(--accent)" }}
          >
            Approve Execution
          </button>
        </div>
      </div>
    );
  }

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
          <span>Human Takeover Required ({pendingInterrupt.reason})</span>
        </div>
        <span className="font-code text-xs" style={{ color: "var(--text-muted)" }}>
          {pendingInterrupt.url}
        </span>
      </div>
      <p className="mt-1 text-xs" style={{ color: "var(--text-secondary)" }}>
        {pendingInterrupt.message}
      </p>

      {pendingInterrupt.vncUrl && platformBridge.renderTakeoverViewport ? (
        <div className="mt-3 h-72 w-full overflow-hidden rounded-xl border border-[var(--border-subtle)]">
          {platformBridge.renderTakeoverViewport({ vncUrl: pendingInterrupt.vncUrl })}
        </div>
      ) : pendingInterrupt.screenshotBase64 ? (
        <img
          alt="Takeover Screenshot"
          src={`data:image/png;base64,${pendingInterrupt.screenshotBase64}`}
          className="mt-3 max-h-60 rounded-xl border border-[var(--border-subtle)]"
        />
      ) : null}

      <div className="mt-3 flex justify-end gap-2">
        <button
          type="button"
          onClick={() => void submitTakeover("aborted")}
          className="rounded-xl px-3 py-1.5 text-xs"
          style={{ backgroundColor: "var(--bg-hover)" }}
        >
          Abort Task
        </button>
        <button
          type="button"
          onClick={() => void submitTakeover("resumed")}
          className="rounded-xl px-3.5 py-1.5 text-xs font-medium text-white"
          style={{ backgroundColor: "var(--accent)" }}
        >
          I Solved It — Resume Agent
        </button>
      </div>
    </div>
  );
};

export const ChatThread: React.FC<{ platformBridge: IPlatformBridge }> = ({
  platformBridge
}) => {
  const messages = useHarnessStore((s) => s.messages);
  const createNewSession = useHarnessStore((s) => s.createNewSession);
  const setModalOpen = useHarnessStore((s) => s.setModalOpen);
  const sideChatOpen = useHarnessStore((s) => s.sideChatOpen);
  const cycleViewDensity = useHarnessStore((s) => s.cycleViewDensity);
  const togglePanel = useHarnessStore((s) => s.togglePanel);
  const ctxMenu = useOptionalContextMenu();

  return (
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
          <div className="mx-auto flex h-full max-w-[680px] flex-col items-center justify-center text-center">
            <Sparkles className="mb-3 h-7 w-7" style={{ color: "var(--accent)" }} />
            <h1 className="font-editorial text-2xl font-normal" style={{ color: "var(--text-primary)" }}>
              What shall we work on today?
            </h1>
            <p className="mt-2 max-w-md text-xs leading-relaxed" style={{ color: "var(--text-secondary)" }}>
              Start with a quick question, type <code className="font-code">@</code> to reference workspace files, or press <code className="font-code">+</code> to mount a local repository, connectors, or plugins.
            </p>
          </div>
        ) : (
          <div className="mx-auto max-w-[740px]">
            <LiveTodoStrip />
            <ThreadPrimitive.Messages
              components={{
                UserMessage: UserMessageRow,
                AssistantMessage: AssistantMessageRow
              }}
            />
            <PendingInterruptCard platformBridge={platformBridge} />
          </div>
        )}
      </ThreadPrimitive.Viewport>
    </ThreadPrimitive.Root>
  );
};
