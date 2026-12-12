import { getPermissionModeLabel, type OrgRole } from "@tracking-harness/protocol";

/**
 * 中控台面向用户的状态、角色、枚举值统一中文映射工具。
 * @author ding.shichen
 */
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

export function formatPlatformRoleLabel(role: string): string {
  switch (role) {
    case "platform_admin":
      return "平台管理员";
    case "user":
      return "普通用户";
    default:
      return role;
  }
}

export function formatUserStatusLabel(status: string): string {
  switch (status) {
    case "active":
      return "正常";
    case "disabled":
      return "已禁用";
    default:
      return status;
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
    case "purged":
      return "已清理";
    case "error":
      return "异常";
    case "unknown":
      return "未知";
    default:
      return status;
  }
}

export function formatBrowserSlotStatusLabel(status: string): string {
  switch (status) {
    case "warming":
      return "预热中";
    case "idle":
      return "空闲";
    case "leased":
      return "使用中";
    case "takeover":
      return "人工接管中";
    case "draining":
      return "排空中";
    case "error":
      return "异常";
    default:
      return status;
  }
}

export function formatBrowserScopeKindLabel(kind: string | null | undefined): string {
  switch (kind) {
    case "bot":
      return "云端 Bot";
    case "session_space":
      return "云端会话";
    case "user_workspace":
      return "工作区";
    default:
      return "—";
  }
}

export function formatHealthStatusLabel(ok: boolean | undefined): string {
  return ok ? "健康" : "不可达";
}

export function formatRuntimeModeLabel(mode: string): string {
  switch (mode) {
    case "sandbox":
      return "云端沙箱";
    case "local":
      return "本地模式";
    default:
      return mode;
  }
}

export function formatAuditResultLabel(result: string): string {
  switch (result) {
    case "success":
      return "成功";
    case "denied":
      return "已拒绝";
    case "failed":
      return "失败";
    default:
      return result;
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

export function formatBillingSourceLabel(source: string): string {
  switch (source) {
    case "org":
      return "组织模型";
    case "personal_byok":
      return "个人 BYOK";
    default:
      return source;
  }
}

export function formatQuotaTargetTypeLabel(type: string): string {
  switch (type) {
    case "org":
      return "组织";
    case "user":
      return "成员";
    case "workspace":
      return "工作区";
    case "model":
      return "模型";
    default:
      return type;
  }
}

export function formatQuotaPeriodLabel(period: string): string {
  switch (period) {
    case "monthly":
      return "每月";
    case "daily":
      return "每日";
    default:
      return period;
  }
}

export function formatPermissionModeLabel(mode: string): string {
  return getPermissionModeLabel(mode);
}

export function formatReasoningEffortLabel(effort: string): string {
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

export function formatImageQualityLabel(quality: string): string {
  switch (quality) {
    case "low":
      return "低";
    case "medium":
      return "中";
    case "high":
      return "高";
    case "standard":
      return "标准";
    case "hd":
      return "高清";
    default:
      return quality;
  }
}

export function formatMcpTransportLabel(transport: string): string {
  switch (transport) {
    case "stdio":
      return "Stdio（本地子进程）";
    case "streamable_http":
      return "Streamable HTTP";
    case "sse":
      return "SSE";
    default:
      return transport;
  }
}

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
      return "Web 抓取";
    case "data":
      return "数据检索";
    case "custom":
      return "自定义";
    default:
      return category;
  }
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
      return "Google Gemini";
    case "deepseek":
      return "DeepSeek";
    case "mock":
      return "Mock（离线测试）";
    default:
      return type;
  }
}

export function formatModelVisibilityLabel(visibility: string): string {
  switch (visibility) {
    case "org_all":
      return "全员可见";
    case "selected_users":
      return "指定成员可见";
    default:
      return visibility;
  }
}

export function formatSessionStatusLabel(status: string): string {
  switch (status) {
    case "idle":
      return "空闲";
    case "running":
      return "运行中";
    case "awaiting_approval":
      return "待审批";
    case "awaiting_clarification":
      return "待澄清";
    case "awaiting_takeover":
      return "待接管";
    case "error":
      return "异常";
    default:
      return status;
  }
}

export function formatCatalogSyncStatusLabel(status: string): string {
  switch (status) {
    case "ok":
      return "成功";
    case "idle":
      return "空闲";
    case "syncing":
      return "同步中";
    case "error":
      return "异常";
    default:
      return status;
  }
}

export function formatWebToolProviderTypeLabel(type: string): string {
  switch (type) {
    case "deepseek":
      return "DeepSeek";
    case "tavily":
      return "Tavily";
    case "exa":
      return "Exa";
    case "brave":
      return "Brave Search";
    case "jina":
      return "Jina Reader";
    case "firecrawl":
      return "Firecrawl";
    case "custom_http":
      return "自定义 HTTP";
    default:
      return type;
  }
}

export function formatWebToolCredentialSourceLabel(source: string): string {
  switch (source) {
    case "direct":
      return "独立托管密钥";
    case "env":
      return "服务端环境变量";
    case "linked_llm_provider":
      return "复用组织模型供应商密钥";
    default:
      return source;
  }
}

export function formatWebToolNameLabel(toolName: string): string {
  switch (toolName) {
    case "web_search":
      return "网页搜索";
    case "web_fetch":
      return "网页抓取";
    default:
      return toolName;
  }
}

export function formatWebToolLogStatusLabel(status: string): string {
  switch (status) {
    case "ok":
      return "成功";
    case "not_found":
      return "网页不可达";
    case "denied":
      return "策略拦截";
    case "error":
      return "失败";
    default:
      return status;
  }
}

export function formatUpgradeStateLabel(state: string | undefined): string {
  switch (state) {
    case "current":
      return "最新";
    case "pending":
      return "待升级";
    case "upgrading":
      return "升级中";
    case "failed":
      return "升级失败";
    default:
      return "最新";
  }
}

export function formatBusyReasonLabel(reason: string): string {
  switch (reason) {
    case "agent_run":
      return "对话运行中";
    case "bot_invoke":
      return "Bot 执行中";
    case "pending_interrupt":
      return "等待人工处理";
    case "pty":
      return "终端活跃";
    case "idle_grace_wait":
      return "空闲静默等待";
    default:
      return reason;
  }
}

export function formatAdminBotStatusLabel(status: string): string {
  switch (status) {
    case "active":
      return "正常";
    case "disabled":
      return "已停用";
    default:
      return status;
  }
}

export function formatAdminBotHealthIssueLabel(issue: string): string {
  switch (issue) {
    case "offline":
      return "掉线";
    case "error":
      return "异常";
    default:
      return issue;
  }
}

export function formatBotTicketStateLabel(state: string): string {
  switch (state) {
    case "person/answer":
      return "待你回答";
    case "person/review":
      return "待验收";
    case "person/delivery":
      return "投递异常";
    case "person/blocked":
      return "受阻";
    case "person/failed":
      return "失败";
    case "working/queued":
      return "排队中";
    case "working":
      return "执行中";
    case "idle":
      return "等待中";
    case "completed":
      return "已完成";
    case "merged":
      return "已合并";
    case "closed":
      return "已关闭";
    case "dropped":
      return "已放弃";
    case "stopped":
      return "已停止";
    default:
      return state;
  }
}

export function getBotTicketStateTone(
  state: string
): "neutral" | "success" | "warn" | "danger" | "accent" {
  switch (state) {
    case "working":
    case "working/queued":
      return "accent";
    case "person/answer":
    case "person/review":
      return "warn";
    case "person/delivery":
    case "person/blocked":
    case "person/failed":
      return "danger";
    case "completed":
    case "merged":
      return "success";
    default:
      return "neutral";
  }
}

export function formatBotEffectKindLabel(kind: string): string {
  switch (kind) {
    case "assessment":
      return "消息评估";
    case "launch":
      return "启动执行器";
    case "delivery":
      return "投递输入";
    case "relay":
      return "状态中继";
    case "notice":
      return "系统通知";
    case "reply":
      return "发送回复";
    case "stop":
      return "停止任务";
    default:
      return kind;
  }
}

export function formatBotOutboxKindLabel(kind: string): string {
  switch (kind) {
    case "acknowledgement":
      return "认领回执";
    case "reply":
      return "回复消息";
    case "attention":
      return "待回答提醒";
    case "notice":
      return "系统通知";
    default:
      return kind;
  }
}

export function formatBotOutboxStatusLabel(status: string): string {
  switch (status) {
    case "pending":
      return "待发送";
    case "sent":
      return "已发送";
    case "dropped":
      return "已丢弃";
    default:
      return status;
  }
}

export function formatBotDecisionKindLabel(kind: string): string {
  switch (kind) {
    case "accept":
      return "派工执行";
    case "ignore":
      return "忽略";
    case "answer":
      return "直接回答";
    case "stop":
      return "停止工单";
    case "unavailable":
      return "不可用";
    default:
      return kind;
  }
}

export function formatBotAssignmentStateLabel(state: string): string {
  switch (state) {
    case "pending":
      return "排队中";
    case "running":
      return "执行中";
    case "ended":
      return "已结束";
    default:
      return state;
  }
}

export function formatBotReportStateLabel(state: string): string {
  switch (state) {
    case "progress":
      return "进展中";
    case "waiting":
      return "等待回复";
    case "ready":
      return "待验收";
    case "blocked":
      return "受阻";
    case "failed":
      return "失败";
    case "dropped":
      return "已放弃";
    default:
      return state;
  }
}

export function formatBotBgJobKindLabel(kind: string): string {
  switch (kind) {
    case "shell":
      return "命令作业";
    case "subagent":
      return "子代理作业";
    default:
      return kind;
  }
}

export function formatBotBgJobStatusLabel(status: string): string {
  switch (status) {
    case "running":
      return "运行中";
    case "completed":
      return "已完成";
    case "failed":
      return "失败";
    case "stopped":
      return "已停止";
    default:
      return status;
  }
}

export function formatBotTraceRoleLabel(role: string): string {
  switch (role) {
    case "router":
      return "Router";
    case "worker":
      return "Worker";
    case "background_job":
      return "后台作业";
    default:
      return role;
  }
}

export function formatBotTraceLevelLabel(level: string): string {
  switch (level) {
    case "info":
      return "信息";
    case "warn":
      return "警告";
    case "error":
      return "错误";
    default:
      return level;
  }
}

export function formatBotRoutineStatusLabel(status: string): string {
  switch (status) {
    case "idle":
      return "空闲";
    case "running":
      return "运行中";
    case "ok":
    case "success":
      return "成功";
    case "failed":
    case "error":
      return "失败";
    default:
      return status;
  }
}
