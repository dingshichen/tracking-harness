import {
  getPermissionModeLabel,
  normalizePermissionMode,
  PERMISSION_MODES,
  type OrgRole,
  type PermissionMode,
  type ReasoningEffort,
  type SessionStatus,
  type ViewDensity
} from "@tracking-harness/protocol";

/**
 * 工作台 UI 面向用户的枚举值、状态、角色、上下文分类统一中文映射工具。
 * @author ding.shichen
 */

export function formatPermissionModeLabel(mode: PermissionMode | string): string {
  return getPermissionModeLabel(mode);
}

const PERMISSION_MODE_ENGLISH_LABELS: Record<PermissionMode, string> = {
  auto: "Auto",
  manual: "Manual",
  accept_edits: "Accept Edits",
  plan: "Plan",
  bypass_permissions: "Bypass Permissions"
};

/**
 * 输入框下方权限模式选择器专用的「英文 - 中文」双文案映射。
 * @author ding.shichen
 */
export function formatPermissionModeBilingualLabel(mode: PermissionMode | string): string {
  const trimmed = typeof mode === "string" ? mode.trim().toLowerCase() : "";
  const isKnown =
    (PERMISSION_MODES as readonly string[]).includes(trimmed) ||
    trimmed === "ask" ||
    trimmed === "code";
  if (!isKnown) {
    return String(mode);
  }
  const canonical = normalizePermissionMode(trimmed);
  return `${PERMISSION_MODE_ENGLISH_LABELS[canonical]} - ${getPermissionModeLabel(canonical)}`;
}

export function formatViewDensityLabel(density: ViewDensity | string): string {
  switch (density) {
    case "summary":
      return "摘要";
    case "normal":
      return "标准";
    case "verbose":
      return "详细";
    default:
      return density;
  }
}

export function formatReasoningEffortLabel(effort: ReasoningEffort | string): string {
  switch (effort) {
    case "off":
      return "关闭";
    case "low":
      return "低";
    case "medium":
      return "中";
    case "high":
      return "高";
    case "xhigh":
      return "极高";
    case "max":
      return "最高";
    default:
      return effort;
  }
}

const REASONING_EFFORT_ENGLISH_LABELS: Record<ReasoningEffort, string> = {
  off: "Off",
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "XHigh",
  max: "Max"
};

/**
 * 输入框下方推理强度选择器专用的「英文 - 中文」双文案映射。
 * @author ding.shichen
 */
export function formatReasoningEffortBilingualLabel(
  effort: ReasoningEffort | string,
  options?: { includeHint?: boolean }
): string {
  if (effort in REASONING_EFFORT_ENGLISH_LABELS) {
    const key = effort as ReasoningEffort;
    const cn =
      key === "off" && options?.includeHint
        ? "关闭（快速）"
        : formatReasoningEffortLabel(key);
    return `${REASONING_EFFORT_ENGLISH_LABELS[key]} - ${cn}`;
  }
  return String(effort);
}

export function formatOrgRoleLabel(role: OrgRole | string): string {
  switch (role) {
    case "org_admin":
      return "组织管理员";
    case "auditor":
      return "审计员（只读）";
    case "member":
      return "普通成员";
    default:
      return role;
  }
}

export function formatSandboxStatusLabel(status: string): string {
  switch (status) {
    case "running":
      return "运行中";
    case "stopped":
      return "已停止";
    case "starting":
      return "启动中";
    case "creating":
      return "创建中";
    case "error":
      return "异常";
    case "unknown":
      return "未知";
    default:
      return status;
  }
}

export function formatConnectionStatusLabel(status: string): string {
  switch (status) {
    case "connecting":
      return "连接中";
    case "connected":
      return "已连接";
    case "disconnected":
      return "已断开";
    default:
      return status;
  }
}

/**
 * 格式化会话运行状态为简体中文展示标签。
 * @author ding.shichen
 */
export function formatSessionStatusLabel(status: SessionStatus | string): string {
  switch (status) {
    case "running":
      return "运行中";
    case "awaiting_approval":
      return "待审批";
    case "awaiting_clarification":
      return "待澄清";
    case "awaiting_takeover":
      return "待接管";
    case "paused":
      return "已暂停";
    case "error":
      return "异常";
    case "idle":
      return "空闲";
    default:
      return status;
  }
}

export function formatContextCategoryLabel(
  key: string,
  fallback?: string,
  options?: { isCloudMode?: boolean }
): string {
  switch (key) {
    case "messages":
      return "对话消息";
    case "mcp_tools":
      return options?.isCloudMode ? "连接工具" : "MCP 工具";
    case "system_tools":
      return "系统工具";
    case "system_prompt":
      return "系统提示词";
    case "skills":
      return "Skills";
    case "memory_files":
      return "记忆文件";
    case "autocompact_buffer":
      return "自动压缩预留";
    case "free_space":
      return "可用空间";
    default:
      return fallback ?? key;
  }
}

export function formatTakeoverReasonLabel(reason: string): string {
  switch (reason) {
    case "captcha":
      return "验证码";
    case "login":
      return "登录";
    case "mfa":
      return "二次验证";
    case "manual":
      return "手动接管";
    default:
      return reason;
  }
}

/**
 * 格式化人工接管目标界面名称（浏览器 / 远程桌面）。
 * @author ding.shichen
 */
export function formatTakeoverTargetLabel(target?: "browser" | "desktop"): string {
  return target === "desktop" ? "远程桌面" : "浏览器";
}

/**
 * 在缺少实时 noVNC 画面时，按原因与接管目标返回简短的简体中文状态原因。
 * @author ding.shichen
 */
export function getTakeoverNextStepHint(
  reason: string,
  target: "browser" | "desktop" = "browser"
): string {
  if (target === "desktop") {
    return "未连接远程桌面实时画面";
  }
  switch (reason) {
    case "captcha":
      return "需要完成验证码";
    case "login":
      return "需要完成账号登录";
    case "mfa":
      return "需要完成二次验证";
    default:
      return "需要人工协助处理";
  }
}

export function formatLlmLogStatusLabel(status: string): string {
  switch (status) {
    case "ok":
      return "成功";
    case "quota_rejected":
      return "配额超限";
    case "error":
      return "失败";
    default:
      return status;
  }
}

export function formatDiffSideLabel(side: "before" | "after" | string): string {
  switch (side) {
    case "before":
      return "变更前";
    case "after":
      return "变更后";
    default:
      return side;
  }
}

export function formatSessionTitleForDisplay(title: string | undefined | null): string {
  if (!title) return "新对话";
  if (title === "New conversation") return "新对话";
  if (title.endsWith(" (Fork)")) {
    return `${title.slice(0, -7)} (分支)`;
  }
  return title;
}

export function formatProviderTypeLabel(type: string): string {
  switch (type) {
    case "openai":
      return "OpenAI Completions 协议";
    case "openai-responses":
      return "OpenAI Responses 协议";
    case "anthropic":
      return "Anthropic";
    case "google-genai":
      return "Google Gemini 协议";
    case "deepseek":
      return "DeepSeek";
    case "mock":
      return "Mock（离线测试）";
    default:
      return type;
  }
}

export function formatTraceLevelLabel(level: string): string {
  return level === "full" ? "深度追踪" : "轻量摘要";
}

export function formatTraceRunStatusLabel(status: string): string {
  switch (status) {
    case "running":
      return "运行中";
    case "completed":
      return "已完成";
    case "interrupted":
      return "等待确认";
    case "error":
      return "执行异常";
    case "aborted":
      return "已中止";
    default:
      return status;
  }
}

export function formatTraceSpanKindLabel(kind: string): string {
  switch (kind) {
    case "llm":
      return "模型推理";
    case "tool":
      return "工具调用";
    case "subagent":
      return "子智能体";
    case "interrupt":
      return "人工等待";
    default:
      return kind;
  }
}

export function formatTraceActorLabel(actor: string): string {
  switch (actor) {
    case "root":
      return "主智能体";
    case "subagent":
      return "子智能体";
    case "compaction":
      return "摘要压缩";
    default:
      return actor;
  }
}

/**
 * 将子代理类型标识映射为面向用户的简体中文角色名，避免裸露内部英文枚举。
 * @author ding.shichen
 */
export function formatSubagentTypeLabel(type: string | undefined | null): string {
  const normalized = (type ?? "").trim().toLowerCase();
  switch (normalized) {
    case "explore":
      return "代码探索";
    case "plan":
      return "方案规划";
    case "code-reviewer":
      return "代码审查";
    case "general-purpose":
      return "通用子代理";
    case "":
      return "子代理";
    default:
      return (type ?? "").trim() || "子代理";
  }
}

/**
 * 将子代理运行状态映射为简体中文展示标签。
 * @author ding.shichen
 */
export function formatSubagentStatusLabel(status: string): string {
  switch (status) {
    case "running":
      return "运行中";
    case "awaiting":
      return "等待确认";
    case "completed":
      return "已完成";
    case "error":
      return "失败";
    case "aborted":
      return "已中止";
    default:
      return status;
  }
}

/**
 * 将后台任务类型枚举映射为简体中文展示标签。
 * @author ding.shichen
 */
export function formatBackgroundTaskKindLabel(
  kind: string | undefined | null,
  subagentType?: string | null
): string {
  if (kind === "subagent") {
    return subagentType ? formatSubagentTypeLabel(subagentType) : "子代理";
  }
  if (kind === "shell") {
    return "命令";
  }
  return kind || "任务";
}

/**
 * 将后台任务运行状态映射为简体中文展示标签。
 * @author ding.shichen
 */
export function formatBackgroundTaskStatusLabel(status: string | undefined | null): string {
  switch (status) {
    case "running":
      return "运行中";
    case "completed":
      return "已完成";
    case "failed":
      return "执行失败";
    case "stopped":
      return "已停止";
    case "unknown":
      return "未知";
    default:
      return status || "未知";
  }
}

export function formatDurationCompact(ms?: number | null): string {
  if (ms === undefined || ms === null || !Number.isFinite(ms)) return "0ms";
  const rounded = Math.max(0, Math.round(ms));
  if (rounded < 1000) return `${rounded}ms`;
  const sec = rounded / 1000;
  if (rounded < 59_950) return `${sec.toFixed(sec >= 10 ? 1 : 2)}s`;
  const totalSeconds = Math.round(sec);
  return `${Math.floor(totalSeconds / 60)}m ${totalSeconds % 60}s`;
}

export function formatBytesCompact(bytes?: number | null): string {
  if (!bytes || !Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(kb >= 100 ? 0 : 1)} KB`;
  const mb = kb / 1024;
  return `${mb.toFixed(mb >= 100 ? 0 : 1)} MB`;
}

/**
 * 将 MCP 模板分类枚举映射为简体中文。
 * @author ding.shichen
 */
export function formatMcpCategoryLabel(category: string): string {
  switch (category) {
    case "developer":
      return "开发协作";
    case "docs":
      return "文档检索";
    case "filesystem":
      return "文件系统";
    case "browser":
      return "浏览器";
    case "web":
      return "网页抓取";
    case "data":
      return "数据检索";
    case "custom":
      return "自定义";
    default:
      return category || "其他";
  }
}

const SENSITIVE_URL_QUERY_KEYS = new Set([
  "token",
  "access_token",
  "refresh_token",
  "api_key",
  "apikey",
  "key",
  "secret",
  "client_secret",
  "password",
  "passwd",
  "auth",
  "authorization",
  "sig",
  "signature",
  "code"
]);

/**
 * 对展示用 URL 执行脱敏，遮蔽 `user:pass@` 与常见敏感 query 参数值。
 * @author ding.shichen
 */
export function redactUrlForDisplay(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) return "";
  try {
    const parsed = new URL(trimmed);
    if (parsed.username || parsed.password) {
      parsed.username = parsed.username ? "[REDACTED]" : "";
      parsed.password = parsed.password ? "[REDACTED]" : "";
    }
    let changed = false;
    for (const key of Array.from(parsed.searchParams.keys())) {
      const lower = key.toLowerCase();
      if (
        SENSITIVE_URL_QUERY_KEYS.has(lower) ||
        lower.endsWith("_token") ||
        lower.endsWith("_key") ||
        lower.endsWith("_secret")
      ) {
        parsed.searchParams.set(key, "[REDACTED]");
        changed = true;
      }
    }
    const out = parsed.toString();
    return changed ? out.replaceAll("%5BREDACTED%5D", "[REDACTED]") : out;
  } catch {
    return trimmed
      .replace(/(\/\/)[^/@\s]+@/g, "$1[REDACTED]@")
      .replace(
        /([?&](?:token|access_token|refresh_token|api_key|apikey|key|secret|client_secret|password|auth|sig|signature)=)[^&\s#]+/gi,
        "$1[REDACTED]"
      );
  }
}
