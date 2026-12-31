/**
 * 只读 Explore 子代理构造器与强防线中间件：
 * 1) 将代码库探索的多轮搜索（`ls` / `glob` / `grep`）与阅读（`read_file`）隔离在独立上下文；
 * 2) 从工具白名单、`wrapModelCall` 工具裁剪、`wrapToolCall` 越权拒绝与 `interruptOn` 过滤多层封堵写/删/执行/浏览器/Web/MCP 工具；
 * 3) 对主代理 `task(explore)` 回报进行长度与空/失败消息收敛，避免原始大段内容或英文占位文本直接回流主对话。
 *
 * @author ding.shichen
 */
import {
  AIMessage,
  HumanMessage,
  ToolMessage,
  type BaseMessage
} from "@langchain/core/messages";
import { Command, isCommand, isGraphBubbleUp, isGraphInterrupt } from "@langchain/langgraph";
import type { BackendProtocolV2, SubAgent } from "deepagents/browser";
import { createMiddleware, type InterruptOnConfig } from "langchain";
import {
  EXPLORE_READ_ONLY_TOOL_NAMES,
  resolveToolPermissionDecision,
  type ExploreThoroughness,
  type ToolPermissionRules
} from "@tracking-harness/protocol";
import {
  createEnhancedFilesystemMiddleware,
  FileReadStateTracker
} from "../middleware/enhanced-filesystem.js";
import { appendTransientNoteToTailMessage } from "../middleware/prompt-caching.js";
import { extractTextContent } from "../utils/tokens.js";

/** 只读代码探索子代理的固定名称，主代理通过 `task` 按这个名字派发。 */
export const EXPLORE_SUBAGENT_NAME = "explore" as const;
/** explore 唯一允许使用的工具名，写文件、命令和浏览器都不在其中。 */
export const EXPLORE_ALLOWED_TOOL_NAMES = EXPLORE_READ_ONLY_TOOL_NAMES;
/** 供守卫快速判断工具是否属于 explore 白名单。 */
export const EXPLORE_ALLOWED_TOOL_SET = new Set<string>(EXPLORE_ALLOWED_TOOL_NAMES);
/** 任务没有写明深浅时采用的探索深度。 */
export const DEFAULT_EXPLORE_THOROUGHNESS: ExploreThoroughness = "medium";
/** 三种探索深度各自允许的工具调用次数，防止搜索无限制扩散。 */
export const EXPLORE_MAX_TOOL_CALLS: Record<ExploreThoroughness, number> = {
  quick: 10,
  medium: 24,
  "very thorough": 40
};
/** 交回主对话的探索结论最长字符数，超出部分会被收敛。 */
export const MAX_EXPLORE_REPORT_CHARS = 12_000;

/** 给主代理看的 explore 使用说明：适合找代码，不适合改代码。 */
export const EXPLORE_SUBAGENT_DESCRIPTION = [
  "Read-only codebase exploration subagent with access ONLY to `ls`, `read_file`, `glob`, and `grep` (cannot write, edit, delete, execute commands, or access browser/web/MCP tools).",
  "Use proactively before modifying files whenever you need to understand repository structure, locate implementations/symbols, trace call chains, or search when you are not confident the first query will hit.",
  "Optionally indicate exploration depth in the task prompt (`quick`, `medium` [default], or `very thorough`), and specify what concise conclusion (file paths, key symbols, brief evidence) to return.",
  "Do NOT use `explore` when you need to create/edit files, run shell commands, or execute multi-step implementation — handle those in the main agent or delegate to `general-purpose` (or `code-reviewer` for diff/code review)."
].join(" ");

/** explore 自己的系统提示：只读搜索，并把原始结果留在隔离上下文里。 */
export const EXPLORE_SUBAGENT_SYSTEM_PROMPT = `You are a strictly read-only codebase exploration subagent operating in an isolated context.

Rules:
- Allowed tools ONLY: \`ls\`, \`read_file\`, \`glob\`, and \`grep\`. Never attempt to write, edit, delete files, execute shell commands, or invoke browser, web, or MCP tools regardless of requested thoroughness.
- All paths are virtual paths rooted at \`/\` (the workspace root, e.g. \`/\` or \`/src\`) or \`/skills/<skill_id>/...\` for read-only enabled skills — never \`/workspace\` or host/sandbox physical disk paths (such as \`/data/skills/...\`).
- Explore efficiently: start with \`glob\`, \`ls\`, or \`grep\` (prefer \`output_mode: "files_with_matches"\` or narrow \`path\`/\`glob\` filters) to locate candidates, then inspect key sections with \`read_file\` using \`offset\`/\`limit\`.
- Keep raw search listings and full file contents inside your own context. Return ONLY a concise, structured conclusion to the main session containing:
  1. Direct answer / conclusion
  2. Relevant file paths (with line numbers where helpful)
  3. Key symbols, call flow, or brief factual evidence
- Never dump large raw grep outputs or entire file bodies verbatim back to the main conversation.
- If exploration fails or no relevant target can be found, return a brief Chinese reason starting with \`探索失败：\`.`;

/** 只读守卫额外遵守的权限规则、组织禁用工具和显式选中技能白名单。 */
export interface ExploreReadOnlyGuardOptions {
  rules?: Partial<ToolPermissionRules> | null;
  orgDeniedTools?: readonly string[] | null;
  skillAllowedTools?: readonly string[] | null;
  activeSkillName?: string;
}

/** 组装 explore 子代理所需的文件系统后端、中断配置、可选附加路径说明和附加中间件。 */
export interface CreateExploreSubagentOptions extends ExploreReadOnlyGuardOptions {
  backend: BackendProtocolV2;
  interruptOn?: Record<string, boolean | InterruptOnConfig>;
  extraMiddleware?: SubAgent["middleware"];
  extraSystemPromptSection?: string;
}

function normalizeThoroughnessToken(raw: string): ExploreThoroughness | null {
  const normalized = raw.trim().toLowerCase().replace(/[\s_-]+/g, " ");
  if (normalized === "quick") return "quick";
  if (normalized === "medium") return "medium";
  if (normalized === "very thorough") return "very thorough";
  return null;
}

/**
 * 从主代理下发给 `explore` 的任务提示词中解析可选探索深度（`quick` / `medium` / `very thorough`），默认 `medium`。
 * 避免对普通代码词汇（如 `"quick sort"`）产生误匹配。
 *
 * @author ding.shichen
 */
export function resolveExploreThoroughness(prompt: string): ExploreThoroughness {
  const text = prompt.trim();
  if (!text) return DEFAULT_EXPLORE_THOROUGHNESS;

  const explicitFieldMatch = text.match(
    /(?:^|\n|\s)(?:thoroughness|depth|探索深度)\s*[:=：]\s*(very[\s_-]+thorough|quick|medium)\b/i
  );
  if (explicitFieldMatch?.[1]) {
    const parsed = normalizeThoroughnessToken(explicitFieldMatch[1]);
    if (parsed) return parsed;
  }

  const bracketMatch = text.match(/\[(very[\s_-]+thorough|quick|medium)\]/i);
  if (bracketMatch?.[1]) {
    const parsed = normalizeThoroughnessToken(bracketMatch[1]);
    if (parsed) return parsed;
  }

  if (/\bvery[\s_-]+thorough\b/i.test(text) || /深度探索|彻底探索|全面探索/.test(text)) {
    return "very thorough";
  }
  if (/快速探索|浅层探索/.test(text)) {
    return "quick";
  }

  return DEFAULT_EXPLORE_THOROUGHNESS;
}

/**
 * 将 `explore` 运行期异常规范化为简短中文失败原因，避免堆栈或原始英文异常渗入主会话。
 *
 * @author ding.shichen
 */
export function formatExploreFailureReason(error: unknown): string {
  const raw = (error instanceof Error ? error.message : String(error ?? "")).replace(/\s+/g, " ").trim();
  if (!raw) {
    return "探索失败：子代理执行异常，请重试或缩小探索范围。";
  }
  if (raw.startsWith("探索失败：")) {
    return raw.length > 120 ? `${raw.slice(0, 117)}...` : raw;
  }
  const lower = raw.toLowerCase();
  if (lower.includes("timeout") || lower.includes("timed out")) {
    return "探索失败：子代理请求超时，请缩小目录范围或改用 quick 深度重试。";
  }
  if (lower.includes("rate limit") || lower.includes("429") || lower.includes("quota")) {
    return "探索失败：模型配额或请求频率受限，请稍后重试。";
  }
  if (
    lower.includes("overloaded") ||
    lower.includes("529") ||
    lower.includes("503") ||
    lower.includes("502") ||
    lower.includes("504") ||
    lower.includes("service unavailable") ||
    lower.includes("temporarily unavailable") ||
    lower.includes("server_error") ||
    lower.includes("bad gateway") ||
    lower.includes("gateway timeout") ||
    lower.includes("high demand") ||
    lower.includes("try again later") ||
    lower.includes("capacity") ||
    lower.includes("busy")
  ) {
    return "探索失败：模型服务当前过载或暂不可用，请稍后重试。";
  }
  if (lower.includes("unauthorized") || lower.includes("401") || lower.includes("api key")) {
    return "探索失败：模型凭据无效或鉴权失败，请检查模型配置。";
  }
  if (lower.includes("recursion") || lower.includes("tool call limit")) {
    return "探索失败：探索步数超出上限，请限定更具体的子目录或关键字重试。";
  }
  if (lower.includes("network") || lower.includes("fetch failed") || lower.includes("econn")) {
    return "探索失败：模型服务连接失败，请检查网络或网关状态。";
  }
  if (/[\u4e00-\u9fff]/.test(raw)) {
    const prefix = `探索失败：${raw}`;
    return prefix.length > 120 ? `${prefix.slice(0, 117)}...` : prefix;
  }
  return "探索失败：子代理执行出错，请缩小搜索范围后重试。";
}

/**
 * 清洗 `explore` 交回主代理的最终结论文本：
 * 拦截空响应或 Deep Agents 默认英文占位文本，并对超长报告实施尾部截断保护。
 *
 * @author ding.shichen
 */
export function sanitizeExploreReportText(raw: string): { content: string; isError: boolean } {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.toLowerCase() === "task completed") {
    return {
      content: "探索失败：子代理未返回有效探索结论。",
      isError: true
    };
  }
  if (trimmed.length > MAX_EXPLORE_REPORT_CHARS) {
    return {
      content: `${trimmed.slice(0, MAX_EXPLORE_REPORT_CHARS)}\n\n[探索结论过长已截断，仅保留前段关键发现]`,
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

function isExploreToolPermitted(
  toolName: string,
  options: ExploreReadOnlyGuardOptions
): { allowed: boolean; reason?: string } {
  if (!EXPLORE_ALLOWED_TOOL_SET.has(toolName)) {
    return {
      allowed: false,
      reason: `探索失败：explore 子代理为只读模式，禁止调用工具「${toolName}」，仅可使用 ls、read_file、glob、grep。`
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
          ? `探索失败：工具「${toolName}」已被组织安全策略禁用。`
          : decision.source === "skill-allowed-tools"
            ? `探索失败：当前技能「${options.activeSkillName ?? "已选技能"}」未授权调用工具「${toolName}」。`
            : `探索失败：工具「${toolName}」已被工具权限黑名单禁用。`
    };
  }
  return { allowed: true };
}

function resolveExploreStateMeta(messages: readonly BaseMessage[] | undefined): {
  thoroughness: ExploreThoroughness;
  toolCallCount: number;
} {
  if (!messages || messages.length === 0) {
    return {
      thoroughness: DEFAULT_EXPLORE_THOROUGHNESS,
      toolCallCount: 0
    };
  }
  let promptText = "";
  let toolCallCount = 0;
  for (const msg of messages) {
    if (!promptText && HumanMessage.isInstance(msg)) {
      promptText = extractTextContent(msg.content);
    }
    if (ToolMessage.isInstance(msg)) {
      toolCallCount += 1;
    }
  }
  return {
    thoroughness: resolveExploreThoroughness(promptText),
    toolCallCount
  };
}

const EXPLORE_LOW_BUDGET_WARNING_THRESHOLD = 3;

/**
 * 构建 `explore` 子代理内部只读强防线中间件：
 * - 在 `wrapModelCall` 层剔除一切非白名单工具及被组织/用户禁用的只读工具，并在到达深度预算时强制收敛输出；
 * - 严禁向 `systemMessage` 写入每步递减的剩余次数以保障多轮前缀缓存命中，仅在低预算/耗尽时通过尾消息瞬态提示；
 * - 在 `wrapToolCall` 层对任何越权、禁用或超预算工具调用直接返回简短中文错误消息。
 *
 * @author ding.shichen
 */
export function createExploreReadOnlyGuardMiddleware(options: ExploreReadOnlyGuardOptions = {}) {
  return createMiddleware({
    name: "ExploreReadOnlyGuardMiddleware",
    wrapModelCall: (request, handler) => {
      const { thoroughness, toolCallCount } = resolveExploreStateMeta(request.messages);
      const maxToolCalls = EXPLORE_MAX_TOOL_CALLS[thoroughness];
      const remaining = Math.max(0, maxToolCalls - toolCallCount);

      if (remaining === 0) {
        return handler({
          ...request,
          tools: [],
          messages: appendTransientNoteToTailMessage(
            request.messages,
            `[Exploration budget reached (${toolCallCount}/${maxToolCalls} for "${thoroughness}")] Stop calling tools now and return your concise exploration summary based on verified findings.`
          )
        });
      }

      const filteredTools = request.tools?.filter((toolObj) => {
        const name = getToolName(toolObj);
        if (!name) return false;
        return isExploreToolPermitted(name, options).allowed;
      });

      if (remaining <= EXPLORE_LOW_BUDGET_WARNING_THRESHOLD && toolCallCount > 0) {
        return handler({
          ...request,
          tools: filteredTools,
          messages: appendTransientNoteToTailMessage(
            request.messages,
            `[Exploration budget low: ${remaining}/${maxToolCalls} read-only tool call(s) remaining for "${thoroughness}". Wrap up searches soon and prepare your concise summary.]`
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
      const check = isExploreToolPermitted(toolName, options);
      if (!check.allowed) {
        return new ToolMessage({
          tool_call_id: request.toolCall.id ?? "",
          name: toolName,
          status: "error",
          content:
            check.reason ??
            `探索失败：explore 子代理为只读模式，禁止调用工具「${toolName}」。`
        });
      }

      const stateMessages = (request.state as { messages?: readonly BaseMessage[] } | undefined)?.messages;
      const { thoroughness, toolCallCount } = resolveExploreStateMeta(stateMessages);
      const maxToolCalls = EXPLORE_MAX_TOOL_CALLS[thoroughness];
      if (toolCallCount >= maxToolCalls) {
        return new ToolMessage({
          tool_call_id: request.toolCall.id ?? "",
          name: toolName,
          status: "error",
          content: `探索失败：已达到当前探索深度（${thoroughness}）的只读步数上限（${maxToolCalls}），请直接汇总已查明的结论返回。`
        });
      }

      return handler(request);
    }
  });
}

function sanitizeToolMessageForExploreTask(msg: ToolMessage): ToolMessage {
  const rawText = extractTextContent(msg.content);
  const { content, isError } = sanitizeExploreReportText(rawText);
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

/**
 * 主代理侧针对 `task(subagent_type="explore")` 的结果收敛与异常兜底中间件：
 * 确保 `explore` 失败时向主代理交回简短中文原因，且合法结论不超出长度预算或遗留英文占位文本。
 *
 * @author ding.shichen
 */
export function createExploreTaskGuardMiddleware() {
  return createMiddleware({
    name: "ExploreTaskGuardMiddleware",
    wrapToolCall: async (request, handler) => {
      if (request.toolCall.name !== "task") {
        return handler(request);
      }
      const args = request.toolCall.args as Record<string, unknown> | undefined;
      if (args?.subagent_type !== EXPLORE_SUBAGENT_NAME) {
        return handler(request);
      }

      try {
        const result = await handler(request);
        if (ToolMessage.isInstance(result)) {
          return sanitizeToolMessageForExploreTask(result);
        }
        if (isCommand(result)) {
          const update = result.update as { messages?: BaseMessage[] } | undefined;
          if (update && Array.isArray(update.messages)) {
            let changed = false;
            const nextMessages = update.messages.map((m) => {
              if (ToolMessage.isInstance(m)) {
                changed = true;
                return sanitizeToolMessageForExploreTask(m);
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
          content: formatExploreFailureReason(err)
        });
      }
    }
  });
}

/**
 * 构建只读 `explore` 声明式子代理配置：
 * - `tools: []` 阻断主代理 MCP 工具继承；
 * - `permissions: []` 避免 `CompositeBackend` 上因默认带 `execute` 的基础文件中间件触发权限构造异常；
 * - `interruptOn` 仅保留白名单只读工具键并显式传入（空对象 `{}` 也显式覆盖），阻断继承写工具审批策略；
 * - 独立 `FileReadStateTracker` 隔离主代理的先读后改护栏状态。
 *
 * @author ding.shichen
 */
export function createExploreSubagent(options: CreateExploreSubagentOptions): SubAgent {
  const exploreInterruptOn: Record<string, boolean | InterruptOnConfig> = {};
  if (options.interruptOn) {
    for (const [toolName, config] of Object.entries(options.interruptOn)) {
      if (EXPLORE_ALLOWED_TOOL_SET.has(toolName)) {
        exploreInterruptOn[toolName] = config;
      }
    }
  }

  return {
    name: EXPLORE_SUBAGENT_NAME,
    description: EXPLORE_SUBAGENT_DESCRIPTION,
    systemPrompt: options.extraSystemPromptSection?.trim()
      ? `${EXPLORE_SUBAGENT_SYSTEM_PROMPT}\n\n${options.extraSystemPromptSection.trim()}`
      : EXPLORE_SUBAGENT_SYSTEM_PROMPT,
    mode: "isolated",
    tools: [],
    permissions: [],
    interruptOn: exploreInterruptOn,
    middleware: [
      createEnhancedFilesystemMiddleware({
        backend: options.backend,
        permissions: [],
        tools: [...EXPLORE_ALLOWED_TOOL_NAMES],
        readTracker: new FileReadStateTracker()
      }),
      createExploreReadOnlyGuardMiddleware({
        rules: options.rules,
        orgDeniedTools: options.orgDeniedTools,
        skillAllowedTools: options.skillAllowedTools,
        activeSkillName: options.activeSkillName
      }),
      ...(options.extraMiddleware ?? [])
    ]
  };
}

/** 判断一条消息是不是带工具调用的模型回复，用来区分纯文本和行动步骤。 */
export function isAiMessageWithToolCalls(msg: BaseMessage): boolean {
  return AIMessage.isInstance(msg) && Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0;
}
