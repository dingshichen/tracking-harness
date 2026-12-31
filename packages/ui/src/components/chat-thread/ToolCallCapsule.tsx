import React, { useEffect, useMemo, useRef, useState } from "react";
import type {
  ToolCallMessagePartProps
} from "@assistant-ui/react";
import {
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock,
  Globe,
  Loader2,
  XCircle
} from "lucide-react";
import {
  useHarnessStore,
  type UiToolCallRecord
} from "../../store/useHarnessStore.js";
import { getSubagentToolStepCount } from "../../store/helpers/subagent-runs.js";
import {
  buildToolReadableDetailLines,
  formatToolFailedSummary,
  formatToolSingleLineAction
} from "../AgentActivityBar.js";
import {
  Badge
} from "../../primitives/index.js";
import { formatBackgroundTaskStatusLabel } from "../../utils/labels.js";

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
  const matchedSubagent = useHarnessStore((s) =>
    toolName === "task" ? s.subagentRuns.find((r) => r.toolCallId === toolCallId) : undefined
  );
  const openSubagentPanel = useHarnessStore((s) => s.openSubagentPanel);
  const openBackgroundTaskPanel = useHarnessStore((s) => s.openBackgroundTaskPanel);
  const openPlanPanel = useHarnessStore((s) => s.openPlanPanel);
  const matchedPlan = useHarnessStore((s) =>
    toolName === "exit_plan_mode"
      ? s.planRecords.find((p) => p.toolCallId === toolCallId)
      : undefined
  );
  const canOpenPlanDetail = Boolean(allowSummaryHide && toolName === "exit_plan_mode" && matchedPlan);
  const matchedBgTask = useHarnessStore((s) => {
    const byToolCall = s.backgroundTasks.find((t) => t.toolCallId === toolCallId);
    if (byToolCall) return byToolCall;
    if (
      (toolName === "execute" ||
        toolName === "run_skill_script" ||
        toolName === "bg_subagent" ||
        toolName === "bg_output" ||
        toolName === "bg_stop") &&
      typeof result === "string" &&
      result.includes("\"task_id\"")
    ) {
      const m = result.match(/"task_id"\s*:\s*"([^"]+)"/);
      if (m?.[1]) {
        const byResult = s.backgroundTasks.find((t) => t.taskId === m[1]);
        if (byResult) return byResult;
      }
    }
    const argTaskId = typeof args?.task_id === "string" ? args.task_id : "";
    if (argTaskId) {
      const byArg = s.backgroundTasks.find((t) => t.taskId === argTaskId);
      if (byArg) return byArg;
    }
    return undefined;
  });
  const matchedBgTaskId = matchedBgTask?.taskId ?? null;
  const canOpenBackgroundDetail = Boolean(allowSummaryHide && matchedBgTaskId);
  const effectiveDensity = allowSummaryHide ? density : "normal";
  const [expanded, setExpanded] = useState(() => effectiveDensity === "verbose");
  const prevDensityRef = useRef(effectiveDensity);
  useEffect(() => {
    const prevDensity = prevDensityRef.current;
    if (prevDensity !== effectiveDensity) {
      prevDensityRef.current = effectiveDensity;
      if (effectiveDensity === "verbose") {
        setExpanded(true);
      } else if (prevDensity === "verbose") {
        setExpanded(false);
      }
    }
  }, [effectiveDensity]);
  const [showRawJson, setShowRawJson] = useState(false);
  const subagentStepCount = matchedSubagent ? getSubagentToolStepCount(matchedSubagent) : 0;
  const canOpenSubagentDetail = Boolean(
    allowSummaryHide && toolName === "task" && matchedSubagent
  );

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
    if (isFailed) {
      return formatToolFailedSummary(tcRecord);
    }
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
    return formatToolSingleLineAction(tcRecord, isRunning || isAwaitingInput);
  }, [isFailed, toolName, args, tcRecord, isRunning, isAwaitingInput]);

  const readableDetailLines = useMemo(
    () => buildToolReadableDetailLines(tcRecord, isAwaitingInput, isRunning, isFailed),
    [isAwaitingInput, isFailed, isRunning, tcRecord]
  );

  // Summary 视图折叠常规工具胶囊，但保留失败与等待用户决策的工具调用以便及时排查或操作；Bot/群聊禁用摘要隐藏 (#364)
  if (effectiveDensity === "summary" && !isFailed && !isAwaitingInput) return null;
  const isExpanded = expanded;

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
        aria-expanded={isExpanded}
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
          {canOpenSubagentDetail && subagentStepCount > 0 && (
            <Badge data-testid="task-subagent-step-count" tone="elevated" size="xs" pill>
              {subagentStepCount} 步
            </Badge>
          )}
          {canOpenBackgroundDetail && matchedBgTask && (
            <Badge
              data-testid={`tool-bg-task-status-${toolCallId}`}
              data-bg-task-status={matchedBgTask.status}
              tone={
                matchedBgTask.status === "running"
                  ? "soft"
                  : matchedBgTask.status === "failed"
                    ? "danger"
                    : matchedBgTask.status === "completed"
                      ? "success"
                      : "neutral"
              }
              size="xs"
              pill
            >
              {matchedBgTask.status === "running"
                ? "后台运行中"
                : matchedBgTask.status === "failed"
                  ? "后台失败"
                  : `后台${formatBackgroundTaskStatusLabel(matchedBgTask.status)}`}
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
          {isExpanded ? (
            <ChevronDown className="h-3 w-3" />
          ) : (
            <ChevronRight className="h-3 w-3" />
          )}
        </span>
      </button>

      {isExpanded && (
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

              <div className="flex items-center justify-end gap-3">
                {canOpenSubagentDetail && (
                  <button
                    type="button"
                    data-testid={`task-open-subagent-btn-${toolCallId}`}
                    onClick={() => openSubagentPanel(toolCallId)}
                    className="text-[10.5px] font-medium text-accent hover:underline"
                  >
                    查看子代理过程
                  </button>
                )}
                {canOpenBackgroundDetail && matchedBgTaskId && (
                  <button
                    type="button"
                    data-testid={`tool-open-bg-task-btn-${toolCallId}`}
                    onClick={() => openBackgroundTaskPanel(matchedBgTaskId)}
                    className="text-[10.5px] font-medium text-accent hover:underline"
                  >
                    查看后台任务
                  </button>
                )}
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
              {readableDetailLines.length > 0 && (
                <div className="space-y-1 text-[11px] leading-relaxed text-fg-secondary">
                  {readableDetailLines.map((line, idx) => (
                    <div key={`${line.label}-${idx}`} className="flex min-w-0 items-baseline gap-1.5">
                      <span className="shrink-0 text-fg-muted">{line.label}：</span>
                      <span className="min-w-0 break-words text-fg-secondary">{line.value}</span>
                    </div>
                  ))}
                </div>
              )}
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
              <div className="flex items-center justify-end gap-3">
                {canOpenSubagentDetail && (
                  <button
                    type="button"
                    data-testid={`task-open-subagent-btn-${toolCallId}`}
                    onClick={() => openSubagentPanel(toolCallId)}
                    className="text-[10.5px] font-medium text-accent hover:underline"
                  >
                    查看子代理过程
                  </button>
                )}
                {canOpenBackgroundDetail && matchedBgTaskId && (
                  <button
                    type="button"
                    data-testid={`tool-open-bg-task-btn-${toolCallId}`}
                    onClick={() => openBackgroundTaskPanel(matchedBgTaskId)}
                    className="text-[10.5px] font-medium text-accent hover:underline"
                  >
                    查看后台任务
                  </button>
                )}
                {canOpenPlanDetail && matchedPlan && (
                  <button
                    type="button"
                    data-testid={`tool-open-plan-btn-${toolCallId}`}
                    onClick={() => openPlanPanel(matchedPlan.planId)}
                    className="text-[10.5px] font-medium text-accent hover:underline"
                  >
                    查看实施计划
                  </button>
                )}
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
