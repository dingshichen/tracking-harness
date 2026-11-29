import type {
  OrgRole,
  PermissionMode,
  ReasoningEffort,
  SessionSummary,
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
 * 格式化人工接管目标界面名称（沙箱浏览器 / 沙箱桌面）。
 * @author ding.shichen
 */
export function formatTakeoverTargetLabel(target?: "browser" | "desktop"): string {
  return target === "desktop" ? "沙箱桌面" : "沙箱浏览器";
}

/**
 * 在缺少实时 noVNC 画面时，按原因与接管目标生成具体的简体中文下一步操作提示。
 * @author ding.shichen
 */
export function getTakeoverNextStepHint(
  reason: string,
  target: "browser" | "desktop" = "browser"
): string {
  if (target === "desktop") {
    return "当前未连接沙箱桌面实时画面。如环境支持 noVNC，可点击下方按钮连接远程桌面；若在本地或静态截图模式下处理，请完成桌面弹窗或登录操作后点击「我已完成，交还 Agent」。";
  }
  switch (reason) {
    case "captcha":
      return "当前页面触发了验证码拦截。请先核对下方页面截图或复制地址在外部完成验证；确认拦截解除后点击「我已完成，交还 Agent」，或点击「取消接管」终止当前步骤。";
    case "login":
      return "当前页面需要登录授权。若暂无实时远程画面，请参考下方截图或打开对应地址完成账号登录，再点击「我已完成，交还 Agent」继续任务。";
    case "mfa":
      return "当前账号需要二次验证（如短信、邮箱或动态口令）。完成验证后请点击「我已完成，交还 Agent」，若暂时无法验证可点击「取消接管」。";
    default:
      return "当前步骤需要人工协助处理。若暂无实时远程画面，请依据上方地址与截图信息完成操作，或切换「沙箱桌面」连接远程桌面，完成后点击「我已完成，交还 Agent」。";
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

export interface RemoteSessionStatusBadge {
  label: string;
  fullTitle: string;
  isRemote: boolean;
  canTakeover: boolean;
}

/**
 * 为侧边栏会话条目生成运行位置与可接管状态徽标（仅在运行中或挂起中断态展示）。
 * @author ding.shichen
 */
export function formatRemoteSessionStatusBadge(
  session: SessionSummary,
  currentClientId?: string | null
): RemoteSessionStatusBadge | null {
  const isAwaiting =
    session.status === "awaiting_approval" ||
    session.status === "awaiting_clarification" ||
    session.status === "awaiting_takeover";
  const isLive = session.status === "running" || isAwaiting;
  if (!isLive) return null;

  const stateText = isAwaiting ? "待处理" : "运行中";
  const ctrl = session.control;
  if (!ctrl || (currentClientId && ctrl.controllerClientId === currentClientId)) {
    return {
      label: `本窗口${stateText}`,
      fullTitle: ctrl?.controllerDeviceLabel
        ? `${stateText} · 当前窗口（${ctrl.controllerDeviceLabel}）`
        : `${stateText} · 当前窗口`,
      isRemote: false,
      canTakeover: false
    };
  }

  const deviceText = ctrl.controllerDeviceLabel || "其他窗口";
  if (ctrl.allowRemoteControl === false) {
    return {
      label: `${stateText} · 未开放接管`,
      fullTitle: `${stateText} · 来源：${deviceText}（未开启远程接管）`,
      isRemote: true,
      canTakeover: false
    };
  }

  return {
    label: `${stateText} · 可接管`,
    fullTitle: `${stateText} · 来源：${deviceText}（点击进入并接管控制）`,
    isRemote: true,
    canTakeover: true
  };
}
