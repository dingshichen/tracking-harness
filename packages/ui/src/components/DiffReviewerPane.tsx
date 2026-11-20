import React, { useState } from "react";
import { MessageSquarePlus, Send, Trash2, X } from "lucide-react";
import { useHarnessStore } from "../store/useHarnessStore.js";
import { copyTextToClipboard, useOptionalContextMenu } from "./ContextMenu.js";

export const DiffReviewerPane: React.FC = () => {
  const {
    diffs,
    activeDiffId,
    openDiff,
    togglePanel,
    inlineComments,
    addInlineComment,
    removeInlineComment,
    submitInlineComments,
    showToast
  } = useHarnessStore();

  const ctxMenu = useOptionalContextMenu();
  const [commentLine, setCommentLine] = useState<number | null>(null);
  const [commentText, setCommentText] = useState("");

  const active =
    diffs.find((d) => d.diffId === activeDiffId) ?? diffs[diffs.length - 1];

  return (
    <section
      aria-label="Diff Reviewer"
      onContextMenu={(e) => {
        if (!ctxMenu) return;
        ctxMenu.openContextMenu(e, [
          ...(active
            ? [
                {
                  id: "diff-copy-path",
                  label: "复制文件路径",
                  onSelect: () => {
                    void copyTextToClipboard(active.filePath, showToast, "已复制文件路径");
                  }
                },
                {
                  id: "diff-copy-patch",
                  label: "复制完整 Diff",
                  onSelect: () => {
                    void copyTextToClipboard(active.patch, showToast, "已复制 Diff 内容");
                  }
                },
                { id: "diff-div-1", type: "divider" as const }
              ]
            : []),
          {
            id: "diff-close",
            label: "关闭变更审查面板",
            onSelect: () => togglePanel("diff")
          }
        ]);
      }}
      className="flex h-full flex-col"
      style={{
        backgroundColor: "var(--bg-elevated)",
        borderLeft: "1px solid var(--border-subtle)"
      }}
    >
      <header
        className="flex h-10 items-center justify-between px-3 text-xs"
        style={{ borderBottom: "1px solid var(--border-subtle)" }}
      >
        <div className="flex items-center gap-2">
          <span className="font-semibold">Diff Review</span>
          {diffs.length > 0 && (
            <select
              value={active?.diffId ?? ""}
              onChange={(e) => openDiff(e.target.value)}
              className="font-code rounded px-1.5 py-0.5 text-[11px]"
              style={{ backgroundColor: "var(--bg-sidebar)" }}
            >
              {diffs.map((d) => (
                <option key={d.diffId} value={d.diffId}>
                  {d.filePath} (+{d.additions} -{d.deletions})
                </option>
              ))}
            </select>
          )}
        </div>
        <div className="flex items-center gap-2">
          {inlineComments.length > 0 && (
            <button
              type="button"
              onClick={() => void submitInlineComments()}
              className="flex items-center gap-1 rounded-lg px-2.5 py-1 text-[11px] font-medium text-white"
              style={{ backgroundColor: "var(--accent)" }}
            >
              <Send className="h-3 w-3" />
              <span>Submit {inlineComments.length} Comment(s)</span>
            </button>
          )}
          <button
            type="button"
            title="Close diff reviewer"
            aria-label="Close diff reviewer"
            onClick={() => togglePanel("diff")}
            className="rounded p-1 hover:bg-[var(--bg-hover)]"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      </header>

      <div className="slim-scroll flex-1 overflow-auto p-3">
        {!active ? (
          <div className="py-12 text-center text-xs" style={{ color: "var(--text-muted)" }}>
            No file edits recorded in this session yet.
          </div>
        ) : (
          <div className="font-code text-[12px] leading-5">
            {active.patch.split("\n").map((line, idx) => {
              const lineNum = idx + 1;
              const isAdd = line.startsWith("+") && !line.startsWith("+++");
              const isDel = line.startsWith("-") && !line.startsWith("---");
              return (
                <div key={idx}>
                  <div
                    onClick={() => setCommentLine(commentLine === lineNum ? null : lineNum)}
                    onContextMenu={(e) => {
                      if (!ctxMenu) return;
                      ctxMenu.openContextMenu(e, [
                        {
                          id: "diff-line-comment",
                          label: `在第 ${lineNum} 行添加批注`,
                          onSelect: () => setCommentLine(lineNum)
                        },
                        {
                          id: "diff-line-copy",
                          label: "复制当前行",
                          onSelect: () => {
                            void copyTextToClipboard(line, showToast, "已复制该行内容");
                          }
                        },
                        {
                          id: "diff-line-path",
                          label: "复制文件路径",
                          onSelect: () => {
                            void copyTextToClipboard(active.filePath, showToast, "已复制文件路径");
                          }
                        }
                      ]);
                    }}
                    className="group flex cursor-pointer items-center gap-2 px-2 hover:bg-[var(--bg-hover)]"
                    style={{
                      backgroundColor: isAdd
                        ? "var(--diff-add-bg)"
                        : isDel
                          ? "var(--diff-del-bg)"
                          : "transparent",
                      color: isAdd
                        ? "var(--diff-add-fg)"
                        : isDel
                          ? "var(--diff-del-fg)"
                          : "var(--text-primary)"
                    }}
                  >
                    <span className="w-8 select-none text-right text-[10px]" style={{ color: "var(--text-muted)" }}>
                      {lineNum}
                    </span>
                    <span className="flex-1 whitespace-pre-wrap break-all">{line}</span>
                    <MessageSquarePlus className="h-3 w-3 opacity-0 group-hover:opacity-70" />
                  </div>

                  {commentLine === lineNum && (
                    <div
                      className="my-1 ml-10 flex items-center gap-2 rounded-lg p-2"
                      style={{
                        backgroundColor: "var(--bg-sidebar)",
                        border: "1px solid var(--border-strong)"
                      }}
                    >
                      <input
                        type="text"
                        autoFocus
                        value={commentText}
                        onChange={(e) => setCommentText(e.target.value)}
                        placeholder={`Inline comment on line ${lineNum}...`}
                        className="font-ui flex-1 bg-transparent text-xs outline-none"
                      />
                      <button
                        type="button"
                        onClick={() => {
                          if (commentText.trim()) {
                            addInlineComment({
                              filePath: active.filePath,
                              line: lineNum,
                              side: isDel ? "before" : "after",
                              comment: commentText.trim()
                            });
                            setCommentText("");
                            setCommentLine(null);
                          }
                        }}
                        className="font-ui rounded px-2 py-1 text-[11px] text-white"
                        style={{ backgroundColor: "var(--accent)" }}
                      >
                        Add
                      </button>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>

      {inlineComments.length > 0 && (
        <div
          className="max-h-32 space-y-1 overflow-y-auto px-3 py-2 text-xs"
          style={{ borderTop: "1px solid var(--border-subtle)" }}
        >
          {inlineComments.map((c, idx) => (
            <div key={idx} className="flex items-center justify-between gap-2">
              <span className="truncate">
                <code className="font-code">
                  {c.filePath}:{c.line}
                </code>{" "}
                — {c.comment}
              </span>
              <button
                type="button"
                title="Delete inline comment"
                aria-label="Delete inline comment"
                onClick={() => removeInlineComment(idx)}
              >
                <Trash2 className="h-3 w-3" style={{ color: "var(--text-muted)" }} />
              </button>
            </div>
          ))}
        </div>
      )}
    </section>
  );
};
