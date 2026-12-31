import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  ChevronDown,
  ChevronRight,
  Clock,
  Loader2
} from "lucide-react";
import type { SessionStatus, TraceRunSummary, ViewDensity } from "@tracking-harness/protocol";
import {
  useHarnessStore,
  type PendingInterruptState,
  type UiToolCallRecord
} from "../store/useHarnessStore.js";
import { formatDurationCompact, formatTakeoverReasonLabel } from "../utils/labels.js";
import {
  AgentReasoningContent,
  normalizeReasoningMarkdown
} from "./chat-thread/AgentReasoningContent.js";

export { normalizeReasoningMarkdown };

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
  allowSummaryHide?: boolean;
  /** 当该过程行承接整轮执行追踪用时时传入；进行中实时计时并随行尾展示，结束后定格，点击打开深度追踪 */
  traceRun?: TraceRunSummary | null;
  onOpenTrace?: () => void;
  renderToolCapsule: (tc: UiToolCallRecord) => React.ReactNode;
}

/**
 * 判断工具调用是否属于由内联待办清单直接呈现的 `write_todos`。
 *
 * @author ding.shichen
 */
export function isInlineTodoToolCall(tc: Pick<UiToolCallRecord, "toolName">): boolean {
  return tc.toolName === "write_todos";
}

/**
 * 过滤过程区可见工具调用：在非 `verbose` 视图密度下隐藏由内联待办清单直接呈现的 `write_todos`
 * （除非处于失败或待人工确认异常态），仅在 `verbose` 详细排障模式中完整保留。
 *
 * @author ding.shichen
 */
export function filterActivityBarToolCalls(
  toolCalls: readonly UiToolCallRecord[],
  effectiveDensity: ViewDensity,
  isAwaitingMessage: boolean
): UiToolCallRecord[] {
  if (effectiveDensity === "verbose") {
    return [...toolCalls];
  }
  return toolCalls.filter((tc) => {
    if (!isInlineTodoToolCall(tc)) return true;
    const isAwaiting = isAwaitingMessage && tc.status === "running";
    return isAwaiting || isUiToolCallFailed(tc, isAwaiting);
  });
}

/**
 * 判断过程行在给定视图密度下是否会实际渲染：
 * - `summary` 密度仅在存在失败或待人工确认工具时保留；
 * - `normal` 密度下若分段原本仅包含被隐藏的 `write_todos` 且无思考内容，则隐藏空过程行。
 *
 * @author ding.shichen
 */
export function isAgentActivityBarVisible(params: {
  toolCalls: readonly UiToolCallRecord[];
  reasoning?: string;
  isAwaitingMessage: boolean;
  viewDensity: ViewDensity;
  allowSummaryHide?: boolean;
}): boolean {
  const effectiveDensity = params.allowSummaryHide === false ? "normal" : params.viewDensity;
  const visibleTools = filterActivityBarToolCalls(
    params.toolCalls,
    effectiveDensity,
    params.isAwaitingMessage
  );
  if (effectiveDensity === "summary") {
    return visibleTools.some((tc) => {
      const isAwaiting = params.isAwaitingMessage && tc.status === "running";
      return isAwaiting || isUiToolCallFailed(tc, isAwaiting);
    });
  }
  if (
    effectiveDensity === "normal" &&
    params.toolCalls.length > 0 &&
    visibleTools.length === 0 &&
    !(params.reasoning && params.reasoning.trim().length > 0)
  ) {
    return false;
  }
  return true;
}

function InlineTraceDurationButton({
  run,
  onOpen
}: {
  run: TraceRunSummary;
  onOpen: () => void;
}) {
  const live = run.status === "running" || (run.status === "interrupted" && !run.completedAt);
  const [now, setNow] = useState(Date.now);
  const startedAt = Date.parse(run.startedAt);

  useEffect(() => {
    if (!live) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [live, run.runId]);

  const duration = formatDurationCompact(
    live && Number.isFinite(startedAt)
      ? Math.max(run.totalDurationMs, now - startedAt)
      : run.totalDurationMs
  );

  return (
    <button
      type="button"
      data-testid="msg-trace-summary"
      data-trace-placement="inline"
      aria-label={`执行分析：${duration}`}
      onClick={onOpen}
      className="inline-flex shrink-0 cursor-pointer items-center bg-transparent p-0 text-xs tabular-nums text-fg-muted transition-colors hover:text-fg-secondary focus-visible:outline-none focus-visible:underline"
    >
      {duration}
    </button>
  );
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

function extractToolTargetFields(tc: UiToolCallRecord) {
  const args = tc.args ?? {};
  const rawFilePath =
    typeof args.file_path === "string"
      ? args.file_path.trim()
      : typeof args.path === "string"
        ? args.path.trim()
        : typeof args.target_file === "string"
          ? args.target_file.trim()
          : typeof args.filePath === "string"
            ? args.filePath.trim()
            : "";
  const fileTarget = compactFilePath(rawFilePath);
  const patternTarget =
    typeof args.pattern === "string" && args.pattern.trim()
      ? args.pattern.trim()
      : typeof args.glob === "string" && args.glob.trim()
        ? args.glob.trim()
        : "";
  const cmd = typeof args.command === "string" ? args.command.trim() : "";
  const query = typeof args.query === "string" ? args.query.trim() : "";
  const rawUrl = typeof args.url === "string" ? args.url.trim() : "";
  const host = extractUrlHost(rawUrl);
  const title = typeof args.title === "string" ? args.title.trim() : "";
  const description = typeof args.description === "string" ? args.description.trim() : "";
  const subagentType = typeof args.subagent_type === "string" ? args.subagent_type.trim() : "";
  const subagentLabel =
    subagentType === "explore"
      ? "代码探索"
      : subagentType === "plan"
        ? "方案规划"
        : subagentType === "code-reviewer"
          ? "代码审查"
          : subagentType === "general-purpose"
            ? "通用子代理"
            : description || "";
  return {
    rawFilePath,
    fileTarget,
    patternTarget,
    cmd,
    query,
    rawUrl,
    host,
    title,
    description,
    subTarget: description || subagentLabel
  };
}

function formatSuperagentToolAction(toolName: string, active: boolean): string | null {
  switch (toolName) {
    case "sa_read":
      return active ? "正在查看上下文" : "查看了上下文";
    case "sa_route":
      return active ? "正在分派处理" : "分派了处理";
    case "sa_reply":
      return active ? "正在整理回复" : "整理了回复";
    case "sa_ticket_note":
      return active ? "正在记录任务备注" : "记录了任务备注";
    case "sa_ticket_request_status":
      return active ? "正在查询任务进度" : "查询了任务进度";
    case "sa_thread_unsubscribe":
    case "sa_thread_unrelated":
    case "sa_thread_follow":
      return active ? "正在同步话题状态" : "同步了话题状态";
    case "sa_routine_schedule":
      return active ? "正在安排定时任务" : "安排了定时任务";
    case "sa_routine_cancel":
      return active ? "正在取消定时任务" : "取消了定时任务";
    case "sa_memory_update":
      return active ? "正在更新长期记忆" : "更新了长期记忆";
    case "sa_ack":
      return active ? "正在发送确认" : "发送了确认";
    case "sa_report":
      return active ? "正在汇总结果" : "汇总了结果";
    case "sa_handback":
      return active ? "正在转交处理" : "转交了处理";
    case "bg_start":
    case "bg_stop":
    case "bg_list":
    case "bg_output":
    case "bg_subagent":
      return null;
    default:
      return null;
  }
}

/**
 * 将底层工具名称与参数映射为紧凑单行中文动态描述（如「正在读取 src/App.tsx」「执行了命令 pnpm test」），
 * 绝不暴露底层内部工具名。
 *
 * @author ding.shichen
 */
export function formatToolSingleLineAction(tc: UiToolCallRecord, active: boolean): string {
  const { fileTarget, patternTarget, cmd, query, host, title, subTarget } =
    extractToolTargetFields(tc);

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
      const isBg = tc.args?.run_in_background === true;
      if (isBg) {
        return active
          ? cmd
            ? `正在后台启动命令 ${truncateInline(cmd, 32)}`
            : "正在后台启动命令"
          : cmd
            ? `后台启动了命令 ${truncateInline(cmd, 32)}`
            : "后台启动了命令";
      }
      return active
        ? cmd
          ? `正在执行命令 ${truncateInline(cmd, 36)}`
          : "正在执行命令"
        : cmd
          ? `执行了命令 ${truncateInline(cmd, 36)}`
          : "执行了命令";
    }
    case "run_skill_script": {
      const skillId = typeof tc.args?.skill_id === "string" ? tc.args.skill_id.trim() : "";
      const scriptPath = typeof tc.args?.script_path === "string" ? tc.args.script_path.trim() : "";
      const target = [skillId, scriptPath].filter(Boolean).join("/");
      const isBg = tc.args?.run_in_background === true;
      if (isBg) {
        return active
          ? target
            ? `正在后台运行技能脚本 ${truncateInline(target, 32)}`
            : "正在后台运行技能脚本"
          : target
            ? `后台启动了技能脚本 ${truncateInline(target, 32)}`
            : "后台启动了技能脚本";
      }
      return active
        ? target
          ? `正在运行技能脚本 ${truncateInline(target, 36)}`
          : "正在运行技能脚本"
        : target
          ? `运行了技能脚本 ${truncateInline(target, 36)}`
          : "运行了技能脚本";
    }
    case "bg_subagent": {
      const bgLabel =
        typeof tc.args?.description === "string" ? tc.args.description.trim() : "";
      return active
        ? bgLabel
          ? `正在启动后台子代理：${truncateInline(bgLabel, 28)}`
          : "正在启动后台子代理"
        : bgLabel
          ? `启动了后台子代理：${truncateInline(bgLabel, 28)}`
          : "启动了后台子代理";
    }
    case "bg_output":
      return active ? "正在查看后台任务输出" : "查看了后台任务输出";
    case "bg_stop":
      return active ? "正在停止后台任务" : "停止了后台任务";
    case "bg_list":
      return active ? "正在查看后台任务列表" : "查看了后台任务列表";
    case "bg_start":
      return active ? "正在启动后台任务" : "启动了后台任务";
    case "web_search":
      return active
        ? query
          ? `正在搜索网页 "${truncateInline(query, 28)}"`
          : "正在搜索网页"
        : query
          ? `搜索了网页 "${truncateInline(query, 28)}"`
          : "搜索了网页";
    case "web_fetch":
      return active
        ? host
          ? `正在抓取网页 ${host}`
          : "正在抓取网页"
        : host
          ? `抓取了网页 ${host}`
          : "抓取了网页";
    case "write_todos":
      return active ? "正在更新执行计划" : "更新了执行计划";
    case "exit_plan_mode":
      return active
        ? title
          ? `正在提交实施计划：${truncateInline(title, 28)}`
          : "正在提交实施计划"
        : title
          ? `提交了实施计划：${truncateInline(title, 28)}`
          : "提交了实施计划";
    case "request_clarification":
      return active ? "正在请求需求澄清" : "已完成需求澄清";
    case "browser_request_takeover":
      return active ? "等待人工接管" : "已完成人工接管";
    case "browser_navigate":
      return active
        ? host
          ? `正在访问网页 ${host}`
          : "正在访问网页"
        : host
          ? `访问了网页 ${host}`
          : "访问了网页";
    case "browser_click":
      return active ? "正在点击网页元素" : "点击了网页元素";
    case "browser_type":
      return active ? "正在输入网页内容" : "输入了网页内容";
    case "browser_snapshot":
      return active ? "正在查看网页画面" : "查看了网页画面";
    case "emit_artifact":
      return active
        ? title
          ? `正在生成产物「${truncateInline(title, 24)}」`
          : "正在生成产物"
        : title
          ? `生成了产物「${truncateInline(title, 24)}」`
          : "生成了产物";
    case "deliver_file":
      return active
        ? fileTarget
          ? `正在交付文件 ${fileTarget}`
          : "正在交付文件"
        : fileTarget
          ? `交付了文件 ${fileTarget}`
          : "交付了文件";
    case "task":
      return active
        ? subTarget
          ? `正在运行子任务 · ${truncateInline(subTarget, 28)}`
          : "正在运行子任务"
        : subTarget
          ? `运行了子任务 · ${truncateInline(subTarget, 28)}`
          : "运行了子任务";
    default: {
      const saLabel = formatSuperagentToolAction(tc.toolName, active);
      if (saLabel) return saLabel;
      if (tc.toolName.startsWith("browser_")) {
        return active ? "正在操作浏览器" : "操作了浏览器";
      }
      if (tc.toolName.includes("__")) {
        const [srv] = tc.toolName.split("__");
        return active ? `正在使用 ${srv || "外部"} 工具` : `使用了 ${srv || "外部"} 工具`;
      }
      return active ? "正在执行步骤" : "执行了步骤";
    }
  }
}

/**
 * 为默认收起的多步骤一行摘要生成简洁可读动作短语（如「读取了 events.ts」「搜索了网页」）。
 *
 * @author ding.shichen
 */
export function formatToolCompactCompletedAction(tc: UiToolCallRecord): string {
  const { fileTarget, host } = extractToolTargetFields(tc);
  switch (tc.toolName) {
    case "read_file":
      return fileTarget ? `读取了 ${fileTarget}` : "读取了文件";
    case "write_file":
      return fileTarget ? `写入了 ${fileTarget}` : "写入了文件";
    case "edit_file":
      return fileTarget ? `编辑了 ${fileTarget}` : "编辑了文件";
    case "delete":
    case "delete_file":
      return fileTarget ? `删除了 ${fileTarget}` : "删除了文件";
    case "ls":
      return "浏览了目录";
    case "glob":
      return "匹配了文件";
    case "grep":
      return "搜索了代码";
    case "execute":
      return tc.args?.run_in_background === true ? "后台启动了命令" : "执行了命令";
    case "run_skill_script":
      return tc.args?.run_in_background === true ? "后台启动了技能脚本" : "运行了技能脚本";
    case "bg_subagent":
      return "启动了后台子代理";
    case "bg_output":
      return "查看了后台任务输出";
    case "bg_stop":
      return "停止了后台任务";
    case "bg_list":
      return "查看了后台任务列表";
    case "bg_start":
      return "启动了后台任务";
    case "web_search":
      return "搜索了网页";
    case "web_fetch":
      return host ? `抓取了 ${host}` : "抓取了网页";
    case "write_todos":
      return "更新了执行计划";
    case "exit_plan_mode":
      return "提交了实施计划";
    case "request_clarification":
      return "已完成需求澄清";
    case "browser_request_takeover":
      return "已完成人工接管";
    case "browser_navigate":
      return host ? `访问了 ${host}` : "访问了网页";
    case "emit_artifact":
      return "生成了产物";
    case "deliver_file":
      return fileTarget ? `交付了 ${fileTarget}` : "交付了文件";
    case "task":
      return "运行了子任务";
    default: {
      const saLabel = formatSuperagentToolAction(tc.toolName, false);
      if (saLabel) return saLabel;
      if (tc.toolName.startsWith("browser_")) return "操作了浏览器";
      if (tc.toolName.includes("__")) {
        const [srv] = tc.toolName.split("__");
        return `使用了 ${srv || "外部"} 工具`;
      }
      return "执行了步骤";
    }
  }
}

/**
 * 将失败态工具调用格式化为无语义矛盾的单行中文摘要（如「写入 xx.txt 失败」「执行命令失败」），
 * 供过程行摘要与工具胶囊标题统一复用。
 *
 * @author ding.shichen
 */
export function formatToolFailedSummary(tc: UiToolCallRecord): string {
  const { fileTarget, patternTarget, host, title, subTarget } = extractToolTargetFields(tc);
  switch (tc.toolName) {
    case "write_file":
      return fileTarget ? `写入 ${fileTarget} 失败` : "写入文件失败";
    case "deliver_file":
      return fileTarget ? `交付 ${fileTarget} 失败` : "交付文件失败";
    case "edit_file":
      return fileTarget ? `编辑 ${fileTarget} 失败` : "编辑文件失败";
    case "read_file":
      return fileTarget ? `读取 ${fileTarget} 失败` : "读取文件失败";
    case "delete":
    case "delete_file":
      return fileTarget ? `删除 ${fileTarget} 失败` : "删除文件失败";
    case "ls":
      return fileTarget ? `浏览目录 ${fileTarget} 失败` : "浏览目录失败";
    case "glob":
      return patternTarget
        ? `匹配文件 ${truncateInline(patternTarget, 30)} 失败`
        : "匹配文件失败";
    case "grep":
      return patternTarget
        ? `搜索代码 "${truncateInline(patternTarget, 28)}" 失败`
        : "搜索代码失败";
    case "execute":
      return tc.args?.run_in_background === true ? "后台启动命令失败" : "执行命令失败";
    case "run_skill_script":
      return tc.args?.run_in_background === true ? "后台启动技能脚本失败" : "运行技能脚本失败";
    case "web_search":
      return "搜索网页失败";
    case "web_fetch":
      return host ? `抓取 ${host} 失败` : "抓取网页失败";
    case "write_todos":
      return "更新执行计划失败";
    case "browser_navigate":
      return host ? `访问 ${host} 失败` : "访问网页失败";
    case "exit_plan_mode":
      return "提交实施计划失败";
    case "emit_artifact":
      return title ? `生成产物「${truncateInline(title, 24)}」失败` : "生成产物失败";
    case "task":
      return subTarget ? `运行子任务 · ${truncateInline(subTarget, 28)} 失败` : "运行子任务失败";
    default:
      if (tc.toolName.startsWith("browser_")) return "操作浏览器失败";
      if (tc.toolName.includes("__")) {
        const [srv] = tc.toolName.split("__");
        return `${srv || "外部"} 工具执行失败`;
      }
      return "步骤执行失败";
  }
}

function formatToolPendingSummary(tc: UiToolCallRecord): string {
  const { fileTarget, host } = extractToolTargetFields(tc);
  switch (tc.toolName) {
    case "write_file":
      return fileTarget ? `写入 ${fileTarget}` : "写入文件";
    case "edit_file":
      return fileTarget ? `编辑 ${fileTarget}` : "编辑文件";
    case "read_file":
      return fileTarget ? `读取 ${fileTarget}` : "读取文件";
    case "delete":
    case "delete_file":
      return fileTarget ? `删除 ${fileTarget}` : "删除文件";
    case "execute":
      return "执行命令";
    case "run_skill_script":
      return "运行技能脚本";
    case "web_fetch":
      return host ? `抓取 ${host}` : "抓取网页";
    case "browser_navigate":
      return host ? `访问 ${host}` : "访问网页";
    case "exit_plan_mode":
      return "提交实施计划";
    default:
      if (tc.toolName.startsWith("browser_")) return "操作浏览器";
      if (tc.toolName.includes("__")) {
        const [srv] = tc.toolName.split("__");
        return `使用 ${srv || "外部"} 工具`;
      }
      return "执行步骤";
  }
}

function isJsonLikeText(raw: string): boolean {
  const trimmed = raw.trim();
  return (
    (trimmed.startsWith("{") && trimmed.endsWith("}")) ||
    (trimmed.startsWith("[") && trimmed.endsWith("]"))
  );
}

/**
 * 为展开后的单步详情构建人类可读摘要行，避免直接向用户抛出一整块 JSON 参数与原始响应。
 *
 * @author ding.shichen
 */
export function buildToolReadableDetailLines(
  tc: UiToolCallRecord,
  isAwaitingInput: boolean,
  isRunning: boolean,
  isFailedOverride?: boolean
): Array<{ label: string; value: string }> {
  const isFailed =
    !isRunning &&
    !isAwaitingInput &&
    (isFailedOverride ?? isUiToolCallFailed(tc, isAwaitingInput));
  const { rawFilePath, patternTarget, cmd, query, rawUrl, title, description } =
    extractToolTargetFields(tc);
  const args = tc.args ?? {};
  const lines: Array<{ label: string; value: string }> = [];

  if (rawFilePath) {
    lines.push({ label: tc.toolName === "ls" ? "目录" : "文件", value: rawFilePath });
  }
  if (patternTarget) {
    lines.push({ label: tc.toolName === "glob" ? "匹配规则" : "搜索词", value: patternTarget });
  }
  if (cmd) {
    lines.push({ label: "命令", value: cmd });
  }
  if (query) {
    lines.push({ label: "搜索词", value: query });
  }
  if (rawUrl) {
    lines.push({ label: "网址", value: rawUrl });
  }
  if (title) {
    lines.push({ label: "标题", value: title });
  }
  if (description) {
    lines.push({ label: "任务说明", value: description });
  }
  if (tc.toolName === "write_todos" && Array.isArray(args.todos)) {
    const count = args.todos.length;
    lines.push({ label: "计划项", value: `共 ${count} 项待办` });
  }
  if (tc.toolName === "request_clarification") {
    lines.push({
      label: "状态",
      value: isAwaitingInput
        ? "等待你的确认"
        : isRunning
          ? "正在等待确认"
          : isFailed
            ? "执行失败"
            : "已提交确认"
    });
  } else if (tc.toolName === "browser_request_takeover") {
    lines.push({
      label: "状态",
      value: isAwaitingInput
        ? "等待人工接管"
        : isRunning
          ? "接管处理中"
          : isFailed
            ? "执行失败"
            : "已完成接管"
    });
  }

  const trimmedResult = typeof tc.result === "string" ? tc.result.trim() : "";
  if (!isFailed && trimmedResult) {
    if (!isJsonLikeText(trimmedResult)) {
      lines.push({ label: "结果", value: truncateInline(trimmedResult, 180) });
    } else if (lines.length === 0) {
      lines.push({ label: "状态", value: "已返回结构化结果" });
    }
  }

  if (lines.length === 0) {
    if (isFailed) {
      // 错误详情由下方 tool-call-error-output 唯一承载；仅在无错误正文时兜底展示失败状态
      if (!trimmedResult) {
        lines.push({ label: "状态", value: "执行失败" });
      }
    } else {
      lines.push({
        label: "状态",
        value: isAwaitingInput ? "等待你操作" : isRunning ? "执行中" : "已完成"
      });
    }
  }

  return lines;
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

function summarizeCompletedTools(toolCalls: UiToolCallRecord[]): string {
  if (toolCalls.length === 1) {
    return formatToolSingleLineAction(toolCalls[0]!, false);
  }
  const unique: string[] = [];
  for (const tc of toolCalls) {
    const phrase = formatToolCompactCompletedAction(tc);
    if (!unique.includes(phrase)) {
      unique.push(phrase);
    }
  }
  if (unique.length <= 3) {
    return unique.join(" · ");
  }
  return `${unique.slice(0, 3).join(" · ")} 等`;
}

/**
 * 轻量低对比单行过程组件：
 * - 工作台普通对话与 Bot / 群聊即时通讯共享同一套展示逻辑；
 * - 默认呈现一行无边框、低对比度的可读动作摘要（如「读取了 events.ts · 搜索了网页」），绝不暴露内部工具名或计数条；
 * - 失败与待人工确认在单行本身即可感知并可点开展开，不在默认态堆叠边框卡片。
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
  allowSummaryHide = true,
  traceRun,
  onOpenTrace,
  renderToolCapsule
}) => {
  const density = useHarnessStore((s) => s.viewDensity);
  const effectiveDensity = allowSummaryHide ? density : "normal";
  const pendingSearchToolCallId = useHarnessStore((s) => s.pendingSearchTarget?.toolCallId);
  const visibleToolCalls = useMemo(
    () => filterActivityBarToolCalls(toolCalls, effectiveDensity, isAwaitingMessage),
    [effectiveDensity, isAwaitingMessage, toolCalls]
  );
  const matchesSearchTarget = Boolean(
    pendingSearchToolCallId &&
      visibleToolCalls.some((tc) => tc.toolCallId === pendingSearchToolCallId)
  );
  const [expanded, setExpanded] = useState(
    () => effectiveDensity === "verbose" || matchesSearchTarget
  );
  const prevDensityRef = useRef(effectiveDensity);

  // 仅在切入或切出 verbose 密度时同步默认展开/收起状态，保留 normal/summary 间的用户手动展开态；verbose 下允许用户随时点击收起
  useEffect(() => {
    const prevDensity = prevDensityRef.current;
    if (prevDensity !== effectiveDensity) {
      prevDensityRef.current = effectiveDensity;
      if (effectiveDensity === "verbose") {
        setExpanded(true);
      } else if (prevDensity === "verbose") {
        setExpanded(matchesSearchTarget);
      }
    }
  }, [effectiveDensity, matchesSearchTarget]);

  // 全文检索定位到本分段内的工具调用时自动展开抽屉，确保滚动定位命中 DOM 节点
  useEffect(() => {
    if (matchesSearchTarget) {
      setExpanded(true);
    }
  }, [matchesSearchTarget]);

  const surfacedToolCalls = useMemo(
    () =>
      visibleToolCalls.filter((tc) => {
        const isAwaiting = isAwaitingMessage && tc.status === "running";
        return isAwaiting || isUiToolCallFailed(tc, isAwaiting);
      }),
    [isAwaitingMessage, visibleToolCalls]
  );

  const activeRunningTool = useMemo(() => {
    for (let i = visibleToolCalls.length - 1; i >= 0; i -= 1) {
      if (visibleToolCalls[i]!.status === "running") {
        return visibleToolCalls[i]!;
      }
    }
    return null;
  }, [visibleToolCalls]);

  const { succeededToolCalls, trailingFailedToolCalls } = useMemo(() => {
    const succeeded: UiToolCallRecord[] = [];
    for (const tc of visibleToolCalls) {
      const isAwaiting = isAwaitingMessage && tc.status === "running";
      if (tc.status !== "running" && !isUiToolCallFailed(tc, isAwaiting)) {
        succeeded.push(tc);
      }
    }

    // 仅当当前没有运行中步骤且末尾停在失败态时，才将整段摘要标为失败 (#483)
    const trailingFailed: UiToolCallRecord[] = [];
    if (!activeRunningTool) {
      for (let i = visibleToolCalls.length - 1; i >= 0; i -= 1) {
        const tc = visibleToolCalls[i]!;
        const isAwaiting = isAwaitingMessage && tc.status === "running";
        if (isUiToolCallFailed(tc, isAwaiting)) {
          trailingFailed.unshift(tc);
        } else {
          break;
        }
      }
    }

    return {
      succeededToolCalls: succeeded,
      trailingFailedToolCalls: trailingFailed
    };
  }, [activeRunningTool, isAwaitingMessage, visibleToolCalls]);

  const isTerminalError = trailingFailedToolCalls.length > 0;

  const isAwaitingBar = Boolean(isAwaitingMessage && activeRunningTool);
  const isLive = Boolean((isSegmentActive || activeRunningTool) && !isAwaitingBar);
  const hasDetails = reasoning.trim().length > 0 || visibleToolCalls.length > 0;
  const isExpanded = expanded;
  const pendingInterruptKind = pendingInterrupt?.kind;
  const pendingInterruptReason =
    pendingInterrupt?.kind === "takeover" ? pendingInterrupt.reason : undefined;

  const hasInlineTrace = Boolean(traceRun && onOpenTrace);

  const statusText = useMemo(() => {
    const formatTerminalErrorSummary = () => {
      const lastFailed = trailingFailedToolCalls[trailingFailedToolCalls.length - 1]!;
      return trailingFailedToolCalls.length === 1
        ? formatToolFailedSummary(lastFailed)
        : `${formatToolFailedSummary(lastFailed)} 等 ${trailingFailedToolCalls.length} 项异常`;
    };

    if (activeRunningTool) {
      if (isAwaitingMessage) {
        if (pendingInterruptKind === "approval") {
          if (pendingInterrupt?.kind === "approval" && pendingInterrupt.approvalKind === "plan") {
            return "等待确认实施计划";
          }
          return `等待审批 · ${formatToolPendingSummary(activeRunningTool)}`;
        }
        if (pendingInterruptKind === "clarification") {
          return "等待需求澄清确认";
        }
        if (pendingInterruptKind === "takeover" && pendingInterruptReason) {
          return `等待人工接管 · ${formatTakeoverReasonLabel(pendingInterruptReason)}`;
        }
        return `等待确认 · ${formatToolPendingSummary(activeRunningTool)}`;
      }
      return formatToolSingleLineAction(activeRunningTool, true);
    }

    if (isSegmentActive) {
      if (visibleToolCalls.length > 0) {
        return isTerminalError
          ? formatTerminalErrorSummary()
          : summarizeCompletedTools(succeededToolCalls);
      }
      const thinkingLine = extractLatestThinkingPreview(reasoning);
      if (thinkingLine) {
        return `正在思考 · ${thinkingLine}`;
      }
      return "正在思考…";
    }

    if (isTerminalError) {
      return formatTerminalErrorSummary();
    }

    if (succeededToolCalls.length > 0) {
      return summarizeCompletedTools(succeededToolCalls);
    }

    if (reasoning.trim().length > 0) {
      if (hasInlineTrace) {
        return "已思考";
      }
      const durationLabel = formatSegmentDuration(startedAt, completedAt);
      return `已思考${durationLabel ? ` ${durationLabel}` : ""}`;
    }

    return "处理完成";
  }, [
    activeRunningTool,
    completedAt,
    hasInlineTrace,
    isAwaitingMessage,
    isSegmentActive,
    isTerminalError,
    pendingInterruptKind,
    pendingInterruptReason,
    reasoning,
    startedAt,
    succeededToolCalls,
    visibleToolCalls.length,
    trailingFailedToolCalls
  ]);

  if (
    !isAgentActivityBarVisible({
      toolCalls,
      reasoning,
      isAwaitingMessage,
      viewDensity: density,
      allowSummaryHide
    })
  ) {
    return null;
  }

  const displayedTools = effectiveDensity === "summary" ? surfacedToolCalls : visibleToolCalls;
  const displayedDetails =
    effectiveDensity === "summary"
      ? displayedTools.length > 0
      : hasDetails;

  return (
    <div
      className="my-1"
      data-testid="agent-activity-bar"
      data-activity-segment-id={segmentId}
      data-activity-state={isAwaitingBar ? "awaiting" : isLive ? "running" : "complete"}
      data-activity-error={isTerminalError ? "true" : undefined}
    >
      <div className="flex max-w-full items-center gap-2 py-0.5 text-xs">
        <button
          type="button"
          data-testid="agent-activity-toggle"
          disabled={!displayedDetails}
          aria-expanded={displayedDetails ? isExpanded : undefined}
          aria-label={
            displayedDetails
              ? isExpanded
                ? `收起执行过程：${statusText}`
                : `展开执行过程：${statusText}`
              : statusText
          }
          onClick={() => {
            if (displayedDetails) {
              setExpanded((prev) => !prev);
            }
          }}
          className={`inline-flex min-w-0 max-w-full items-center gap-1.5 text-left text-xs transition-colors ${
            isTerminalError
              ? "text-diff-del-fg hover:opacity-85"
              : isAwaitingBar
                ? "text-accent hover:opacity-85"
                : isLive
                  ? "text-fg-secondary"
                  : "text-fg-muted hover:text-fg-secondary"
          } ${displayedDetails ? "cursor-pointer" : "cursor-default"}`}
        >
          {isAwaitingBar ? (
            <Clock className="h-3.5 w-3.5 shrink-0 text-accent" aria-hidden="true" />
          ) : isLive ? (
            <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-fg-muted" aria-hidden="true" />
          ) : isTerminalError ? (
            <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-diff-del-fg" aria-hidden="true" />
          ) : null}

          <span data-testid="agent-activity-label" className="min-w-0 truncate">
            {statusText}
          </span>

          {displayedDetails && (
            <span className="shrink-0 opacity-65" aria-hidden="true">
              {isExpanded ? (
                <ChevronDown className="h-3 w-3" />
              ) : (
                <ChevronRight className="h-3 w-3" />
              )}
            </span>
          )}
        </button>

        {traceRun && onOpenTrace && (
          <InlineTraceDurationButton key={traceRun.runId} run={traceRun} onOpen={onOpenTrace} />
        )}
      </div>

      {isExpanded && displayedDetails && (
        <div
          data-testid="agent-activity-drawer"
          className="slim-scroll mt-1 max-h-72 space-y-1 overflow-y-auto border-l border-subtle pl-3 text-xs"
        >
          {effectiveDensity !== "summary" && reasoning.trim().length > 0 && (
            <AgentReasoningContent reasoning={reasoning} />
          )}
          {displayedTools.length > 0 && (
            <div className="space-y-0.5">
              {displayedTools.map((tc) => renderToolCapsule(tc))}
            </div>
          )}
        </div>
      )}
    </div>
  );
};
