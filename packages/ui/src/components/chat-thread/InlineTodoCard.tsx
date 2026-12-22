import React, { useEffect, useRef, useState } from "react";
import {
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Circle,
  Clock,
  ListTodo,
  Loader2,
  XCircle
} from "lucide-react";
import type { TodoItem } from "@tracking-harness/protocol";

export interface InlineTodoCardProps {
  segmentId: string;
  items: readonly TodoItem[];
  isRunning: boolean;
}

/**
 * 嵌入助手消息内容流中的内联待办清单卡片：
 * - 头部仅展示状态图标、「待办清单」标题与进度计数，不再重复展示当前执行中的任务文案；
 * - 未全部完成时默认展开并完整呈现全部条目（随消息流自然滚动），全部完成/取消后自动收起为单行；
 * - 若中途暂停、报错或等待人工确认（仍有未完成项），保持展开并将进行中项切换为暂停图标。
 *
 * @author ding.shichen
 */
export const InlineTodoCard: React.FC<InlineTodoCardProps> = ({
  segmentId,
  items,
  isRunning
}) => {
  const completedCount = items.filter((todo) => todo.status === "completed").length;
  const cancelledCount = items.filter((todo) => todo.status === "cancelled").length;
  const allSettled =
    items.length > 0 &&
    items.every((todo) => todo.status === "completed" || todo.status === "cancelled");
  const allCancelled = items.length > 0 && cancelledCount === items.length;
  const allCompleted = allSettled && completedCount > 0;
  const [expanded, setExpanded] = useState(() => !allSettled);
  const prevAllSettledRef = useRef(allSettled);
  const prevSegmentIdRef = useRef(segmentId);
  const userToggledRef = useRef(false);
  const contentId = React.useId();

  useEffect(() => {
    if (prevSegmentIdRef.current !== segmentId) {
      prevSegmentIdRef.current = segmentId;
      prevAllSettledRef.current = allSettled;
      userToggledRef.current = false;
      setExpanded(!allSettled);
      return;
    }
    if (prevAllSettledRef.current !== allSettled) {
      prevAllSettledRef.current = allSettled;
      if (!userToggledRef.current) {
        setExpanded(!allSettled);
      }
    }
  }, [allSettled, segmentId]);

  if (items.length === 0) return null;

  const hasInProgress = items.some((todo) => todo.status === "in_progress");

  return (
    <section
      aria-label="待办清单"
      data-testid="inline-todo-card"
      data-todo-segment-id={segmentId}
      data-todo-settled-state={
        allCompleted ? "completed" : allCancelled ? "cancelled" : "active"
      }
      className="my-1.5 w-full min-w-0 rounded-xl border border-subtle bg-sidebar/60"
    >
      <button
        type="button"
        aria-expanded={expanded}
        aria-controls={contentId}
        aria-label={expanded ? "收起待办清单" : "展开待办清单"}
        onClick={() => {
          userToggledRef.current = true;
          setExpanded((prev) => !prev);
        }}
        className="flex w-full min-w-0 cursor-pointer items-center gap-2 rounded-xl px-3 py-2 text-left text-xs text-fg-secondary transition hover:bg-hover/70 hover:text-fg focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
      >
        {allCompleted ? (
          <CheckCircle2
            data-todo-header-icon="completed"
            className="h-3.5 w-3.5 shrink-0 text-diff-add-fg"
            aria-hidden="true"
          />
        ) : allCancelled ? (
          <XCircle
            data-todo-header-icon="cancelled"
            className="h-3.5 w-3.5 shrink-0 text-fg-muted"
            aria-hidden="true"
          />
        ) : !expanded && hasInProgress ? (
          isRunning ? (
            <Loader2
              data-todo-spinner="active"
              className="h-3.5 w-3.5 shrink-0 animate-spin text-accent"
              aria-hidden="true"
            />
          ) : (
            <Clock
              data-todo-spinner="paused"
              className="h-3.5 w-3.5 shrink-0 text-warn"
              aria-hidden="true"
            />
          )
        ) : (
          <ListTodo
            className="h-3.5 w-3.5 shrink-0 text-fg-secondary"
            aria-hidden="true"
          />
        )}
        <span
          data-todo-title
          className={`font-medium ${allCancelled ? "text-fg-muted" : "text-fg"}`}
        >
          待办清单
        </span>
        <span
          data-todo-progress
          className="font-code text-[11px] tabular-nums text-fg-muted"
        >
          {completedCount}/{items.length}
        </span>
        {allCancelled && (
          <span
            data-todo-cancelled-label
            className="text-[11px] text-fg-muted"
          >
            已全部取消
          </span>
        )}
        <span className="ml-auto shrink-0 text-fg-muted" aria-hidden="true">
          {expanded ? (
            <ChevronDown className="h-3.5 w-3.5" />
          ) : (
            <ChevronRight className="h-3.5 w-3.5" />
          )}
        </span>
      </button>
      {expanded && (
        <div
          id={contentId}
          data-todo-list
          className="space-y-1.5 border-t border-subtle/70 px-3 py-2"
        >
          {items.map((todo) => (
            <div
              key={todo.id}
              data-todo-status={todo.status}
              className="flex min-w-0 items-start gap-2 text-[12.5px] leading-5"
            >
              {todo.status === "completed" ? (
                <CheckCircle2
                  className="mt-[3px] h-3.5 w-3.5 shrink-0 text-diff-add-fg"
                  aria-hidden="true"
                />
              ) : todo.status === "cancelled" ? (
                <XCircle
                  className="mt-[3px] h-3.5 w-3.5 shrink-0 text-fg-muted"
                  aria-hidden="true"
                />
              ) : todo.status === "in_progress" ? (
                isRunning ? (
                  <Loader2
                    data-todo-spinner="active"
                    className="mt-[3px] h-3.5 w-3.5 shrink-0 animate-spin text-accent"
                    aria-hidden="true"
                  />
                ) : (
                  <Clock
                    data-todo-spinner="paused"
                    className="mt-[3px] h-3.5 w-3.5 shrink-0 text-warn"
                    aria-hidden="true"
                  />
                )
              ) : (
                <Circle
                  className="mt-[3px] h-3.5 w-3.5 shrink-0 text-fg-muted"
                  aria-hidden="true"
                />
              )}
              <span
                className={`min-w-0 break-words ${
                  todo.status === "completed" || todo.status === "cancelled"
                    ? "line-through text-fg-muted"
                    : todo.status === "in_progress"
                      ? "font-medium text-fg"
                      : "text-fg-secondary"
                }`}
              >
                {todo.content}
              </span>
            </div>
          ))}
        </div>
      )}
    </section>
  );
};
