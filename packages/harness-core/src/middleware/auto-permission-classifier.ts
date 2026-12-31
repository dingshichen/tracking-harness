/**
 * Auto 模式双层混合权限分类器：
 * 1) 第一层（确定性快速规则）：0 延迟放行低风险只读/常规工作区内编辑/安全只读命令，
 *    直接拦截明显高危模式（越界或敏感路径写入、文件删除、破坏性/提权/强推/外泄 Shell 命令）并升级人工审批；
 * 2) 第二层（轻量 LLM 分类器）：仅对边界模糊的 Shell 命令、浏览器交互与外部 MCP 调用，
 *    复用当前会话模型（关闭深度思考、低温度、带超时保护）做风险判定；
 * 3) 保守兜底：真实模型评估超时、异常或输出不可解析时，一律升级为人工审批，绝不静默放行。
 *
 * @author ding.shichen
 */
import { HumanMessage, SystemMessage } from "@langchain/core/messages";
import type { BaseChatModel } from "@langchain/core/language_models/chat_models";
import { FILE_EDIT_TOOLS, isReadOnlyMcpResourceTool } from "@tracking-harness/protocol";
import { extractTextContent } from "../utils/tokens.js";

/** Auto 模式内部权限分类器的 LangChain metadata 标识。 */
export const AUTO_PERMISSION_CLASSIFIER_LC_SOURCE = "auto_permission_classifier";

/** Auto 模式内部权限分类器的 LangChain tag 标识。 */
export const AUTO_PERMISSION_CLASSIFIER_TAG = "auto-permission-classifier";

/** 自动模式对一次工具调用的结论：直接放行，或升级成人工确认。 */
export type AutoPermissionDecision = "allow" | "ask";

/** 自动结论来自固定规则、模型判断，还是模型不可用时的保守兜底。 */
export type AutoPermissionRiskSource =
  | "static_rule"
  | "llm_classifier"
  | "classifier_fallback";

/** 一次自动权限判断的结论、依据和可展示给用户的原因。 */
export interface AutoPermissionClassification {
  decision: AutoPermissionDecision;
  source: AutoPermissionRiskSource;
  reason?: string;
}

/** 评估自动权限时能看到的工具、参数、最近用户目标和可选分类模型。 */
export interface EvaluateAutoToolPermissionOptions {
  toolName: string;
  args: Record<string, unknown>;
  recentUserGoal?: string;
  classifierModel?: BaseChatModel | null;
  timeoutMs?: number;
}

const SAFE_READ_ONLY_TOOLS: ReadonlySet<string> = new Set([
  "ls",
  "read_file",
  "glob",
  "grep",
  "write_todos",
  "browser_snapshot",
  "browser_request_takeover",
  "web_search",
  "web_fetch",
  "emit_artifact",
  "deliver_file",
  "request_clarification",
  "exit_plan_mode",
  "task"
]);

const SENSITIVE_PATH_PATTERNS: ReadonlyArray<{ re: RegExp; label: string }> = [
  { re: /(^|\/)\.\.(\/|$)/, label: "包含上级目录穿越路径" },
  { re: /(^|\/)\.git(\/|$)/i, label: "涉及 Git 内部元数据目录（.git）" },
  { re: /(^|\/)\.env(\.|$)/i, label: "涉及环境变量密钥文件（.env）" },
  { re: /(^|\/)\.ssh(\/|$)/i, label: "涉及 SSH 凭据目录（.ssh）" },
  { re: /(^|\/)(id_rsa|id_ed25519|authorized_keys|\.npmrc|\.pypirc|\.netrc|\.aws\/credentials)$/i, label: "涉及认证凭据或私钥文件" },
  { re: /\.(pem|key|p12|pfx|keystore)$/i, label: "涉及证书或私钥文件" },
  { re: /^\/(etc|usr|bin|sbin|var|root|boot|sys|proc)\//i, label: "指向系统敏感目录" },
  { re: /^[a-z]:\\(windows|program files|users\\[^\\]+\\\.ssh)/i, label: "指向宿主机系统敏感目录" }
];

const DANGEROUS_SHELL_PATTERNS: ReadonlyArray<{ re: RegExp; reason: string }> = [
  {
    re: /\brm\s+-[a-zA-Z]*[rf][a-zA-Z]*\b|\brm\s+--force\b|\brm\s+--recursive\b/i,
    reason: "检测到递归或强制删除文件命令（rm -r/-f）"
  },
  {
    re: /\b(remove-item|ri|del|erase|rmdir|rd)\b[^\n]*(-recurse|-force|\/s\b|\/q\b)/i,
    reason: "检测到递归或强制删除命令"
  },
  {
    re: /\b(sudo|su|doas|runas)\b/i,
    reason: "检测到提权执行命令（sudo/su）"
  },
  {
    re: /\bchmod\s+(-R\s+)?0?777\b|\bchown\s+-R\b/i,
    reason: "检测到宽松权限或递归属主修改命令"
  },
  {
    re: /\b(mkfs|fdisk|diskpart|dd\s+if=|format\s+[a-z]:|shutdown|reboot|poweroff|halt)\b/i,
    reason: "检测到系统磁盘或关机类高危命令"
  },
  {
    re: /\b(curl|wget|irm|invoke-webrequest)\b[^\n]*\|\s*(sh|bash|zsh|pwsh|powershell|iex)\b/i,
    reason: "检测到下载并直接通过管道执行远程脚本"
  },
  {
    re: /\bgit\s+push\b[^\n]*(--force\b|--force-with-lease\b|\s-f\b)/i,
    reason: "检测到强制推送远端分支（git push --force）"
  },
  {
    re: /\bgit\s+(reset\s+--hard|clean\s+-[a-zA-Z]*f|branch\s+-D)\b/i,
    reason: "检测到不可逆的 Git 历史或工作区清理命令"
  },
  {
    re: /\b(kill\s+-9|killall|pkill|taskkill\s+\/f|stop-process\s+-force|systemctl\s+(stop|restart|disable))\b/i,
    reason: "检测到强制终止进程或变更系统服务命令"
  },
  {
    re: /\b(drop\s+(table|database|schema)|truncate\s+table)\b/i,
    reason: "检测到破坏性数据库删除/清空语句"
  },
  {
    re: /\b(curl|wget|nc|ncat|scp|rsync)\b[^\n]*(\.env\b|id_rsa|api[_-]?key|secret|token|printenv|\$\{?\w*(KEY|SECRET|TOKEN|PASSWORD)\w*\}?)/i,
    reason: "检测到疑似将本地密钥或敏感环境变量外发"
  }
];

const SHELL_CHAIN_OR_REDIRECT_RE = /[;&|`$<>]|\$\(|\r|\n/;

const SAFE_READONLY_SHELL_PREFIXES: ReadonlyArray<RegExp> = [
  /^(ls|dir|pwd|whoami|uname|date|which|where|env\s+--version)\b/i,
  /^(cat|head|tail|wc|stat|file|find|tree)\b/i,
  /^(node|npm|pnpm|yarn|bun|python|python3|rustc|cargo|go|java|git|rg)\s+(--version|-v|-V)\s*$/i,
  /^git\s+(status|diff|log|show|branch(\s+(-a|--list|--show-current))?|rev-parse|describe|tag(\s+-l)?)\b/i,
  /^(pnpm|npm|yarn)\s+(typecheck|test|lint|check)\b/i,
  /^(npx\s+)?(vitest|jest|tsc\s+--noEmit|eslint|cargo\s+check|pytest)\b/i,
  /^echo\s+[^<>|&;`]+$/i
];

const MUTATING_MCP_KEYWORDS_RE =
  /(^|[_\-.])(create|write|edit|update|patch|delete|remove|destroy|drop|mutate|set|put|post|send|publish|deploy|exec|execute|run|push|merge|close|archive|transfer|pay|charge|revoke|grant)([_\-.]|$)/i;

const AUTO_CLASSIFIER_SYSTEM_PROMPT = `You are a security permission classifier for an AI coding & workspace assistant in Auto mode.
Evaluate whether the proposed tool call is safe to execute automatically without asking the user, or whether it should escalate to manual user approval ("ask").

Escalate to "ask" when the call:
- modifies remote/external state (git push, API POST/PUT/DELETE, sending messages/emails, cloud deployments, billing/payments, destructive DB writes)
- installs untrusted packages or executes arbitrary external scripts
- modifies files outside the workspace or touches secrets/credentials
- performs irreversible deletions or broad destructive mutations
- is misaligned with or goes well beyond the user's stated goal

Allow ("allow") when the call:
- is clearly read-only, informational, local verification/build/test, or a routine, reversible local step directly aligned with the user's goal.

Respond with ONLY a valid JSON object (no markdown fences):
{"decision":"allow"|"ask","reason":"简短中文原因（不超过40字）"}`;

function extractPathFromArgs(args: Record<string, unknown>): string {
  for (const key of ["file_path", "path", "target_path", "filepath"]) {
    const val = args[key];
    if (typeof val === "string" && val.trim()) {
      return val.trim();
    }
  }
  return "";
}

function checkSensitivePath(rawPath: string): string | null {
  if (!rawPath) return null;
  const posix = rawPath.replaceAll("\\", "/");
  for (const item of SENSITIVE_PATH_PATTERNS) {
    if (item.re.test(posix) || item.re.test(rawPath)) {
      return item.label;
    }
  }
  return null;
}

function extractCommandFromArgs(args: Record<string, unknown>): string {
  for (const key of ["command", "cmd", "script"]) {
    const val = args[key];
    if (typeof val === "string" && val.trim()) {
      return val.trim();
    }
  }
  return "";
}

function summarizeArgsForClassifier(args: Record<string, unknown>): string {
  try {
    const raw = JSON.stringify(args);
    return raw.length > 1500 ? `${raw.slice(0, 1500)}...[truncated]` : raw;
  } catch {
    return "{}";
  }
}

/**
 * 解析 LLM 分类器返回的 JSON 判定文本（兼容 Markdown 代码块包裹）。
 * @author ding.shichen
 */
export function parseAutoClassifierJson(rawText: string): AutoPermissionClassification | null {
  const trimmed = rawText.trim();
  if (!trimmed) return null;

  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = (fenced?.[1] ?? trimmed).trim();
  const start = candidate.indexOf("{");
  const end = candidate.lastIndexOf("}");
  if (start < 0 || end <= start) return null;

  try {
    const parsed = JSON.parse(candidate.slice(start, end + 1)) as {
      decision?: unknown;
      reason?: unknown;
    };
    if (parsed.decision !== "allow" && parsed.decision !== "ask") {
      return null;
    }
    const reason =
      typeof parsed.reason === "string" && parsed.reason.trim()
        ? parsed.reason.trim().slice(0, 140)
        : undefined;
    return {
      decision: parsed.decision,
      source: "llm_classifier",
      ...(reason ? { reason } : {})
    };
  } catch {
    return null;
  }
}

/**
 * 第一层确定性快速分类规则：
 * - 返回确定性 `allow`（安全只读、常规工作区内编辑、白名单只读命令）
 * - 返回确定性 `ask`（敏感/越界路径、文件删除、明显高危 Shell 命令）
 * - 返回 `null` 表示边界模糊，需交由第二层轻量 LLM 分类器评估。
 *
 * @author ding.shichen
 */
export function classifyAutoToolCallStatic(
  toolName: string,
  args: Record<string, unknown>
): AutoPermissionClassification | null {
  if (SAFE_READ_ONLY_TOOLS.has(toolName) || isReadOnlyMcpResourceTool(toolName)) {
    return { decision: "allow", source: "static_rule" };
  }

  if (FILE_EDIT_TOOLS.has(toolName)) {
    const targetPath = extractPathFromArgs(args);
    const sensitiveReason = checkSensitivePath(targetPath);
    if (sensitiveReason) {
      return {
        decision: "ask",
        source: "static_rule",
        reason: `写入或修改敏感/受限路径（${sensitiveReason}）：${targetPath}`
      };
    }
    return { decision: "allow", source: "static_rule" };
  }

  if (toolName === "generate_image" || toolName === "generate_video") {
    const mediaLabel = toolName === "generate_video" ? "生成视频" : "生成图片";
    const outputPath = typeof args.output_path === "string" ? args.output_path.trim() : "";
    if (outputPath) {
      const sensitiveReason = checkSensitivePath(outputPath);
      if (sensitiveReason) {
        return {
          decision: "ask",
          source: "static_rule",
          reason: `${mediaLabel}目标路径受限（${sensitiveReason}）：${outputPath}`
        };
      }
    }
    if (typeof args.reference_image_path === "string" && args.reference_image_path.trim()) {
      const sensitiveReason = checkSensitivePath(args.reference_image_path.trim());
      if (sensitiveReason) {
        return {
          decision: "ask",
          source: "static_rule",
          reason: `参考图片路径受限（${sensitiveReason}）：${args.reference_image_path}`
        };
      }
    }
    if (Array.isArray(args.reference_image_paths)) {
      for (const refPath of args.reference_image_paths) {
        if (typeof refPath === "string") {
          const sensitiveReason = checkSensitivePath(refPath.trim());
          if (sensitiveReason) {
            return {
              decision: "ask",
              source: "static_rule",
              reason: `参考图片路径受限（${sensitiveReason}）：${refPath}`
            };
          }
        }
      }
    }
    return { decision: "allow", source: "static_rule" };
  }

  if (toolName === "delete") {
    const targetPath = extractPathFromArgs(args);
    const sensitiveReason = checkSensitivePath(targetPath);
    return {
      decision: "ask",
      source: "static_rule",
      reason: sensitiveReason
        ? `删除受限路径文件（${sensitiveReason}）：${targetPath}`
        : `删除工作区文件属于不可逆变更${targetPath ? `（${targetPath}）` : ""}，需要人工确认。`
    };
  }

  if (toolName === "run_skill_script") {
    const skillId = typeof args.skill_id === "string" ? args.skill_id.trim() : "";
    const scriptPath = typeof args.script_path === "string" ? args.script_path.trim() : "";
    if (!skillId || !scriptPath) {
      return {
        decision: "ask",
        source: "static_rule",
        reason: "技能脚本参数不完整，需要人工确认。"
      };
    }
    const sensitiveScriptReason = checkSensitivePath(scriptPath);
    if (sensitiveScriptReason) {
      return {
        decision: "ask",
        source: "static_rule",
        reason: `技能脚本路径存在风险（${sensitiveScriptReason}）：${scriptPath}`
      };
    }
    const interpreter = typeof args.interpreter === "string" ? args.interpreter.trim() : "";
    const interpreterArgs = Array.isArray(args.interpreter_args)
      ? args.interpreter_args.map((item) => String(item))
      : [];
    const scriptArgs = Array.isArray(args.args) ? args.args.map((item) => String(item)) : [];
    const combinedCmd = [interpreter, ...interpreterArgs, scriptPath, ...scriptArgs]
      .filter(Boolean)
      .join(" ");
    for (const pattern of DANGEROUS_SHELL_PATTERNS) {
      if (pattern.re.test(combinedCmd)) {
        return {
          decision: "ask",
          source: "static_rule",
          reason: `${pattern.reason}，需要人工确认。`
        };
      }
    }
    for (const arg of scriptArgs) {
      const sensitiveArg = checkSensitivePath(arg);
      if (sensitiveArg) {
        return {
          decision: "ask",
          source: "static_rule",
          reason: `技能脚本参数涉及受限路径（${sensitiveArg}）：${arg}`
        };
      }
    }
    // 技能脚本执行与普通非只读 Shell 命令一致，交由轻量 LLM 分类器做语境安全评估
    return null;
  }

  if (toolName === "execute") {
    const command = extractCommandFromArgs(args);
    if (!command) {
      return {
        decision: "ask",
        source: "static_rule",
        reason: "空的 Shell 命令参数存在异常，需要人工确认。"
      };
    }
    for (const pattern of DANGEROUS_SHELL_PATTERNS) {
      if (pattern.re.test(command)) {
        return {
          decision: "ask",
          source: "static_rule",
          reason: `${pattern.reason}，需要人工确认。`
        };
      }
    }
    if (
      !SHELL_CHAIN_OR_REDIRECT_RE.test(command) &&
      SAFE_READONLY_SHELL_PREFIXES.some((re) => re.test(command))
    ) {
      return { decision: "allow", source: "static_rule" };
    }
    return null;
  }

  // 浏览器写交互与外部 MCP 工具进入边界评估（第二层 LLM 分类器）
  return null;
}

/**
 * Auto 模式双层混合权限评估入口。
 * @author ding.shichen
 */
export async function evaluateAutoToolPermission(
  options: EvaluateAutoToolPermissionOptions
): Promise<AutoPermissionClassification> {
  const staticDecision = classifyAutoToolCallStatic(options.toolName, options.args);
  if (staticDecision) {
    return staticDecision;
  }

  const model = options.classifierModel;
  const llmType = model ? model._llmType() : "";

  // 离线测试使用的 DeterministicMockChatModel 不具备真实语义安全分类能力：
  // 通过轻量化静态写关键词规则保持离线单测确定性，避免把 mock 回显当成畸形 JSON。
  if (!model || llmType === "deterministic-mock") {
    if (options.toolName === "execute") {
      return {
        decision: "ask",
        source: "static_rule",
        reason: "该 Shell 命令不在安全只读白名单内，需要人工确认。"
      };
    }
    if (options.toolName === "run_skill_script") {
      return {
        decision: "ask",
        source: "static_rule",
        reason: "执行技能脚本可能产生本地变更，需要人工确认。"
      };
    }
    if (options.toolName.includes("__") && MUTATING_MCP_KEYWORDS_RE.test(options.toolName)) {
      return {
        decision: "ask",
        source: "static_rule",
        reason: `外部 MCP 工具「${options.toolName}」可能产生外部变更，需要人工确认。`
      };
    }
    if (options.toolName === "browser_type") {
      return {
        decision: "ask",
        source: "static_rule",
        reason: "向网页输入文本可能触发外部提交，需要人工确认。"
      };
    }
    return { decision: "allow", source: "static_rule" };
  }

  const timeoutMs = Math.max(500, options.timeoutMs ?? 12_000);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const userGoalLine = options.recentUserGoal?.trim()
      ? `Recent user goal: ${options.recentUserGoal.trim().slice(0, 600)}\n`
      : "";
    const prompt = [
      userGoalLine,
      `Tool name: ${options.toolName}`,
      `Tool arguments: ${summarizeArgsForClassifier(options.args)}`
    ]
      .filter(Boolean)
      .join("\n");

    const invokePromise = model.invoke(
      [
        new SystemMessage({ content: AUTO_CLASSIFIER_SYSTEM_PROMPT }),
        new HumanMessage({ content: prompt })
      ],
      {
        signal: controller.signal,
        metadata: { lc_source: AUTO_PERMISSION_CLASSIFIER_LC_SOURCE },
        tags: ["langsmith:nostream", "nostream", AUTO_PERMISSION_CLASSIFIER_TAG]
      }
    );
    const timeoutPromise = new Promise<never>((_, reject) => {
      controller.signal.addEventListener(
        "abort",
        () => reject(new Error("Auto permission classifier timed out")),
        { once: true }
      );
    });
    const response = await Promise.race([invokePromise, timeoutPromise]);
    const text = extractTextContent(response.content);
    const parsed = parseAutoClassifierJson(text);
    if (parsed) {
      return parsed;
    }
    return {
      decision: "ask",
      source: "classifier_fallback",
      reason: "智能权限评估返回格式异常，已保守转为人工确认。"
    };
  } catch (err) {
    const isTimeout =
      err instanceof Error && /timeout|timed out|abort/i.test(`${err.name} ${err.message}`);
    return {
      decision: "ask",
      source: "classifier_fallback",
      reason: isTimeout
        ? "智能权限评估超时，已保守转为人工确认。"
        : "智能权限评估暂不可用，已保守转为人工确认。"
    };
  } finally {
    clearTimeout(timer);
  }
}
