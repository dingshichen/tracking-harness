import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowUpRight,
  FileDiff,
  Loader2,
  MessageSquare,
  MessageSquarePlus,
  Send,
  Trash2,
  X
} from "lucide-react";
import type { InlineDiffComment } from "@tracking-harness/protocol";
import { Button, Select } from "../primitives/index.js";
import { useHarnessStore } from "../store/useHarnessStore.js";
import { formatDiffSideLabel } from "../utils/labels.js";
import {
  buildSplitRows,
  parseUnifiedDiff,
  resolveDiffCommentTarget,
  type DiffCommentTarget,
  type ParsedDiffLine,
  type SplitDiffRow
} from "../utils/unified-diff.js";
import { copyTextToClipboard, useOptionalContextMenu } from "./ContextMenu.js";
import {
  ExpandedPaneLeftSidebarButton,
  ExpandedPaneWindowControls,
  PaneExpandToggleButton,
  useExpandedPane
} from "./PaneExpandControls.js";

type DiffViewMode = "inline" | "split";

const EOF_NO_NEWLINE_LABEL = "文件末尾无换行符";

function formatDiffNotice(notice: string): string {
  if (/^Binary files .* differ$/i.test(notice) || /^GIT binary patch$/i.test(notice)) {
    return "二进制文件变更，暂不支持逐行预览";
  }
  return notice;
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

function isSameTarget(a: DiffCommentTarget | null, b: DiffCommentTarget | null): boolean {
  return Boolean(a && b && a.line === b.line && a.side === b.side);
}

interface SplitRowSegmentItem {
  row: SplitDiffRow;
  rowIdx: number;
  leftTarget: DiffCommentTarget | null;
  rightTarget: DiffCommentTarget | null;
}

interface SplitRowSegment {
  rows: SplitRowSegmentItem[];
  editorTarget: DiffCommentTarget | null;
}

/**
 * 按当前展开的行内批注编辑器位置拆分并排行段，
 * 使同一段内的左右两栏各自以整栏横向滚动并保持逐行高度严格对齐，同时编辑器横跨双栏全宽展示。
 *
 * @author ding.shichen
 */
function partitionSplitRowsIntoSegments(
  splitRows: SplitDiffRow[],
  commentTarget: DiffCommentTarget | null
): SplitRowSegment[] {
  const segments: SplitRowSegment[] = [];
  let currentRows: SplitRowSegmentItem[] = [];

  for (let rowIdx = 0; rowIdx < splitRows.length; rowIdx += 1) {
    const row = splitRows[rowIdx]!;
    const leftTarget = row.left ? resolveDiffCommentTarget(row.left, "left") : null;
    const rightTarget = row.right ? resolveDiffCommentTarget(row.right, "right") : null;
    currentRows.push({ row, rowIdx, leftTarget, rightTarget });

    const matchesEditor =
      commentTarget !== null &&
      (isSameTarget(commentTarget, leftTarget) || isSameTarget(commentTarget, rightTarget));
    if (matchesEditor) {
      segments.push({ rows: currentRows, editorTarget: commentTarget });
      currentRows = [];
    }
  }

  if (currentRows.length > 0) {
    segments.push({ rows: currentRows, editorTarget: null });
  }
  return segments;
}

const InlineCommentEditor: React.FC<{
  target: DiffCommentTarget;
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
    <span className="font-code shrink-0 rounded px-1.5 py-0.5 text-[10px] bg-hover text-fg-secondary">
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
  const [commentTarget, setCommentTarget] = useState<DiffCommentTarget | null>(null);
  const [commentText, setCommentText] = useState("");
  const [submittingComments, setSubmittingComments] = useState(false);
  const submittingCommentsRef = useRef(false);
  const splitScrollPanesRef = useRef<Map<string, HTMLDivElement>>(new Map());
  const syncingScrollRef = useRef(false);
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

  const diffIdByFilePath = useMemo(() => {
    const map = new Map<string, string>();
    for (const d of diffs) {
      map.set(d.filePath, d.diffId);
    }
    return map;
  }, [diffs]);

  const countCommentsAt = (target: DiffCommentTarget | null): number => {
    if (!target) return 0;
    return fileComments.filter(
      (c) => c.line === target.line && c.side === target.side
    ).length;
  };

  const toggleCommentForLine = (target: DiffCommentTarget | null) => {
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

  const handleSubmitAllComments = async () => {
    if (submittingCommentsRef.current || activeSessionStatus !== "idle") return;
    submittingCommentsRef.current = true;
    setSubmittingComments(true);
    try {
      await submitInlineComments();
    } finally {
      submittingCommentsRef.current = false;
      setSubmittingComments(false);
    }
  };

  const registerSplitPane = useCallback((key: string, el: HTMLDivElement | null) => {
    if (el) {
      splitScrollPanesRef.current.set(key, el);
    } else {
      splitScrollPanesRef.current.delete(key);
    }
  }, []);

  const syncSplitScroll = useCallback((hunkPrefix: string, sourceKey: string, scrollLeft: number) => {
    if (syncingScrollRef.current) return;
    syncingScrollRef.current = true;
    try {
      for (const [key, paneEl] of splitScrollPanesRef.current.entries()) {
        if (key !== sourceKey && key.startsWith(hunkPrefix)) {
          if (paneEl.scrollLeft !== scrollLeft) {
            paneEl.scrollLeft = scrollLeft;
          }
        }
      }
    } finally {
      syncingScrollRef.current = false;
    }
  }, []);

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
    target: DiffCommentTarget | null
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
                disabled={activeSessionStatus !== "idle" || submittingComments}
                loading={submittingComments}
                data-testid="submit-inline-comments"
                title={
                  submittingComments
                    ? "正在提交批注"
                    : activeSessionStatus !== "idle"
                      ? "请等待当前回合结束后再提交批注"
                      : `提交 ${inlineComments.length} 条批注`
                }
                onClick={() => void handleSubmitAllComments()}
                className="shrink-0 gap-1 whitespace-nowrap px-2.5"
              >
                {submittingComments ? (
                  <Loader2 className="h-3 w-3 shrink-0 animate-spin" aria-hidden="true" />
                ) : (
                  <Send className="h-3 w-3 shrink-0" aria-hidden="true" />
                )}
                <span>
                  {submittingComments
                    ? "提交中..."
                    : activeSessionStatus !== "idle"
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
          <div
            data-testid="diff-empty-state"
            className="flex h-full min-h-[200px] flex-col items-center justify-center gap-2 text-center text-xs text-fg-muted"
          >
            <FileDiff className="h-6 w-6 opacity-50" aria-hidden="true" />
            <span>暂无代码变更</span>
          </div>
        ) : parsed.hunks.length === 0 ? (
          parsed.notice ? (
            <div
              data-testid="diff-notice-state"
              className="flex h-full min-h-[200px] flex-col items-center justify-center gap-2 py-10 text-center text-xs text-fg-muted"
            >
              <FileDiff className="h-6 w-6 opacity-50" aria-hidden="true" />
              <span>{formatDiffNotice(parsed.notice)}</span>
            </div>
          ) : (
            <div
              data-testid="diff-empty-state"
              className="flex h-full min-h-[200px] flex-col items-center justify-center gap-2 text-center text-xs text-fg-muted"
            >
              <FileDiff className="h-6 w-6 opacity-50" aria-hidden="true" />
              <span>该文件无行级差异</span>
            </div>
          )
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
                    const target = resolveDiffCommentTarget(line);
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
                            className="sticky left-0 z-10 flex shrink-0 items-stretch bg-elevated border-r border-strong/40"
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
                                className="w-9 shrink-0 select-none pr-2 text-right text-[11px] tabular-nums text-fg-muted"
                              >
                                {line.newLine ?? ""}
                              </span>
                            </span>
                          </span>
                          <span
                            data-diff-sigil=""
                            className="w-5 shrink-0 select-none text-center font-semibold"
                          >
                            {colors.sigil}
                          </span>
                          <span
                            data-diff-code=""
                            className="min-w-max flex-1 whitespace-pre pr-3"
                          >
                            {line.content}
                          </span>
                          <span className="flex w-7 shrink-0 items-center justify-end pr-2">
                            {savedCount > 0 ? (
                              <span className="inline-flex items-center gap-0.5 rounded px-1 text-[10px] bg-accent-soft text-accent">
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
                            data-diff-eof-notice="inline"
                            className="select-none py-0.5 text-[11px] italic bg-sidebar text-fg-muted"
                          >
                            <span className="sticky left-0 inline-block px-3">
                              {EOF_NO_NEWLINE_LABEL}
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
                const segments = partitionSplitRowsIntoSegments(splitRows, commentTarget);
                const hunkPrefix = `h${hunkIdx}:`;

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

                    {segments.map((seg, segIdx) => {
                      const leftKey = `${hunkPrefix}s${segIdx}:left`;
                      const rightKey = `${hunkPrefix}s${segIdx}:right`;

                      return (
                        <React.Fragment key={`split-seg-${hunkIdx}-${segIdx}`}>
                          <div className="grid grid-cols-2">
                            <div
                              ref={(el) => registerSplitPane(leftKey, el)}
                              data-split-pane="left"
                              onScroll={(e) =>
                                syncSplitScroll(hunkPrefix, leftKey, e.currentTarget.scrollLeft)
                              }
                              className="slim-scroll min-w-0 overflow-x-auto border-r border-subtle"
                            >
                              <div className="min-w-full w-max">
                                {seg.rows.map(({ row, rowIdx, leftTarget }) => {
                                  const hasEofRow = Boolean(
                                    row.left?.noNewlineAtEof || row.right?.noNewlineAtEof
                                  );
                                  return (
                                    <React.Fragment key={`split-l-${hunkIdx}-${rowIdx}`}>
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
                                          className="h-5 min-h-[20px] bg-sidebar opacity-45"
                                        />
                                      )}
                                      {hasEofRow &&
                                        (row.left?.noNewlineAtEof ? (
                                          <div
                                            data-diff-eof-notice="left"
                                            className="flex h-5 min-h-[20px] select-none items-center text-[11px] italic bg-sidebar text-fg-muted"
                                          >
                                            <span className="sticky left-0 inline-block whitespace-nowrap px-3">
                                              {EOF_NO_NEWLINE_LABEL}
                                            </span>
                                          </div>
                                        ) : (
                                          <div
                                            aria-hidden="true"
                                            className="h-5 min-h-[20px] bg-sidebar opacity-45"
                                          />
                                        ))}
                                    </React.Fragment>
                                  );
                                })}
                              </div>
                            </div>

                            <div
                              ref={(el) => registerSplitPane(rightKey, el)}
                              data-split-pane="right"
                              onScroll={(e) =>
                                syncSplitScroll(hunkPrefix, rightKey, e.currentTarget.scrollLeft)
                              }
                              className="slim-scroll min-w-0 overflow-x-auto"
                            >
                              <div className="min-w-full w-max">
                                {seg.rows.map(({ row, rowIdx, rightTarget }) => {
                                  const hasEofRow = Boolean(
                                    row.left?.noNewlineAtEof || row.right?.noNewlineAtEof
                                  );
                                  return (
                                    <React.Fragment key={`split-r-${hunkIdx}-${rowIdx}`}>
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
                                          className="h-5 min-h-[20px] bg-sidebar opacity-45"
                                        />
                                      )}
                                      {hasEofRow &&
                                        (row.right?.noNewlineAtEof ? (
                                          <div
                                            data-diff-eof-notice="right"
                                            className="flex h-5 min-h-[20px] select-none items-center text-[11px] italic bg-sidebar text-fg-muted"
                                          >
                                            <span className="sticky left-0 inline-block whitespace-nowrap px-3">
                                              {EOF_NO_NEWLINE_LABEL}
                                            </span>
                                          </div>
                                        ) : (
                                          <div
                                            aria-hidden="true"
                                            className="h-5 min-h-[20px] bg-sidebar opacity-45"
                                          />
                                        ))}
                                    </React.Fragment>
                                  );
                                })}
                              </div>
                            </div>
                          </div>

                          {seg.editorTarget && (
                            <InlineCommentEditor
                              target={seg.editorTarget}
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
            const targetDiffId = diffIdByFilePath.get(filePath);
            const canSwitchToFile = Boolean(targetDiffId && !isActiveFile);

            return (
              <div
                key={filePath}
                data-comment-group=""
                data-comment-file={filePath}
                data-comment-group-active={isActiveFile ? "true" : "false"}
                className="space-y-1"
              >
                {canSwitchToFile ? (
                  <button
                    type="button"
                    data-testid="comment-group-switch-file"
                    aria-label={`切换到 ${filePath}`}
                    title={`点击切换到 ${filePath}`}
                    onClick={() => openDiff(targetDiffId!)}
                    className="group flex w-full cursor-pointer items-center gap-1.5 rounded px-1 py-0.5 text-left text-[10px] font-semibold text-fg-secondary transition hover:bg-hover hover:text-accent"
                  >
                    <span className="font-code min-w-0 truncate">{filePath}</span>
                    <span className="shrink-0 rounded px-1 tabular-nums bg-hover text-fg-muted">
                      {comments.length}
                    </span>
                    <span className="ml-auto inline-flex shrink-0 items-center gap-0.5 font-normal text-accent opacity-80 group-hover:opacity-100">
                      <span>查看</span>
                      <ArrowUpRight className="h-3 w-3" aria-hidden="true" />
                    </span>
                  </button>
                ) : (
                  <div
                    className={`flex items-center gap-1.5 px-1 text-[10px] font-semibold ${
                      isActiveFile ? "text-accent" : "text-fg-muted"
                    }`}
                  >
                    <span className="font-code truncate" title={filePath}>
                      {filePath}
                    </span>
                    <span
                      className={`shrink-0 rounded px-1 tabular-nums bg-hover ${
                        isActiveFile ? "text-accent" : "text-fg-muted"
                      }`}
                    >
                      {comments.length}
                    </span>
                    {isActiveFile && <span className="shrink-0 font-normal">当前文件</span>}
                  </div>
                )}

                {comments.map((c) => (
                  <div
                    key={c.id}
                    data-comment-file={filePath}
                    data-inline-comment-item=""
                    className={`rounded-md px-2 py-1.5 border ${
                      isActiveFile
                        ? "bg-hover border-subtle border-l-2 border-l-accent"
                        : "bg-sidebar border-subtle"
                    }`}
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div className="flex min-w-0 flex-wrap items-baseline gap-x-1.5 gap-y-0.5 text-[11px] leading-4">
                        {canSwitchToFile ? (
                          <button
                            type="button"
                            onClick={() => openDiff(targetDiffId!)}
                            title={`${c.filePath}:${c.line}`}
                            className="font-code cursor-pointer rounded bg-hover px-1 font-medium text-accent transition hover:underline"
                          >
                            L{c.line}
                          </button>
                        ) : (
                          <code
                            className="font-code rounded bg-elevated px-1 font-medium text-fg-secondary"
                            title={`${c.filePath}:${c.line}`}
                          >
                            L{c.line}
                          </code>
                        )}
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
  target: DiffCommentTarget | null;
  lineNum: number | null;
  savedCount: number;
  onClick: () => void;
  onContextMenu: (e: React.MouseEvent) => void;
}> = ({ side, line, target, lineNum, savedCount, onClick, onContextMenu }) => {
  // 在 Split 两侧展示上下文行时使用中性背景；在左侧删除行或右侧新增行保留对应语义色
  const effectiveKind = line.kind === "context" ? "context" : line.kind;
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
      className={`group flex h-5 min-h-[20px] min-w-full cursor-pointer items-stretch hover:brightness-95 ${
        colors.rowClass
      } ${savedCount > 0 ? "shadow-[inset_2px_0_0_var(--accent)]" : ""}`}
    >
      <span
        data-diff-gutter=""
        className="sticky left-0 z-10 flex shrink-0 items-stretch bg-elevated border-r border-strong/40"
      >
        <span
          className={`flex shrink-0 items-stretch ${colors.gutterClass} ${
            savedCount > 0 ? "shadow-[inset_2px_0_0_var(--accent)]" : ""
          }`}
        >
          <span className="w-9 shrink-0 select-none pr-1.5 text-right text-[11px] tabular-nums text-fg-muted">
            {lineNum ?? ""}
          </span>
        </span>
      </span>
      <span
        data-diff-sigil=""
        className="w-4 shrink-0 select-none text-center font-semibold"
      >
        {colors.sigil}
      </span>
      <span
        data-diff-code=""
        className="min-w-max flex-1 whitespace-pre pr-2"
      >
        {line.content}
      </span>
      <span className="sticky right-0 z-10 flex shrink-0 items-stretch bg-elevated">
        <span
          className={`flex w-7 shrink-0 items-center justify-end pr-1.5 ${colors.gutterClass}`}
        >
          {savedCount > 0 ? (
            <span
              data-split-comment-count={savedCount}
              className="inline-flex items-center gap-0.5 rounded px-1 text-[10px] bg-accent-soft text-accent"
            >
              <MessageSquare className="h-2.5 w-2.5" aria-hidden="true" />
              {savedCount}
            </span>
          ) : (
            <MessageSquarePlus
              data-split-comment-add=""
              className="h-3 w-3 opacity-0 transition-opacity group-hover:opacity-75 group-focus-visible:opacity-75"
              aria-hidden="true"
            />
          )}
        </span>
      </span>
    </div>
  );
};
