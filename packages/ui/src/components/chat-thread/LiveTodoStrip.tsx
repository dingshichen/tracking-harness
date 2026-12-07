import React, { useEffect, useState } from "react";
import {
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Circle,
  Clock,
  Loader2,
  XCircle
} from "lucide-react";
import {
  isBotOrGroupSession,
  resolveActiveSession,
  useHarnessStore
} from "../../store/useHarnessStore.js";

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
