import React, { useEffect, useMemo, useState } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock,
  Loader2,
  Sparkles
} from "lucide-react";
import type { SessionStatus } from "@tracking-harness/protocol";
import {
  useHarnessStore,
  type PendingInterruptState,
  type UiToolCallRecord
} from "../store/useHarnessStore.js";
import { formatTakeoverReasonLabel } from "../utils/labels.js";

export interface AgentActivityBarProps {
  segmentId: string;
  reasoning: string;
  toolCalls: UiToolCallRecord[];
  startedAt: string;
  completedAt?: string;
  isSegmentActive: boolean;
  isAwaitingMessage: boolean;
  pendingInterrupt: PendingInterruptState | null;
  sessionStatus: SessionStatus;
  renderToolCapsule: (tc: UiToolCallRecord) => React.ReactNode;
}

/**
 * 判断单个工具调用是否处于失败态（含联网工具业务级 `ok: false` 错误载荷）。
 *
 * @author ding.shichen
 */
export function isUiToolCallFailed(tc: UiToolCallRecord, isAwaitingInput: boolean): boolean {
  if (tc.status === "running" || isAwaitingInput) {
    return false;
  }
  if (tc.isError) {
    return true;
  }
  if (
    (tc.toolName === "web_search" || tc.toolName === "web_fetch") &&
    typeof tc.result === "string" &&
    tc.result.trim().startsWith("{")
  ) {
    try {
      const parsed = JSON.parse(tc.result) as { ok?: unknown; error?: unknown };
      if (parsed && parsed.ok === false && typeof parsed.error === "string") {
        return true;
      }
    } catch {
      // 忽略非 JSON 结果
    }
  }
  return false;
}

function truncateInline(text: string, maxChars: number): string {
  const normalized = text.replace(/\s+/g, " ").trim();
  if (normalized.length <= maxChars) return normalized;
  return `${normalized.slice(0, Math.max(1, maxChars - 1))}…`;
}

function compactFilePath(raw: unknown): string {
  if (typeof raw !== "string") return "";
  const cleaned = raw.trim().replace(/\\/g, "/");
  if (!cleaned) return "";
  const parts = cleaned.split("/").filter(Boolean);
  if (parts.length === 0) return cleaned;
  if (parts.length === 1) return parts[0]!;
  return `${parts[parts.length - 2]}/${parts[parts.length - 1]}`;
}

function extractUrlHost(raw: unknown): string {
  if (typeof raw !== "string" || !raw.trim()) return "";
  const trimmed = raw.trim();
  try {
    return new URL(trimmed).hostname;
  } catch {
    return truncateInline(trimmed, 32);
  }
}

/**
 * 将底层工具名称与参数映射为紧凑单行中文动态描述（如「正在读取 src/App.tsx」「执行了命令 pnpm test」）。
 *
 * @author ding.shichen
 */
export function formatToolSingleLineAction(tc: UiToolCallRecord, active: boolean): string {
  const args = tc.args ?? {};
  const fileTarget = compactFilePath(
    args.file_path ?? args.path ?? args.target_file ?? args.filePath
  );
  const patternTarget =
    typeof args.pattern === "string" && args.pattern.trim()
      ? args.pattern.trim()
      : typeof args.glob === "string" && args.glob.trim()
        ? args.glob.trim()
        : "";

  switch (tc.toolName) {
    case "read_file":
      return active
        ? `正在读取 ${fileTarget || "文件"}`
        : `读取了 ${fileTarget || "文件"}`;
    case "write_file":
      return active
        ? `正在写入 ${fileTarget || "文件"}`
        : `写入了 ${fileTarget || "文件"}`;
    case "edit_file":
      return active
        ? `正在编辑 ${fileTarget || "文件"}`
        : `编辑了 ${fileTarget || "文件"}`;
    case "delete":
    case "delete_file":
      return active
        ? `正在删除 ${fileTarget || "文件"}`
        : `删除了 ${fileTarget || "文件"}`;
    case "ls":
      return active
        ? `正在浏览目录 ${fileTarget || "."}`
        : `浏览了目录 ${fileTarget || "."}`;
    case "glob":
      return active
        ? patternTarget
          ? `正在匹配文件 ${truncateInline(patternTarget, 30)}`
          : "正在匹配文件"
        : patternTarget
          ? `匹配了文件 ${truncateInline(patternTarget, 30)}`
          : "匹配了文件";
    case "grep":
      return active
        ? patternTarget
          ? `正在搜索代码 "${truncateInline(patternTarget, 28)}"`
          : "正在搜索代码"
        : patternTarget
          ? `搜索了代码 "${truncateInline(patternTarget, 28)}"`
          : "搜索了代码";
    case "execute": {
      const cmd = typeof args.command === "string" ? args.command.trim() : "";
      return active
        ? cmd
          ? `正在执行命令 ${truncateInline(cmd, 36)}`
          : "正在执行命令"
        : cmd
          ? `执行了命令 ${truncateInline(cmd, 36)}`
          : "执行了命令";
    }
    case "web_search": {
      const query = typeof args.query === "string" ? args.query.trim() : "";
      return active
        ? query
          ? `正在搜索网页 "${truncateInline(query, 28)}"`
          : "正在搜索网页"
        : query
          ? `搜索了网页 "${truncateInline(query, 28)}"`
          : "搜索了网页";
    }
    case "web_fetch": {
      const host = extractUrlHost(args.url);
      return active
        ? host
          ? `正在抓取网页 ${host}`
          : "正在抓取网页"
        : host
          ? `抓取了网页 ${host}`
          : "抓取了网页";
    }
    case "write_todos":
      return active ? "正在更新执行计划" : "更新了执行计划";
    case "request_clarification":
      return active ? "正在请求需求澄清" : "已完成需求澄清";
    case "browser_request_takeover":
      return active ? "等待人工接管" : "已完成人工接管";
    case "browser_navigate": {
      const host = extractUrlHost(args.url);
      return active
        ? host
          ? `正在访问网页 ${host}`
          : "正在访问网页"
        : host
          ? `访问了网页 ${host}`
          : "访问了网页";
    }
    case "emit_artifact": {
      const title = typeof args.title === "string" ? args.title.trim() : "";
      return active
        ? title
          ? `正在生成产物「${truncateInline(title, 24)}」`
          : "正在生成产物"
        : title
          ? `生成了产物「${truncateInline(title, 24)}」`
          : "生成了产物";
    }
    case "task": {
      const subTarget =
        typeof args.description === "string" && args.description.trim()
          ? args.description.trim()
          : typeof args.subagent_type === "string" && args.subagent_type.trim()
            ? args.subagent_type.trim()
            : "";
      return active
        ? subTarget
          ? `正在运行子代理 · ${truncateInline(subTarget, 28)}`
          : "正在运行子代理"
        : subTarget
          ? `运行了子代理 · ${truncateInline(subTarget, 28)}`
          : "运行了子代理";
    }
    default: {
      if (tc.toolName.startsWith("browser_")) {
        return active ? "正在操作浏览器" : "操作了浏览器";
      }
      if (tc.toolName.includes("__")) {
        const [srv, fn] = tc.toolName.split("__");
        const label = fn ? `${srv} · ${fn}` : tc.toolName;
        return active ? `正在调用 ${label}` : `调用了 ${label}`;
      }
      return active ? `正在调用 ${tc.toolName}` : `调用了 ${tc.toolName}`;
    }
  }
}

/**
 * 提取思考流最近一行有效非空摘要文本，剥离 Markdown 标记以供单行动态状态栏展示。
 *
 * @author ding.shichen
 */
export function extractLatestThinkingPreview(reasoning: string): string {
  if (!reasoning.trim()) return "";
  const lines = reasoning.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const cleaned = lines[i]!
      .replace(/^#{1,6}\s+/, "")
      .replace(/^[-*+>]\s+/, "")
      .replace(/^\d+\.\s+/, "")
      .replace(/[*_`~]/g, "")
      .trim();
    if (cleaned.length > 0) {
      return truncateInline(cleaned, 56);
    }
  }
  return "";
}

function formatSegmentDuration(startedAt: string, completedAt?: string): string | null {
  if (!completedAt) return null;
  const startMs = Date.parse(startedAt);
  const endMs = Date.parse(completedAt);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) return null;
  const diffMs = endMs - startMs;
  if (diffMs < 500) return null;
  if (diffMs < 10_000) {
    return `${(diffMs / 1000).toFixed(1)}s`;
  }
  return `${Math.round(diffMs / 1000)}s`;
}

/**
 * 对齐 Claude Desktop / OpenAI Codex / Antigravity 的单行动态执行状态栏：
 * - 运行期间始终只占一行高度，随思考推进与工具切换实时滚动更新状态摘要；
 * - 完成后收敛为一行过程摘要，点击可展开带最大高度约束（`max-h-72`）的滚动明细抽屉；
 * - 失败（`error`）与待人工确认（`awaiting-input`）工具胶囊在折叠态下自动外露，绝不隐藏关键异常。
 *
 * @author ding.shichen
 */
export const AgentActivityBar: React.FC<AgentActivityBarProps> = ({
  segmentId,
  reasoning,
  toolCalls,
  startedAt,
  completedAt,
  isSegmentActive,
  isAwaitingMessage,
  pendingInterrupt,
  renderToolCapsule
}) => {
  const density = useHarnessStore((s) => s.viewDensity);
  const pendingSearchToolCallId = useHarnessStore((s) => s.pendingSearchTarget?.toolCallId);
  const [expanded, setExpanded] = useState(() =>
    Boolean(
      pendingSearchToolCallId &&
        toolCalls.some((tc) => tc.toolCallId === pendingSearchToolCallId)
    )
  );

  // 全文检索定位到本分段内的工具调用时自动展开抽屉，确保滚动定位命中 DOM 节点
  useEffect(() => {
    if (
      pendingSearchToolCallId &&
      toolCalls.some((tc) => tc.toolCallId === pendingSearchToolCallId)
    ) {
      setExpanded(true);
    }
  }, [pendingSearchToolCallId, toolCalls]);

  const surfacedToolCalls = useMemo(
    () =>
      toolCalls.filter((tc) => {
        const isAwaiting = isAwaitingMessage && tc.status === "running";
        return isAwaiting || isUiToolCallFailed(tc, isAwaiting);
      }),
    [isAwaitingMessage, toolCalls]
  );

  const hasAnyError = useMemo(
    () =>
      toolCalls.some((tc) => {
        const isAwaiting = isAwaitingMessage && tc.status === "running";
        return isUiToolCallFailed(tc, isAwaiting);
      }),
    [isAwaitingMessage, toolCalls]
  );

  const activeRunningTool = useMemo(() => {
    for (let i = toolCalls.length - 1; i >= 0; i -= 1) {
      if (toolCalls[i]!.status === "running") {
        return toolCalls[i]!;
      }
    }
    return null;
  }, [toolCalls]);

  const isAwaitingBar = Boolean(isAwaitingMessage && activeRunningTool);
  const isLive = Boolean((isSegmentActive || activeRunningTool) && !isAwaitingBar);
  const hasDetails = reasoning.trim().length > 0 || toolCalls.length > 0;
  const isExpanded = density === "verbose" || expanded;

  const statusText = useMemo(() => {
    if (activeRunningTool) {
      if (isAwaitingMessage) {
        if (pendingInterrupt?.kind === "approval") {
          return `等待工具执行审批 · ${activeRunningTool.toolName}`;
        }
        if (pendingInterrupt?.kind === "clarification") {
          return "等待需求澄清确认";
        }
        if (pendingInterrupt?.kind === "takeover") {
          return `等待人工接管 · ${formatTakeoverReasonLabel(pendingInterrupt.reason)}`;
        }
        return `等待确认 · ${formatToolSingleLineAction(activeRunningTool, true)}`;
      }
      return formatToolSingleLineAction(activeRunningTool, true);
    }

    if (isSegmentActive) {
      const thinkingLine = extractLatestThinkingPreview(reasoning);
      if (thinkingLine) {
        return `正在思考 · ${thinkingLine}`;
      }
      if (toolCalls.length > 0) {
        const lastTool = toolCalls[toolCalls.length - 1]!;
        return `正在分析结果 · ${formatToolSingleLineAction(lastTool, false)}`;
      }
      return "正在思考…";
    }

    const hasReasoning = reasoning.trim().length > 0;
    const toolCount = toolCalls.length;
    const durationLabel = formatSegmentDuration(startedAt, completedAt);

    if (hasReasoning && toolCount > 0) {
      return `已思考${durationLabel ? ` ${durationLabel}` : ""} · 调用了 ${toolCount} 个工具`;
    }
    if (hasReasoning) {
      return `已思考${durationLabel ? ` ${durationLabel}` : ""}`;
    }
    if (toolCount === 1) {
      return formatToolSingleLineAction(toolCalls[0]!, false);
    }
    if (toolCount > 1) {
      const lastTool = toolCalls[toolCount - 1]!;
      return `已调用 ${toolCount} 个工具 · ${formatToolSingleLineAction(lastTool, false)}`;
    }
    return "处理完成";
  }, [
    activeRunningTool,
    completedAt,
    isAwaitingMessage,
    isSegmentActive,
    pendingInterrupt?.kind,
    reasoning,
    startedAt,
    toolCalls
  ]);

  if (density === "summary") {
    if (surfacedToolCalls.length === 0) return null;
    return (
      <div className="my-1.5" data-activity-segment-id={segmentId}>
        {surfacedToolCalls.map((tc) => renderToolCapsule(tc))}
      </div>
    );
  }

  const completedToolCount = toolCalls.filter((tc) => tc.status === "complete").length;

  return (
    <div
      className="my-1.5"
      data-testid="agent-activity-bar"
      data-activity-segment-id={segmentId}
      data-activity-state={isAwaitingBar ? "awaiting" : isLive ? "running" : "complete"}
    >
      <button
        type="button"
        data-testid="agent-activity-toggle"
        disabled={!hasDetails}
        aria-expanded={hasDetails ? isExpanded : undefined}
        aria-label={
          hasDetails
            ? isExpanded
              ? `收起执行过程：${statusText}`
              : `展开执行过程：${statusText}`
            : statusText
        }
        onClick={() => {
          if (hasDetails) {
            setExpanded((prev) => !prev);
          }
        }}
        className={`flex h-8 w-full max-w-full items-center gap-2 overflow-hidden rounded-lg px-2.5 text-xs transition border ${
          hasAnyError
            ? "bg-sidebar border-diff-del-fg text-fg"
            : isAwaitingBar
              ? "bg-sidebar border-accent text-fg"
              : "bg-sidebar border-subtle text-fg-secondary"
        } ${hasDetails ? "cursor-pointer hover:bg-hover" : "cursor-default"}`}
      >
        {isAwaitingBar ? (
          <Clock className="h-3.5 w-3.5 shrink-0 text-accent" aria-hidden="true" />
        ) : isLive ? (
          <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-accent" aria-hidden="true" />
        ) : hasAnyError ? (
          <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-diff-del-fg" aria-hidden="true" />
        ) : toolCalls.length > 0 ? (
          <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-diff-add-fg" aria-hidden="true" />
        ) : (
          <Sparkles className="h-3.5 w-3.5 shrink-0 text-fg-muted" aria-hidden="true" />
        )}

        <span
          data-testid="agent-activity-label"
          className={`min-w-0 flex-1 truncate text-left ${
            isLive || isAwaitingBar ? "font-medium text-fg" : ""
          }`}
        >
          {statusText}
        </span>

        {toolCalls.length > 0 && (
          <span
            data-testid="agent-activity-step-count"
            className="font-code shrink-0 text-[11px] text-fg-muted"
          >
            {isLive || isAwaitingBar
              ? `${completedToolCount}/${toolCalls.length} 步`
              : `${toolCalls.length} 步`}
          </span>
        )}

        {hasDetails && (
          <span className="shrink-0 text-fg-muted" aria-hidden="true">
            {isExpanded ? (
              <ChevronDown className="h-3.5 w-3.5" />
            ) : (
              <ChevronRight className="h-3.5 w-3.5" />
            )}
          </span>
        )}
      </button>

      {!isExpanded && surfacedToolCalls.length > 0 && (
        <div className="mt-1" data-testid="agent-activity-surfaced-tools">
          {surfacedToolCalls.map((tc) => renderToolCapsule(tc))}
        </div>
      )}

      {isExpanded && hasDetails && (
        <div
          data-testid="agent-activity-drawer"
          className="slim-scroll mt-1.5 max-h-72 space-y-2 overflow-y-auto rounded-xl border border-subtle bg-elevated p-2.5 text-xs"
        >
          {reasoning.trim().length > 0 && (
            <div
              data-testid="agent-reasoning-content"
              className="whitespace-pre-wrap border-l-2 border-strong py-0.5 pl-2.5 leading-relaxed text-fg-secondary"
            >
              {reasoning}
            </div>
          )}
          {toolCalls.length > 0 && (
            <div className="space-y-1.5">
              {toolCalls.map((tc) => renderToolCapsule(tc))}
            </div>
          )}
        </div>
      )}
    </div>
  );
};
