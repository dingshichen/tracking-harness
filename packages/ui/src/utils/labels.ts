import type {
  OrgRole,
  PermissionMode,
  ReasoningEffort,
  ViewDensity
} from "@tracking-harness/protocol";

/**
 * 工作台 UI 面向用户的枚举值、状态、角色、上下文分类统一中文映射工具。
 * @author ding.shichen
 */

export function formatPermissionModeLabel(mode: PermissionMode | string): string {
  switch (mode) {
    case "auto":
      return "自动";
    case "ask":
      return "询问";
    case "plan":
      return "规划";
    case "code":
      return "编码";
    default:
      return mode;
  }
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
    default:
      return effort;
  }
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

export function formatContextCategoryLabel(key: string, fallback?: string): string {
  switch (key) {
    case "messages":
      return "对话消息";
    case "mcp_tools":
      return "MCP 工具";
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
      return "人机验证";
    case "login":
      return "登录验证";
    case "mfa":
      return "双重验证";
    case "manual":
      return "手动接管";
    default:
      return reason;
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

export function formatWorkbenchModeLabel(mode: string): string {
  switch (mode) {
    case "code":
      return "代码工作台";
    case "cowork":
      return "对话协作";
    default:
      return mode;
  }
}

export function formatProviderTypeLabel(type: string): string {
  switch (type) {
    case "openai":
      return "OpenAI / 兼容协议";
    case "anthropic":
      return "Anthropic";
    case "google-genai":
      return "Google Gemini";
    case "deepseek":
      return "DeepSeek";
    case "mock":
      return "Mock（离线测试）";
    default:
      return type;
  }
}
