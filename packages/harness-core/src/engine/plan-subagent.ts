/**
 * 规划模式（`plan`）专用只读 Plan 子代理构造器与强防线中间件：
 * 1) 将写计划前的多轮仓库调研（`ls` / `glob` / `grep` / `read_file`）隔离在独立上下文；
 * 2) 仅在 `permissionMode === "plan"` 时对主代理可见并允许派发，非规划模式强制拦截；
 * 3) 通过工具白名单、`wrapModelCall` 工具裁剪、`wrapToolCall` 越权拒绝与 `interruptOn` 过滤多层封堵写/删/执行/浏览器/Web/MCP 工具（即使 `/plans/**` 也不允许该子代理写入）；
 * 4) 对主代理 `task(plan)` 回报进行长度与空/失败消息收敛，仅交回面向写计划的结论性信息。
 *
 * @author ding.shichen
 */
import {
  ToolMessage,
  type BaseMessage
} from "@langchain/core/messages";
import { Command, isCommand, isGraphBubbleUp, isGraphInterrupt } from "@langchain/langgraph";
import type { BackendProtocolV2, SubAgent } from "deepagents/browser";
import { createMiddleware, type InterruptOnConfig } from "langchain";
import {
  PLAN_READ_ONLY_TOOL_NAMES,
  resolveToolPermissionDecision,
  type PermissionMode,
  type ToolPermissionRules
} from "@tracking-harness/protocol";
import {
  createEnhancedFilesystemMiddleware,
  FileReadStateTracker
} from "../middleware/enhanced-filesystem.js";
import { appendTransientNoteToTailMessage } from "../middleware/prompt-caching.js";
import { extractTextContent } from "../utils/tokens.js";

/** 规划模式专用调研子代理的固定名称。 */
export const PLAN_SUBAGENT_NAME = "plan" as const;
/** plan 子代理允许的只读工具；计划文件也必须由主代理来写。 */
export const PLAN_ALLOWED_TOOL_NAMES = PLAN_READ_ONLY_TOOL_NAMES;
/** 供守卫快速判断工具是否属于 plan 白名单。 */
export const PLAN_ALLOWED_TOOL_SET = new Set<string>(PLAN_ALLOWED_TOOL_NAMES);
/** 一次规划调研最多调用工具的次数。 */
export const PLAN_MAX_TOOL_CALLS = 30;
/** 交回主代理的规划调研结论最长字符数。 */
export const MAX_PLAN_REPORT_CHARS = 12_000;

/** 给主代理看的 plan 使用说明：只在规划模式做调研，不负责落笔写计划。 */
export const PLAN_SUBAGENT_DESCRIPTION = [
  "Read-only planning research subagent available ONLY in `plan` mode with access strictly limited to `ls`, `read_file`, `glob`, and `grep` (cannot write, edit, delete, execute commands, or access browser/web/MCP tools — even `/plans/**` cannot be written by `plan`).",
  "Use `plan` whenever you are in planning mode and need to inspect the codebase and gather evidence before writing a plan (reserve `explore` for general codebase exploration; use `plan` for plan-oriented research).",
  "Writing or updating plan files under `/plans/**` must always be done by the main agent after reviewing `plan`'s concise findings (relevant file paths, constraints, suggested change scope, and brief evidence).",
  "Do NOT use `plan` to write plan files, edit business code, or execute shell commands."
].join(" ");

/** 规划模式下追加给主代理的工作流提醒，区分调研、写计划和退出规划。 */
export const PLAN_MODE_SUBAGENT_GUIDANCE = [
  "[Plan Mode Research Workflow]",
  "- You are currently in planning (`plan`) mode: business code modifications, browser interactions, and external mutating MCP tools are blocked; file writes are strictly restricted to `/plans/**` (a session-scoped virtual plan directory stored outside the user's workspace) and `execute` requires explicit user approval.",
  "- Before authoring or revising a plan, when you need to understand the repository or collect design evidence, dispatch the read-only `plan` subagent via `task` (`subagent_type: \"plan\"`) so multi-step `ls`/`glob`/`grep`/`read_file` searches stay isolated in its own context and return concise, plan-ready conclusions.",
  "- Distinguish subagents clearly: use `explore` for general codebase exploration, use `plan` for research supporting a plan, keep authoring/updating `/plans/**` plan files in the main agent (never delegate writing plans to `plan`), and do NOT use `plan` when you need to edit business code or run shell commands.",
  "- Once your implementation plan is ready (optionally saved under `/plans/<name>.md`), call `exit_plan_mode` with a clear `title`, `summary`, and optional `plan_file_path` to present the plan for explicit user approval. Wait for approval to automatically transition into an execution mode before modifying workspace files."
].join("\n");

/** plan 子代理自己的系统提示：收集写计划所需证据，不改任何文件。 */
export const PLAN_SUBAGENT_SYSTEM_PROMPT = `You are a strictly read-only planning research subagent operating in an isolated context.

Rules:
- Allowed tools ONLY: \`ls\`, \`read_file\`, \`glob\`, and \`grep\`. Even though the main session in plan mode can write under \`/plans/**\`, you are strictly read-only and must NEVER attempt to write, edit, delete any file (including \`/plans/**\`), execute shell commands, or invoke browser, web, or MCP tools.
- All paths are virtual paths rooted at \`/\` (the workspace root, e.g. \`/\` or \`/src\`) or \`/skills/<skill_id>/...\` for read-only enabled skills — never \`/workspace\` or host/sandbox physical disk paths (such as \`/data/skills/...\`).
- Research efficiently: start with \`glob\`, \`ls\`, or \`grep\` (prefer \`output_mode: "files_with_matches"\` or narrow \`path\`/\`glob\` filters) to locate targets, then inspect key sections with \`read_file\` using \`offset\`/\`limit\`.
- Keep raw search listings and full file bodies inside your own context. Return ONLY a concise, plan-oriented conclusion for the main agent containing:
  1. Relevant file paths & key symbols (with line numbers where helpful)
  2. Existing constraints, dependencies, and architectural boundaries
  3. Suggested scope of changes, verification points, and brief factual evidence
  4. Risks or open questions to address in the plan
- Never dump large raw grep outputs or entire file contents verbatim back to the main conversation.
- If research fails or no relevant target can be found, return a brief Chinese reason starting with \`调研失败：\`.`;

/** 规划调研守卫额外遵守的权限规则、组织禁用工具与显式技能白名单。 */
export interface PlanReadOnlyGuardOptions {
  rules?: Partial<ToolPermissionRules> | null;
  orgDeniedTools?: readonly string[] | null;
  skillAllowedTools?: readonly string[] | null;
  activeSkillName?: string | null;
}

/** 组装 plan 子代理所需的文件系统后端、中断配置、可选附加路径说明和附加中间件。 */
export interface CreatePlanSubagentOptions extends PlanReadOnlyGuardOptions {
  backend: BackendProtocolV2;
  interruptOn?: Record<string, boolean | InterruptOnConfig>;
  extraMiddleware?: SubAgent["middleware"];
  extraSystemPromptSection?: string;
}

const PLAN_FAILURE_PATTERNS: ReadonlyArray<{ keywords: readonly string[]; message: string }> = [
  {
    keywords: ["timeout", "timed out"],
    message: "调研失败：子代理请求超时，请缩小目标目录或关键字范围重试。"
  },
  {
    keywords: ["rate limit", "429", "quota"],
    message: "调研失败：模型配额或请求频率受限，请稍后重试。"
  },
  {
    keywords: [
      "overloaded",
      "529",
      "503",
      "502",
      "504",
      "service unavailable",
      "temporarily unavailable",
      "server_error",
      "bad gateway",
      "gateway timeout",
      "high demand",
      "try again later",
      "capacity",
      "busy"
    ],
    message: "调研失败：模型服务当前过载或暂不可用，请稍后重试。"
  },
  {
    keywords: ["unauthorized", "401", "api key"],
    message: "调研失败：模型凭据无效或鉴权失败，请检查模型配置。"
  },
  {
    keywords: ["recursion", "tool call limit"],
    message: "调研失败：调研步数超出上限，请限定更具体的子目录或关注点重试。"
  },
  {
    keywords: ["network", "fetch failed", "econn"],
    message: "调研失败：模型服务连接失败，请检查网络或网关状态。"
  }
];

function truncateReason(text: string): string {
  return text.length > 120 ? `${text.slice(0, 117)}...` : text;
}

/**
 * 将 `plan` 运行期异常规范化为简短中文失败原因，避免堆栈或原始英文异常渗入主会话。
 *
 * @author ding.shichen
 */
export function formatPlanFailureReason(error: unknown): string {
  const raw = (error instanceof Error ? error.message : String(error ?? "")).replace(/\s+/g, " ").trim();
  if (!raw) {
    return "调研失败：子代理执行异常，请重试或缩小调研范围。";
  }
  if (raw.startsWith("调研失败：")) {
    return truncateReason(raw);
  }
  const lower = raw.toLowerCase();
  const matched = PLAN_FAILURE_PATTERNS.find((item) =>
    item.keywords.some((kw) => lower.includes(kw))
  );
  if (matched) {
    return matched.message;
  }
  if (/[\u4e00-\u9fff]/.test(raw)) {
    return truncateReason(`调研失败：${raw}`);
  }
  return "调研失败：子代理执行出错，请缩小调研范围后重试。";
}

/**
 * 清洗 `plan` 交回主代理的最终调研结论文本：
 * 拦截空响应或 Deep Agents 默认英文占位文本，并对超长报告实施尾部截断保护。
 *
 * @author ding.shichen
 */
export function sanitizePlanReportText(raw: string): { content: string; isError: boolean } {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.toLowerCase() === "task completed") {
    return {
      content: "调研失败：子代理未返回有效调研结论。",
      isError: true
    };
  }
  if (trimmed.length > MAX_PLAN_REPORT_CHARS) {
    return {
      content: `${trimmed.slice(0, MAX_PLAN_REPORT_CHARS)}\n\n[调研结论过长已截断，仅保留前段关键发现]`,
      isError: false
    };
  }
  return {
    content: trimmed,
    isError: false
  };
}

function getToolName(toolObj: unknown): string | null {
  if (typeof toolObj === "object" && toolObj !== null && "name" in toolObj) {
    const name = (toolObj as { name?: unknown }).name;
    return typeof name === "string" ? name : null;
  }
  return null;
}

function isPlanToolPermitted(
  toolName: string,
  options: PlanReadOnlyGuardOptions
): { allowed: boolean; reason?: string } {
  if (!PLAN_ALLOWED_TOOL_SET.has(toolName)) {
    return {
      allowed: false,
      reason: `调研失败：plan 子代理为只读模式，禁止调用工具「${toolName}」，仅可使用 ls、read_file、glob、grep，且不得写入计划文件或修改工作区。`
    };
  }
  const decision = resolveToolPermissionDecision(
    toolName,
    "auto",
    options.rules,
    options.orgDeniedTools,
    options.skillAllowedTools
  );
  if (decision.decision === "deny") {
    return {
      allowed: false,
      reason:
        decision.source === "organization"
          ? `调研失败：工具「${toolName}」已被组织安全策略禁用。`
          : decision.source === "skill-allowed-tools"
            ? `调研失败：当前技能「${options.activeSkillName ?? "已选技能"}」未授权调用工具「${toolName}」。`
            : `调研失败：工具「${toolName}」已被工具权限黑名单禁用。`
    };
  }
  return { allowed: true };
}

function countToolMessages(messages: readonly BaseMessage[] | undefined): number {
  if (!messages || messages.length === 0) {
    return 0;
  }
  let count = 0;
  for (const msg of messages) {
    if (ToolMessage.isInstance(msg)) {
      count += 1;
    }
  }
  return count;
}

const PLAN_LOW_BUDGET_WARNING_THRESHOLD = 3;

/**
 * 构建 `plan` 子代理内部只读强防线中间件：
 * - 在 `wrapModelCall` 层剔除一切非白名单工具（含写计划文件工具）及被组织/用户禁用的只读工具，并在到达步数预算时强制收敛结论；
 * - 严禁向 `systemMessage` 写入每步递减的剩余次数以保障多轮前缀缓存命中，仅在低预算/耗尽时通过尾消息瞬态提示；
 * - 在 `wrapToolCall` 层对任何越权、禁用或超预算工具调用直接返回简短中文错误消息。
 *
 * @author ding.shichen
 */
export function createPlanReadOnlyGuardMiddleware(options: PlanReadOnlyGuardOptions = {}) {
  return createMiddleware({
    name: "PlanReadOnlyGuardMiddleware",
    wrapModelCall: (request, handler) => {
      const toolCallCount = countToolMessages(request.messages);
      const remaining = Math.max(0, PLAN_MAX_TOOL_CALLS - toolCallCount);

      if (remaining === 0) {
        return handler({
          ...request,
          tools: [],
          messages: appendTransientNoteToTailMessage(
            request.messages,
            `[Planning research budget reached (${toolCallCount}/${PLAN_MAX_TOOL_CALLS})] Stop calling tools now and return your concise, plan-ready synthesis based on verified findings.`
          )
        });
      }

      const filteredTools = request.tools?.filter((toolObj) => {
        const name = getToolName(toolObj);
        if (!name) return false;
        return isPlanToolPermitted(name, options).allowed;
      });

      if (remaining <= PLAN_LOW_BUDGET_WARNING_THRESHOLD && toolCallCount > 0) {
        return handler({
          ...request,
          tools: filteredTools,
          messages: appendTransientNoteToTailMessage(
            request.messages,
            `[Planning research budget low: ${remaining}/${PLAN_MAX_TOOL_CALLS} read-only tool call(s) remaining. Wrap up research soon and prepare your concise synthesis.]`
          )
        });
      }

      return handler({
        ...request,
        tools: filteredTools
      });
    },
    wrapToolCall: async (request, handler) => {
      const toolName = request.toolCall.name;
      const check = isPlanToolPermitted(toolName, options);
      if (!check.allowed) {
        return new ToolMessage({
          tool_call_id: request.toolCall.id ?? "",
          name: toolName,
          status: "error",
          content:
            check.reason ??
            `调研失败：plan 子代理为只读模式，禁止调用工具「${toolName}」。`
        });
      }

      const stateMessages = (request.state as { messages?: readonly BaseMessage[] } | undefined)?.messages;
      const toolCallCount = countToolMessages(stateMessages);
      if (toolCallCount >= PLAN_MAX_TOOL_CALLS) {
        return new ToolMessage({
          tool_call_id: request.toolCall.id ?? "",
          name: toolName,
          status: "error",
          content: `调研失败：已达到规划调研的只读步数上限（${PLAN_MAX_TOOL_CALLS}），请直接汇总已查明的结论返回。`
        });
      }

      return handler(request);
    }
  });
}

function sanitizeToolMessageForPlanTask(msg: ToolMessage): ToolMessage {
  const rawText = extractTextContent(msg.content);
  const { content, isError } = sanitizePlanReportText(rawText);
  const nextStatus = msg.status === "error" || isError ? "error" : msg.status;
  return new ToolMessage({
    content,
    name: msg.name ?? "task",
    tool_call_id: msg.tool_call_id,
    id: msg.id,
    artifact: msg.artifact,
    metadata: msg.metadata,
    additional_kwargs: msg.additional_kwargs,
    response_metadata: msg.response_metadata,
    ...(nextStatus ? { status: nextStatus } : {})
  });
}

/** 主代理派发 plan 时用来读取当前权限模式的配置。 */
export interface PlanTaskGuardOptions {
  permissionMode?: PermissionMode;
  getPermissionMode?: () => PermissionMode;
}

/**
 * 主代理侧针对 `task(subagent_type="plan")` 的权限闸门、结果收敛与异常兜底中间件：
 * 1) 仅当会话处于 `plan` 模式时允许派发，其它模式直接返回简短中文拒绝消息；
 * 2) 确保 `plan` 失败时向主代理交回简短中文原因，且合法结论不超出长度预算或遗留英文占位文本。
 *
 * @author ding.shichen
 */
export function createPlanTaskGuardMiddleware(options: PlanTaskGuardOptions) {
  const resolveMode = (): PermissionMode =>
    options.getPermissionMode?.() ?? options.permissionMode ?? "auto";
  return createMiddleware({
    name: "PlanTaskGuardMiddleware",
    wrapToolCall: async (request, handler) => {
      if (request.toolCall.name !== "task") {
        return handler(request);
      }
      const args = request.toolCall.args as Record<string, unknown> | undefined;
      if (args?.subagent_type !== PLAN_SUBAGENT_NAME) {
        return handler(request);
      }

      if (resolveMode() !== "plan") {
        return new ToolMessage({
          tool_call_id: request.toolCall.id ?? "",
          name: "task",
          status: "error",
          content: "调研失败：当前会话不处于规划模式，无法派发 plan 子代理。"
        });
      }

      try {
        const result = await handler(request);
        if (ToolMessage.isInstance(result)) {
          return sanitizeToolMessageForPlanTask(result);
        }
        if (isCommand(result)) {
          const update = result.update as { messages?: BaseMessage[] } | undefined;
          if (update && Array.isArray(update.messages)) {
            let changed = false;
            const nextMessages = update.messages.map((m) => {
              if (ToolMessage.isInstance(m)) {
                changed = true;
                return sanitizeToolMessageForPlanTask(m);
              }
              return m;
            });
            if (changed) {
              return new Command({
                goto: result.goto,
                graph: result.graph,
                resume: result.resume,
                update: {
                  ...update,
                  messages: nextMessages
                }
              });
            }
          }
        }
        return result;
      } catch (err) {
        if (
          isGraphInterrupt(err) ||
          isGraphBubbleUp(err) ||
          (err instanceof Error && err.name === "AbortError")
        ) {
          throw err;
        }
        return new ToolMessage({
          tool_call_id: request.toolCall.id ?? "",
          name: "task",
          status: "error",
          content: formatPlanFailureReason(err)
        });
      }
    }
  });
}

/**
 * 构建规划模式只读 `plan` 声明式子代理配置：
 * - `tools: []` 阻断主代理 MCP 工具继承；
 * - `permissions: []` 屏蔽规划模式主代理 `/plans/**` 写权限继承，并避免默认文件中间件权限构造异常；
 * - `interruptOn` 仅保留白名单只读工具键并显式传入（空对象 `{}` 也显式覆盖），阻断继承主代理 `execute` 审批策略；
 * - 独立 `FileReadStateTracker` 隔离主代理的先读后改护栏状态。
 *
 * @author ding.shichen
 */
export function createPlanSubagent(options: CreatePlanSubagentOptions): SubAgent {
  const planInterruptOn: Record<string, boolean | InterruptOnConfig> = {};
  if (options.interruptOn) {
    for (const [toolName, config] of Object.entries(options.interruptOn)) {
      if (PLAN_ALLOWED_TOOL_SET.has(toolName)) {
        planInterruptOn[toolName] = config;
      }
    }
  }

  return {
    name: PLAN_SUBAGENT_NAME,
    description: PLAN_SUBAGENT_DESCRIPTION,
    systemPrompt: options.extraSystemPromptSection?.trim()
      ? `${PLAN_SUBAGENT_SYSTEM_PROMPT}\n\n${options.extraSystemPromptSection.trim()}`
      : PLAN_SUBAGENT_SYSTEM_PROMPT,
    mode: "isolated",
    tools: [],
    permissions: [],
    interruptOn: planInterruptOn,
    middleware: [
      createEnhancedFilesystemMiddleware({
        backend: options.backend,
        permissions: [],
        tools: [...PLAN_ALLOWED_TOOL_NAMES],
        readTracker: new FileReadStateTracker()
      }),
      createPlanReadOnlyGuardMiddleware({
        rules: options.rules,
        orgDeniedTools: options.orgDeniedTools,
        skillAllowedTools: options.skillAllowedTools,
        activeSkillName: options.activeSkillName
      }),
      ...(options.extraMiddleware ?? [])
    ]
  };
}
