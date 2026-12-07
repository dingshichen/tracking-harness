import React, { useEffect, useMemo, useState } from "react";
import { MessageSquare, MessageSquarePlus, Send, Trash2, X } from "lucide-react";
import type { InlineDiffComment } from "@tracking-harness/protocol";
import { Button, Select } from "../primitives/index.js";
import { useHarnessStore } from "../store/useHarnessStore.js";
import { formatDiffSideLabel } from "../utils/labels.js";
import {
  buildSplitRows,
  parseUnifiedDiff,
  type ParsedDiffLine
} from "../utils/unified-diff.js";
import { copyTextToClipboard, useOptionalContextMenu } from "./ContextMenu.js";
import {
  ExpandedPaneLeftSidebarButton,
  ExpandedPaneWindowControls,
  PaneExpandToggleButton,
  useExpandedPane
} from "./PaneExpandControls.js";

type DiffViewMode = "inline" | "split";

interface CommentTarget {
  line: number;
  side: "before" | "after";
}

function getLineCommentTarget(line: ParsedDiffLine): CommentTarget | null {
  if (line.kind === "del") {
    return line.oldLine !== null ? { line: line.oldLine, side: "before" } : null;
  }
  return line.newLine !== null ? { line: line.newLine, side: "after" } : null;
}

function getLineColors(kind: ParsedDiffLine["kind"]): {
  rowClass: string;
  gutterClass: string;
  sigil: string;
} {
  if (kind === "add") {
    return {
      rowClass: "bg-diff-add-bg text-diff-add-fg",
      gutterClass: "bg-diff-add-bg",
      sigil: "+"
    };
  }
  if (kind === "del") {
    return {
      rowClass: "bg-diff-del-bg text-diff-del-fg",
      gutterClass: "bg-diff-del-bg",
      sigil: "-"
    };
  }
  return {
    rowClass: "bg-transparent text-fg",
    gutterClass: "bg-transparent",
    sigil: " "
  };
}

function isSameTarget(a: CommentTarget | null, b: CommentTarget | null): boolean {
  return Boolean(a && b && a.line === b.line && a.side === b.side);
}

const InlineCommentEditor: React.FC<{
  target: CommentTarget;
  commentText: string;
  onChange: (value: string) => void;
  onSubmit: () => void;
  onCancel: () => void;
  sticky?: boolean;
}> = ({ target, commentText, onChange, onSubmit, onCancel, sticky = false }) => (
  <div
    className={`${
      sticky ? "sticky left-2 my-1 w-[min(360px,calc(100%-16px))]" : "mx-2 my-1.5"
    } flex items-center gap-2 rounded-lg p-2 bg-sidebar border border-strong`}
  >
    <span
      className="font-code shrink-0 rounded px-1.5 py-0.5 text-[10px] bg-hover text-fg-secondary"
    >
      L{target.line} · {formatDiffSideLabel(target.side)}
    </span>
    <input
      type="text"
      autoFocus
      value={commentText}
      onChange={(e) => onChange(e.target.value)}
      onKeyDown={(e) => {
        if (e.key === "Enter" && !e.nativeEvent.isComposing) {
          e.preventDefault();
          onSubmit();
        } else if (e.key === "Escape") {
          e.preventDefault();
          e.stopPropagation();
          onCancel();
        }
      }}
      aria-label={`第 ${target.line} 行批注`}
      placeholder={`添加第 ${target.line} 行的批注...`}
      className="font-ui min-w-0 flex-1 bg-transparent text-xs outline-none text-fg"
    />
    <button
      type="button"
      disabled={!commentText.trim()}
      onClick={onSubmit}
      className="font-ui shrink-0 rounded px-2 py-1 text-[11px] font-medium text-on-solid disabled:opacity-40 bg-accent"
    >
      添加
    </button>
    <button
      type="button"
      title="取消行内批注"
      aria-label="取消行内批注"
      onClick={onCancel}
      className="shrink-0 rounded p-1 hover:bg-hover text-fg-muted"
    >
      <X className="h-3 w-3" />
    </button>
  </div>
);

/**
 * 代码变更审查面板：支持标准 Unified Diff hunk 解析、双栏真实行号、Inline / Split 并排视图切换与行内批注。
 *
 * @author ding.shichen
 */
export const DiffReviewerPane: React.FC = () => {
  const {
    diffs,
    activeDiffId,
    activeSessionId,
    openDiff,
    togglePanel,
    inlineComments,
    activeSessionStatus,
    addInlineComment,
    removeInlineComment,
    submitInlineComments,
    showToast
  } = useHarnessStore();

  const ctxMenu = useOptionalContextMenu();
  const [viewMode, setViewMode] = useState<DiffViewMode>("inline");
  const [commentTarget, setCommentTarget] = useState<CommentTarget | null>(null);
  const [commentText, setCommentText] = useState("");
  const { isExpanded } = useExpandedPane("diff");

  const active =
    diffs.find((d) => d.diffId === activeDiffId) ?? diffs[diffs.length - 1];

  useEffect(() => {
    setCommentTarget(null);
    setCommentText("");
  }, [active?.diffId, activeSessionId]);

  const parsed = useMemo(
    () => parseUnifiedDiff(active?.patch ?? ""),
    [active?.patch]
  );

  const fileComments: InlineDiffComment[] = useMemo(
    () => (active ? inlineComments.filter((c) => c.filePath === active.filePath) : []),
    [active, inlineComments]
  );

  const countCommentsAt = (target: CommentTarget | null): number => {
    if (!target) return 0;
    return fileComments.filter(
      (c) => c.line === target.line && c.side === target.side
    ).length;
  };

  const toggleCommentForLine = (target: CommentTarget | null) => {
    if (!target) return;
    setCommentTarget((prev) => (isSameTarget(prev, target) ? null : target));
    setCommentText("");
  };

  const handleSubmitLineComment = () => {
    if (!active || !commentTarget) return;
    const trimmed = commentText.trim();
    if (!trimmed) return;
    addInlineComment({
      filePath: active.filePath,
      line: commentTarget.line,
      side: commentTarget.side,
      comment: trimmed
    });
    setCommentText("");
    setCommentTarget(null);
  };

  const handleCancelLineComment = () => {
    setCommentText("");
    setCommentTarget(null);
  };

  const commentsByFile = useMemo(() => {
    const groups = new Map<string, typeof inlineComments>();
    for (const comment of inlineComments) {
      const group = groups.get(comment.filePath);
      if (group) {
        group.push(comment);
      } else {
        groups.set(comment.filePath, [comment]);
      }
    }
    // 当前查看的文件置顶，其余文件按首次批注顺序排列，归属一目了然
    if (active && groups.has(active.filePath)) {
      const activeGroup = groups.get(active.filePath)!;
      groups.delete(active.filePath);
      return [[active.filePath, activeGroup] as const, ...groups];
    }
    return [...groups];
  }, [inlineComments, active]);

  const openLineContextMenu = (
    e: React.MouseEvent,
    line: ParsedDiffLine,
    target: CommentTarget | null
  ) => {
    if (!ctxMenu || !active) return;
    ctxMenu.openContextMenu(e, [
      ...(target
        ? [
            {
              id: "diff-line-comment",
              label: `在第 ${target.line} 行添加批注`,
              onSelect: () => {
                setCommentTarget(target);
                setCommentText("");
              }
            }
          ]
        : []),
      {
        id: "diff-line-copy",
        label: "复制当前行",
        onSelect: () => {
          void copyTextToClipboard(line.content, showToast, "已复制该行内容");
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
  };

  return (
    <section
      aria-label="Diff 审查"
      data-pane-expanded={isExpanded ? "true" : "false"}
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
            id: "diff-toggle-mode",
            label: viewMode === "inline" ? "切换到并排视图" : "切换到内联视图",
            onSelect: () => setViewMode((m) => (m === "inline" ? "split" : "inline"))
          },
          {
            id: "diff-close",
            label: "关闭变更审查面板",
            onSelect: () => togglePanel("diff")
          }
        ]);
      }}
      className={`flex h-full max-w-full flex-col ${
        isExpanded
          ? "w-full min-w-0 flex-1 bg-elevated"
          : `${
              viewMode === "split"
                ? "w-[56%] min-w-0 max-w-[820px]"
                : "w-[46%] min-w-0 max-w-[660px]"
            } bg-elevated border-l border-subtle`
      }`}
    >
      <header
        data-tauri-drag-region={isExpanded ? true : undefined}
        className="flex shrink-0 flex-col gap-1.5 px-3 py-2 text-xs border-b border-subtle"
      >
        <div className="flex items-start justify-between gap-2">
          <div className="flex shrink-0 items-center gap-1.5">
            <ExpandedPaneLeftSidebarButton pane="diff" />
            <span
              data-testid="diff-pane-title"
              className="shrink-0 whitespace-nowrap font-semibold leading-6"
            >
              Diff 审查
            </span>
          </div>

          <div className="flex min-w-0 flex-1 flex-wrap items-center justify-end gap-1.5">
            <div
              role="group"
              aria-label="Diff 视图模式"
              className="flex shrink-0 items-center whitespace-nowrap rounded-lg p-0.5 text-[11px] bg-hover"
            >
              <Button
                variant="ghost"
                size="xs"
                aria-pressed={viewMode === "inline"}
                onClick={() => setViewMode("inline")}
                className={`shrink-0 whitespace-nowrap rounded-md px-2 py-0.5 font-normal ${viewMode === "inline" ? "bg-elevated text-fg hover:bg-elevated" : "bg-transparent"}`}
              >
                内联
              </Button>
              <Button
                variant="ghost"
                size="xs"
                aria-pressed={viewMode === "split"}
                onClick={() => setViewMode("split")}
                className={`shrink-0 whitespace-nowrap rounded-md px-2 py-0.5 font-normal ${viewMode === "split" ? "bg-elevated text-fg hover:bg-elevated" : "bg-transparent"}`}
              >
                并排
              </Button>
            </div>

            {inlineComments.length > 0 && (
              <Button
                variant="primary"
                size="xs"
                disabled={activeSessionStatus !== "idle"}
                data-testid="submit-inline-comments"
                title={
                  activeSessionStatus !== "idle"
                    ? "请等待当前回合结束后再提交批注"
                    : `提交 ${inlineComments.length} 条批注`
                }
                onClick={() => void submitInlineComments()}
                className="shrink-0 gap-1 whitespace-nowrap px-2.5"
              >
                <Send className="h-3 w-3 shrink-0" />
                <span>
                  {activeSessionStatus !== "idle"
                    ? "回合结束后可提交"
                    : `提交 ${inlineComments.length} 条批注`}
                </span>
              </Button>
            )}
          </div>

          <div className="flex shrink-0 items-center gap-0.5">
            <PaneExpandToggleButton pane="diff" />
            <Button
              variant="ghost"
              size="iconXs"
              title="关闭 Diff 审查"
              aria-label="关闭 Diff 审查"
              onClick={() => togglePanel("diff")}
              className="h-6 w-6 shrink-0 rounded text-fg"
            >
              <X className="h-3.5 w-3.5" />
            </Button>
            <ExpandedPaneWindowControls pane="diff" />
          </div>
        </div>

        {diffs.length > 0 && (
          <div className="flex min-w-0 items-center">
            <Select
              aria-label="选择变更文件"
              title={active?.filePath}
              surface="sidebar"
              controlSize="xs"
              fullWidth
              value={active?.diffId ?? ""}
              onValueChange={(val) => openDiff(val)}
              className="font-code min-w-[140px] rounded-md"
              options={diffs.map((d) => ({
                value: d.diffId,
                label: `${d.filePath} (+${d.additions} -${d.deletions})`
              }))}
            />
          </div>
        )}
      </header>

      <div className="slim-scroll min-h-0 flex-1 overflow-y-auto p-3">
        {!active ? (
          <div className="py-12 text-center text-xs text-fg-muted">
            当前会话暂未记录任何文件修改。
          </div>
        ) : parsed.hunks.length === 0 ? (
          <div className="py-10 text-center text-xs text-fg-muted">
            {parsed.notice ?? "当前补丁暂未包含具体行变更。"}
          </div>
        ) : viewMode === "inline" ? (
          <div
            data-diff-view="inline"
            className="slim-scroll overflow-x-auto rounded-lg border border-subtle"
          >
            <div className="font-code min-w-full w-max text-[12px] leading-5">
              {parsed.hunks.map((hunk, hunkIdx) => (
                <div key={`hunk-${hunkIdx}`}>
                  <div
                    data-diff-hunk-header=""
                    className={`flex select-none items-center py-1 text-[11px] bg-sidebar text-fg-muted border-b border-subtle ${
                      hunkIdx > 0 ? "border-t" : ""
                    }`}
                  >
                    <span
                      data-diff-hunk-text=""
                      className="font-code sticky left-0 inline-block whitespace-pre px-3 bg-sidebar"
                    >
                      {hunk.header}
                    </span>
                  </div>

                  {hunk.lines.map((line, lineIdx) => {
                    const target = getLineCommentTarget(line);
                    const colors = getLineColors(line.kind);
                    const commenting = isSameTarget(commentTarget, target);
                    const savedCount = countCommentsAt(target);

                    return (
                      <React.Fragment key={`in-${hunkIdx}-${lineIdx}`}>
                        <div
                          role="button"
                          tabIndex={0}
                          aria-label={
                            target
                              ? `在第 ${target.line} 行添加批注（${formatDiffSideLabel(target.side)}）`
                              : "Diff 代码行"
                          }
                          data-diff-line-kind={line.kind}
                          data-old-line={line.oldLine ?? ""}
                          data-new-line={line.newLine ?? ""}
                          data-comment-line={target?.line ?? ""}
                          data-comment-side={target?.side ?? ""}
                          onClick={() => toggleCommentForLine(target)}
                          onKeyDown={(e) => {
                            if (e.key === "Enter" || e.key === " ") {
                              e.preventDefault();
                              toggleCommentForLine(target);
                            }
                          }}
                          onContextMenu={(e) => openLineContextMenu(e, line, target)}
                          className={`group flex min-h-[20px] cursor-pointer items-stretch hover:brightness-95 ${colors.rowClass} ${
                            savedCount > 0 ? "shadow-[inset_2px_0_0_var(--accent)]" : ""
                          }`}
                        >
                          <span
                            data-diff-gutter=""
                            className="sticky left-0 z-10 flex shrink-0 items-stretch bg-elevated"
                          >
                            <span
                              className={`flex shrink-0 items-stretch ${colors.gutterClass} ${
                                savedCount > 0 ? "shadow-[inset_2px_0_0_var(--accent)]" : ""
                              }`}
                            >
                              <span
                                data-col="old-line"
                                className="w-9 shrink-0 select-none pr-1.5 text-right text-[11px] tabular-nums text-fg-muted"
                              >
                                {line.oldLine ?? ""}
                              </span>
                              <span
                                data-col="new-line"
                                className="w-9 shrink-0 select-none pr-2 text-right text-[11px] tabular-nums text-fg-muted border-r border-subtle"
                              >
                                {line.newLine ?? ""}
                              </span>
                              <span className="w-5 shrink-0 select-none text-center font-semibold">
                                {colors.sigil}
                              </span>
                            </span>
                          </span>
                          <span
                            data-diff-code=""
                            className="min-w-max flex-1 whitespace-pre pr-3"
                          >
                            {line.content}
                          </span>
                          <span className="flex w-7 shrink-0 items-center justify-end pr-2">
                            {savedCount > 0 ? (
                              <span
                                className="inline-flex items-center gap-0.5 rounded px-1 text-[10px] bg-accent-soft text-accent"
                              >
                                <MessageSquare className="h-2.5 w-2.5" />
                                {savedCount}
                              </span>
                            ) : (
                              <MessageSquarePlus className="h-3 w-3 opacity-0 transition-opacity group-hover:opacity-75" />
                            )}
                          </span>
                        </div>

                        {line.noNewlineAtEof && (
                          <div
                            className="select-none py-0.5 text-[11px] italic bg-sidebar text-fg-muted"
                          >
                            <span className="sticky left-0 inline-block px-3">
                              \ No newline at end of file
                            </span>
                          </div>
                        )}

                        {commenting && target && (
                          <InlineCommentEditor
                            sticky
                            target={target}
                            commentText={commentText}
                            onChange={setCommentText}
                            onSubmit={handleSubmitLineComment}
                            onCancel={handleCancelLineComment}
                          />
                        )}
                      </React.Fragment>
                    );
                  })}
                </div>
              ))}
            </div>
          </div>
        ) : (
          <div
            data-diff-view="split"
            className="overflow-hidden rounded-lg border border-subtle"
          >
            <div className="font-code text-[12px] leading-5">
              {parsed.hunks.map((hunk, hunkIdx) => {
                const splitRows = buildSplitRows(hunk.lines);
                return (
                  <div key={`split-hunk-${hunkIdx}`}>
                    <div
                      data-diff-hunk-header=""
                      className={`slim-scroll select-none overflow-x-auto px-3 py-1 text-[11px] bg-sidebar text-fg-muted border-b border-subtle ${
                        hunkIdx > 0 ? "border-t" : ""
                      }`}
                    >
                      <span className="font-code whitespace-pre">{hunk.header}</span>
                    </div>

                    {splitRows.map((row, rowIdx) => {
                      const leftTarget = row.left ? getLineCommentTarget(row.left) : null;
                      const rightTarget = row.right ? getLineCommentTarget(row.right) : null;
                      const showEditor =
                        isSameTarget(commentTarget, leftTarget) ||
                        isSameTarget(commentTarget, rightTarget);

                      return (
                        <React.Fragment key={`split-row-${hunkIdx}-${rowIdx}`}>
                          <div className="grid grid-cols-2">
                            {row.left ? (
                              <SplitSideCell
                                side="left"
                                line={row.left}
                                target={leftTarget}
                                lineNum={row.left.oldLine}
                                savedCount={countCommentsAt(leftTarget)}
                                onClick={() => toggleCommentForLine(leftTarget)}
                                onContextMenu={(e) =>
                                  openLineContextMenu(e, row.left!, leftTarget)
                                }
                              />
                            ) : (
                              <div
                                aria-hidden="true"
                                className="min-h-[20px] bg-sidebar border-r border-subtle"
                                style={{ opacity: 0.45 }}
                              />
                            )}

                            {row.right ? (
                              <SplitSideCell
                                side="right"
                                line={row.right}
                                target={rightTarget}
                                lineNum={row.right.newLine}
                                savedCount={countCommentsAt(rightTarget)}
                                onClick={() => toggleCommentForLine(rightTarget)}
                                onContextMenu={(e) =>
                                  openLineContextMenu(e, row.right!, rightTarget)
                                }
                              />
                            ) : (
                              <div
                                aria-hidden="true"
                                className="min-h-[20px] bg-sidebar"
                                style={{ opacity: 0.45 }}
                              />
                            )}
                          </div>

                          {showEditor && commentTarget && (
                            <InlineCommentEditor
                              target={commentTarget}
                              commentText={commentText}
                              onChange={setCommentText}
                              onSubmit={handleSubmitLineComment}
                              onCancel={handleCancelLineComment}
                            />
                          )}
                        </React.Fragment>
                      );
                    })}
                  </div>
                );
              })}
            </div>
          </div>
        )}
      </div>

      {inlineComments.length > 0 && (
        <div
          data-inline-comment-list=""
          className="slim-scroll max-h-[min(15rem,45%)] shrink-0 space-y-2 overflow-y-auto px-3 py-2 text-xs border-t border-subtle"
        >
          {commentsByFile.map(([filePath, comments]) => {
            const isActiveFile = active?.filePath === filePath;
            return (
              <div
                key={filePath}
                data-comment-group=""
                data-comment-file={filePath}
                data-comment-group-active={isActiveFile ? "true" : "false"}
                className="space-y-1"
              >
                <div
                  className={`flex items-center gap-1.5 text-[10px] font-semibold ${isActiveFile ? "text-accent" : "text-fg-muted"}`}
                >
                  <span className="font-code truncate" title={filePath}>
                    {filePath}
                  </span>
                  <span
                    className={`shrink-0 rounded px-1 tabular-nums bg-hover ${isActiveFile ? "text-accent" : "text-fg-muted"}`}
                  >
                    {comments.length}
                  </span>
                  {isActiveFile && <span className="shrink-0 font-normal">当前文件</span>}
                </div>
                {comments.map((c) => (
                  <div
                    key={c.id}
                    data-comment-file={filePath}
                    data-inline-comment-item=""
                    className={`rounded px-2 py-1.5 border-l-2 ${
                      isActiveFile ? "bg-hover border-l-accent" : "border-l-transparent"
                    }`}
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div className="flex min-w-0 flex-wrap items-baseline gap-x-1.5 gap-y-0.5 text-[11px] leading-4">
                        <code
                          className="font-code min-w-0 max-w-full break-words font-medium text-fg-secondary"
                          style={{ overflowWrap: "anywhere" }}
                          title={`${c.filePath}:${c.line}`}
                        >
                          {c.filePath}:{c.line}
                        </code>
                        <span className="shrink-0 text-[10px] text-fg-muted">
                          （{formatDiffSideLabel(c.side)}）
                        </span>
                      </div>
                      <button
                        type="button"
                        title="删除行内批注"
                        aria-label={`删除 ${c.filePath}:${c.line}（${formatDiffSideLabel(c.side)}）的行内批注`}
                        onClick={() => removeInlineComment(c.id)}
                        className="shrink-0 rounded p-0.5 transition hover:bg-active"
                      >
                        <Trash2 className="h-3 w-3 text-fg-muted" />
                      </button>
                    </div>
                    <span
                      data-inline-comment-text=""
                      title={c.comment}
                      className="mt-0.5 block whitespace-pre-wrap break-words text-xs leading-relaxed text-fg"
                      style={{ overflowWrap: "anywhere" }}
                    >
                      {c.comment}
                    </span>
                  </div>
                ))}
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
};

const SplitSideCell: React.FC<{
  side: "left" | "right";
  line: ParsedDiffLine;
  target: CommentTarget | null;
  lineNum: number | null;
  savedCount: number;
  onClick: () => void;
  onContextMenu: (e: React.MouseEvent) => void;
}> = ({ side, line, target, lineNum, savedCount, onClick, onContextMenu }) => {
  // 在 Split 右侧展示上下文行时使用中性背景；在左侧删除行或右侧新增行保留对应语义色
  const effectiveKind =
    side === "left" && line.kind === "context"
      ? "context"
      : side === "right" && line.kind === "context"
        ? "context"
        : line.kind;
  const colors = getLineColors(effectiveKind);

  return (
    <div
      role="button"
      tabIndex={0}
      aria-label={
        target
          ? `在${side === "left" ? "左侧" : "右侧"}第 ${target.line} 行添加批注（${formatDiffSideLabel(target.side)}）`
          : `Diff ${side === "left" ? "左侧" : "右侧"}代码行`
      }
      data-split-side={side}
      data-diff-line-kind={line.kind}
      data-old-line={line.oldLine ?? ""}
      data-new-line={line.newLine ?? ""}
      data-comment-line={target?.line ?? ""}
      data-comment-side={target?.side ?? ""}
      onClick={onClick}
      onKeyDown={(e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          onClick();
        }
      }}
      onContextMenu={onContextMenu}
      className={`group flex min-h-[20px] min-w-0 cursor-pointer items-stretch hover:brightness-95 ${
        colors.rowClass
      } ${savedCount > 0 ? "shadow-[inset_2px_0_0_var(--accent)]" : ""} ${
        side === "left" ? "border-r border-subtle" : ""
      }`}
    >
      <span
        className="w-9 shrink-0 select-none pr-1.5 text-right text-[11px] tabular-nums text-fg-muted border-r border-subtle"
      >
        {lineNum ?? ""}
      </span>
      <span className="w-4 shrink-0 select-none text-center font-semibold">
        {colors.sigil}
      </span>
      <span
        data-diff-code=""
        className="slim-scroll min-w-0 flex-1 overflow-x-auto whitespace-pre pr-2"
      >
        {line.content}
      </span>
    </div>
  );
};
