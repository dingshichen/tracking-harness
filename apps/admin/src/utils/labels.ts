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

const SESSION_DEVICE_LABEL_MAP: Record<string, string> = {
  "Bootstrap Console": "初始化引导控制台",
  "Control Center Portal": "中控门户",
  "Web Workbench": "Web 工作台",
  "Desktop Client": "桌面端",
  "Workbench Client": "工作台客户端",
  "Web Browser": "Web 浏览器"
};

/**
 * 判断登录会话是否为初始化引导会话（兼容历史英文设备名与 sessionKind 属性）。
 * @author ding.shichen
 */
export function isBootstrapSession(session: {
  sessionKind?: "standard" | "bootstrap" | null;
  deviceLabel?: string | null;
}): boolean {
  if (session.sessionKind === "bootstrap") return true;
  const label = session.deviceLabel?.trim() ?? "";
  return label === "Bootstrap Console" || label === "初始化引导控制台";
}

/**
 * 将登录会话设备来源映射为面向用户的简体中文名称，避免裸露英文来源标识。
 * @author ding.shichen
 */
export function formatSessionDeviceLabel(deviceLabel: string | null | undefined): string {
  const clean = deviceLabel?.trim() ?? "";
  if (!clean) return "未知设备";
  return SESSION_DEVICE_LABEL_MAP[clean] ?? clean;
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

export function formatHealthStatusLabel(ok: boolean | undefined, status?: string): string {
  if (ok) return "健康";
  switch (status) {
    case "stopped":
      return "已停止";
    case "starting":
      return "启动中";
    case "error":
      return "异常";
    default:
      return "不可达";
  }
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
      return "Google Gemini 协议";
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
    case "partial":
      return "部分同步成功";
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
    case "llm_stream":
      return "模型生成中";
    case "pending_interrupt":
      return "等待人工处理";
    case "pty":
    case "terminal_active":
      return "终端活跃";
    case "tool_run":
      return "工具执行中";
    case "browser_active":
      return "浏览器活跃";
    case "idle_grace_wait":
      return "空闲静默等待";
    default:
      return /^[a-z0-9_.:-]+$/i.test(reason) ? "任务处理中" : reason;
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
    case "sandbox_unreachable":
      return "沙箱不可达";
    case "sandbox_stopped":
      return "沙箱已停止";
    case "sandbox_error":
      return "沙箱异常";
    case "router_offline":
      return "调度离线";
    case "router_error":
      return "调度异常";
    case "delivery_failed":
      return "投递失败";
    case "effect_failed":
      return "队列失败";
    case "degraded":
      return "运行降级";
    default:
      return /^[a-z0-9_.:-]+$/i.test(issue) ? "运行异常" : issue;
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

export interface AuditActionCategoryOption {
  id: string;
  label: string;
  prefixes: string[];
}

export const AUDIT_ACTION_CATEGORIES: AuditActionCategoryOption[] = [
  { id: "all", label: "全部动作分类", prefixes: [] },
  { id: "auth", label: "认证与会话", prefixes: ["auth."] },
  { id: "users", label: "成员与角色", prefixes: ["user.", "admin.users."] },
  {
    id: "models",
    label: "模型与供应商",
    prefixes: ["provider.", "model.", "model_catalog.", "admin.providers.", "admin.models."]
  },
  {
    id: "policy",
    label: "安全策略",
    prefixes: ["org.", "organization.", "mcp_catalog.", "mcp_oauth."]
  },
  { id: "bots", label: "Bot", prefixes: ["bot.", "group.", "user_dm."] },
  {
    id: "spaces",
    label: "会话空间",
    prefixes: [
      "session_space.",
      "workspace.",
      "sandbox.",
      "runtime.",
      "routine.",
      "session.",
      "cloud_session.",
      "vnc.",
      "browser.",
      "share.",
      "cloud_connection."
    ]
  },
  { id: "quotas", label: "配额", prefixes: ["quota.", "llm."] },
  { id: "web_tools", label: "联网工具", prefixes: ["web_tool."] }
];

const AUDIT_ACTION_LABELS: Record<string, string> = {
  "auth.bootstrap": "初始化组织与管理员",
  "auth.login": "登录账号",
  "auth.logout": "退出登录",
  "auth.refresh": "刷新登录会话",
  "auth.refresh.reuse_detected": "检测到令牌重放异常",
  "auth.sso.authorize": "签发单点登录授权",
  "auth.sso.exchange": "换取单点登录令牌",
  "auth.session.revoke": "吊销登录会话",
  "auth.session.revoke_all": "吊销全部登录会话",
  "auth.session.revoke_org": "吊销组织登录会话",
  "user.create": "创建组织成员",
  "user.update": "更新成员角色或状态",
  "user.profile.update": "更新个人资料",
  "user.password.change": "修改登录密码",
  "org.update": "更新组织安全策略",
  "organization.policy.update": "更新组织安全策略",
  "organization.update": "更新组织配置",
  "provider.org.create": "新增组织供应商",
  "provider.org.update": "更新组织供应商",
  "provider.org.delete": "删除组织供应商",
  "provider.personal.create": "新增个人供应商",
  "provider.personal.update": "更新个人供应商",
  "provider.personal.delete": "删除个人供应商",
  "admin.providers.create": "新增组织供应商",
  "admin.providers.update": "更新组织供应商",
  "admin.providers.delete": "删除组织供应商",
  "model.org.upsert": "保存组织模型配置",
  "model.org.delete": "删除组织模型",
  "model.personal.upsert": "保存个人模型配置",
  "model.personal.delete": "删除个人模型",
  "admin.models.upsert": "保存组织模型配置",
  "admin.models.delete": "删除组织模型",
  "model_catalog.sync": "同步模型元数据目录",
  "quota.upsert": "保存配额规则",
  "quota.delete": "删除配额规则",
  "llm.invoke": "模型网关调用",
  "web_tool.config.update": "更新联网工具策略",
  "web_tool.provider.create": "新增联网供应商",
  "web_tool.provider.update": "更新联网供应商",
  "web_tool.provider.delete": "删除联网供应商",
  "web_tool.provider.check": "检测联网供应商连通性",
  "mcp_catalog.create": "新增推荐 MCP 连接器",
  "mcp_catalog.update": "更新推荐 MCP 连接器",
  "mcp_catalog.delete": "删除推荐 MCP 连接器",
  "mcp_oauth.start": "发起 MCP OAuth 授权",
  "mcp_oauth.complete": "完成 MCP OAuth 授权",
  "mcp_oauth.refresh": "刷新 MCP OAuth 令牌",
  "mcp_oauth.revoke": "撤销 MCP OAuth 授权",
  "bot.create": "创建 Bot",
  "bot.update": "更新 Bot 配置",
  "bot.delete": "删除 Bot",
  "bot.enable": "启用 Bot",
  "bot.disable": "停用 Bot",
  "bot.runtime.inspect": "巡检 Bot 运行状态",
  "bot.ticket.inspect": "查看 Bot 工单详情",
  "bot.deliverable.preview": "预览 Bot 产物文件",
  "bot.deliverable.download": "下载 Bot 产物文件",
  "bot.ticket.stop": "停止 Bot 工单",
  "bot.ticket.retry": "重试 Bot 工单",
  "bot.effect.retry": "重试 Bot 队列任务",
  "bot.effect.discard": "丢弃 Bot 队列任务",
  "bot.sandbox.stop": "停止 Bot 沙箱",
  "bot.sandbox.restart": "重启 Bot 沙箱",
  "bot.router.stop": "中止 Bot Router",
  "user_dm.create": "创建成员私聊",
  "user_dm.delete_history": "清理私聊历史",
  "group.create": "创建群聊",
  "group.delete": "解散群聊",
  "workspace.create": "创建工作区",
  "workspace.rename": "重命名工作区",
  "workspace.delete": "删除工作区",
  "sandbox.stop": "停止沙箱",
  "sandbox.restart": "重启沙箱",
  "sandbox.rollout.start": "启动沙箱滚动升级",
  "session_space.wake": "唤醒会话空间",
  "session_space.stop": "停止会话空间",
  "session_space.restart": "重启会话空间",
  "session_space.delete": "删除会话空间",
  "session_space.upgrade": "平滑升级会话空间",
  "session_space.auto_stop": "自动休眠会话空间",
  "session_space.purge_expired": "清理过期会话空间",
  "session.ephemeral.create": "创建临时会话",
  "session.ephemeral.auto_cleanup": "清理临时会话",
  "session.control.takeover": "接管会话控制",
  "session.takeover.resolve": "结束会话接管",
  "cloud_session.deeplink.denied": "拒绝会话深链访问",
  "vnc.takeover.connect": "连接浏览器接管画面",
  "browser.profile.clear": "清理浏览器 Profile",
  "browser.takeover.open": "开启浏览器人工接管",
  "browser.takeover.close": "结束浏览器人工接管",
  "browser.slot.force_release": "强制释放浏览器槽位",
  "browser.pool.reap": "回收空闲浏览器实例",
  "runtime.session_space.inspect": "巡检会话空间运行数据",
  "runtime.workspace.inspect": "巡检工作区运行数据",
  "runtime.session.inspect": "查看会话消息回放",
  "runtime.session.abort": "中止运行中会话",
  "runtime.session.archive": "归档会话",
  "runtime.session.delete": "删除会话",
  "routine.rotate_secret": "轮换例行任务密钥",
  "share.create": "创建组织分享",
  "share.view": "查看组织分享",
  "share.revoke": "撤销组织分享",
  "cloud_connection.oauth.start": "发起云端连接授权",
  "cloud_connection.oauth.complete": "完成云端连接授权",
  "cloud_connection.pat.connect": "绑定云端访问令牌",
  "cloud_connection.disconnect": "断开云端连接"
};

export function formatAuditActionLabel(action: string): string {
  const mapped = AUDIT_ACTION_LABELS[action];
  if (mapped) return mapped;
  if (action.startsWith("admin.providers.")) return "管理组织供应商";
  if (action.startsWith("admin.models.")) return "管理组织模型";
  if (action.startsWith("provider.")) return "管理模型供应商";
  if (action.startsWith("model.")) return "管理模型配置";
  if (action.startsWith("organization.") || action.startsWith("org.")) return "更新组织配置";
  if (action.startsWith("auth.")) return "认证与会话操作";
  if (action.startsWith("user.")) return "成员账号操作";
  if (action.startsWith("bot.")) return "Bot 运维操作";
  if (action.startsWith("session_space.") || action.startsWith("workspace.") || action.startsWith("sandbox.")) {
    return "会话空间运维操作";
  }
  if (action.startsWith("browser.")) return "浏览器池操作";
  if (action.startsWith("quota.")) return "配额规则操作";
  if (action.startsWith("web_tool.")) return "联网工具操作";
  if (action.startsWith("runtime.")) return "运行数据巡检操作";
  if (action.startsWith("mcp_")) return "MCP 连接器操作";
  return action;
}

export function formatAuditTargetTypeLabel(targetType: string): string {
  switch (targetType) {
    case "organization":
    case "org":
      return "组织";
    case "user":
    case "member":
      return "成员";
    case "auth_session":
    case "session":
      return "会话";
    case "sso_auth_code":
      return "单点登录授权码";
    case "provider":
    case "llm_provider":
      return "供应商";
    case "model":
    case "llm_model":
      return "模型";
    case "model_catalog":
      return "模型目录";
    case "quota":
    case "quota_rule":
      return "配额规则";
    case "bot":
      return "Bot";
    case "bot_ticket":
      return "Bot 工单";
    case "bot_effect":
      return "Bot 队列";
    case "session_space":
      return "会话空间";
    case "workspace":
      return "工作区";
    case "sandbox":
      return "沙箱";
    case "browser_pool":
      return "浏览器池";
    case "browser_slot":
      return "浏览器槽位";
    case "browser_lease":
      return "浏览器租约";
    case "browser_profile":
      return "浏览器 Profile";
    case "routine":
      return "例行任务";
    case "web_tool_provider":
      return "联网供应商";
    case "web_tool_config":
      return "联网策略";
    case "mcp_catalog":
      return "MCP 连接器";
    case "share":
      return "组织分享";
    default:
      return targetType;
  }
}

const AUDIT_DETAIL_KEY_LABELS: Record<string, string> = {
  changedFields: "变更字段",
  updatedFields: "更新字段",
  reason: "原因",
  trigger: "触发原因",
  role: "角色",
  orgRole: "组织角色",
  platformRole: "平台身份",
  isPlatformAdmin: "是否平台管理员",
  status: "状态",
  spaceStatus: "空间状态",
  enabled: "是否启用",
  email: "邮箱",
  name: "名称",
  orgName: "组织名称",
  displayName: "姓名",
  label: "显示名称",
  title: "标题",
  remark: "备注",
  type: "类型",
  kind: "类型",
  key: "键名",
  scope: "作用域",
  scopeKind: "作用域类型",
  scopeId: "作用域 ID",
  providerId: "供应商 ID",
  providerType: "协议类型",
  baseUrl: "Base URL",
  apiKeyEnv: "密钥环境变量",
  rotatedKey: "已轮换密钥",
  clearedKey: "已清除密钥",
  modelId: "模型 ID",
  modelKey: "模型标识",
  catalogModelId: "关联目录模型",
  visibility: "可见范围",
  grantedUserIds: "授权成员",
  supportsVision: "支持读图",
  supportsReasoning: "支持推理",
  supportsImageGeneration: "支持生图",
  supportsVideoGeneration: "支持生视频",
  reasoningEffort: "推理强度",
  supportedReasoningEfforts: "支持的推理强度",
  contextWindowTokens: "上下文窗口",
  maxOutputTokens: "最大输出 Token",
  inputPricePerMtok: "输入单价（/Mtok）",
  outputPricePerMtok: "输出单价（/Mtok）",
  currency: "币种",
  totalModels: "模型总数",
  sources: "同步来源",
  billingSource: "计费来源",
  inputTokens: "输入 Token",
  outputTokens: "输出 Token",
  ttftMs: "首字延迟（ms）",
  botId: "Bot ID",
  botName: "Bot 名称",
  botCount: "Bot 数",
  botModelId: "Bot 执行模型",
  botReasoningEffort: "Bot 推理强度",
  botRouterModelId: "Bot 调度模型",
  botRouterReasoningEffort: "Bot 调度推理强度",
  botMaxWorkers: "单 Bot 并行上限",
  autoPermissionClassifierModelId: "自动模式判定模型",
  defaultImageModelId: "默认生图模型",
  defaultVideoModelId: "默认生视频模型",
  ownerUserId: "所属成员 ID",
  peerUserId: "对话成员 ID",
  dmSessionId: "私聊会话 ID",
  runtimeSpaceId: "运行空间 ID",
  removedDmSessions: "清理私聊会话数",
  deletedByAdmin: "管理员代删",
  ticketId: "工单 ID",
  runId: "运行 ID",
  sessionId: "会话 ID",
  workspaceId: "工作区 ID",
  spaceId: "空间 ID",
  sandboxId: "沙箱 ID",
  slotId: "浏览器实例 ID",
  targetType: "目标类型",
  targetId: "目标对象",
  targetOrgId: "目标组织 ID",
  targetUserId: "目标成员 ID",
  period: "周期",
  periodTimeZone: "统计时区",
  maxCostUsd: "费用上限（USD）",
  maxTokens: "Token 上限",
  maxTotalTokens: "Token 上限",
  defaultPermissionMode: "默认权限模式",
  previousDefaultPermissionMode: "原默认权限模式",
  allowedPermissionModes: "允许的权限模式",
  previousAllowedPermissionModes: "原允许的权限模式",
  confirmBypassPermissions: "高危跳过权限确认",
  bypassPermissionsConfirmed: "跳过权限风险已确认",
  confirmationResult: "风险确认结果",
  deniedTools: "强制禁用工具",
  maxSandboxes: "最大保留会话空间数",
  maxRetainedSessionSpaces: "最大保留会话空间数",
  maxRunningSandboxes: "最大同时运行会话空间数",
  maxRunningSessionSpaces: "最大同时运行会话空间数",
  retentionDays: "会话空间保留天数",
  sessionSpaceRetentionDays: "会话空间保留天数",
  sessionSpaceIdleTimeoutMinutes: "闲置自动停止（分钟）",
  maxBrowserSlots: "最大浏览器并发数",
  currentMaxBrowserSlots: "当前浏览器并发上限",
  requestedMaxBrowserSlots: "申请浏览器并发上限",
  browserLeaseIdleTimeoutSec: "浏览器闲置回收（秒）",
  browserTakeoverTimeoutSec: "人工接管超时（秒）",
  sandboxImage: "默认沙箱镜像",
  systemInstructionsPrefix: "前置系统提示词",
  targetImage: "目标镜像",
  targetImageId: "目标镜像摘要",
  upgradedCount: "已升级数",
  pendingBusyCount: "忙碌待升级数",
  failedCount: "失败数",
  outcome: "执行结果",
  busyReasons: "忙碌原因",
  idleTimeoutMs: "闲置超时（ms）",
  lastActiveAt: "最近活跃时间",
  ephemeral: "临时会话",
  live: "实时状态",
  stopped: "已停止",
  destroyed: "已销毁",
  released: "已释放",
  reaped: "已回收数",
  controlEpoch: "控制纪元",
  interruptId: "中断 ID",
  resolution: "处理结果",
  deadlineAt: "截止时间",
  clearedBeforeSeq: "清理前序号",
  searchEnabled: "开放网页搜索",
  fetchEnabled: "开放网页抓取",
  defaultSearchProviderId: "默认搜索供应商",
  defaultFetchProviderId: "默认抓取供应商",
  credentialSource: "密钥来源",
  linkedLlmProviderId: "关联模型供应商",
  ok: "检测通过",
  callSource: "调用来源",
  mcpServerId: "MCP 服务 ID",
  serverName: "服务名称",
  transport: "传输协议",
  category: "分类",
  envKeys: "环境变量键",
  headerKeys: "请求头键",
  accountLogin: "关联账号",
  tokenMasked: "令牌掩码",
  authMethod: "认证方式",
  passwordReset: "是否重置密码",
  revokeOtherSessions: "下线其他设备",
  hasRefreshToken: "包含刷新令牌",
  redirectUri: "回调地址",
  expiresAt: "过期时间",
  familyId: "令牌族 ID",
  byPlatformAdminOrgId: "平台管理员来源组织",
  affectedOrgIds: "受影响组织",
  profileSaved: "资料已保存",
  userCount: "成员数",
  viewCount: "查看次数",
  path: "路径",
  httpStatus: "HTTP 状态码",
  errorCode: "错误码",
  requestId: "请求 ID",
  error: "错误信息",
  message: "说明",
  clientType: "客户端类型",
  deviceLabel: "设备标识",
  revokedSessions: "吊销会话数",
  count: "数量",
  latencyMs: "耗时（ms）"
};

export function formatAuditDetailKeyLabel(key: string): string {
  return AUDIT_DETAIL_KEY_LABELS[key] ?? key;
}

const AUDIT_REASON_LABELS: Record<string, string> = {
  webhook_disabled: "未启用 Webhook",
  forbidden: "权限不足",
  unauthorized: "未授权",
  quota_exceeded: "配额超限",
  invalid_credentials: "凭据无效",
  not_found: "对象不存在",
  refresh_token_reuse: "检测到刷新令牌重放",
  concurrent_rotation_conflict: "并发刷新令牌冲突",
  bypass_permissions_confirmation_required: "启用跳过权限缺少高危风险确认",
  invalid_refresh_token: "刷新令牌无效或已被吊销",
  session_revoked: "登录会话已被吊销",
  session_expired: "登录会话已过期",
  user_disabled: "账号已被禁用",
  no_active_organization: "成员未加入任何可用组织",
  org_access_denied: "无目标组织访问权限",
  org_suspended: "目标组织已暂停",
  platform_admin_required_to_raise_max_browser_slots: "提高浏览器并发上限需要平台管理员权限"
};

const AUDIT_CONFIRMATION_RESULT_LABELS: Record<string, string> = {
  confirmed: "已确认",
  not_required: "无需确认",
  rejected: "未确认（已拦截）"
};

const AUDIT_OUTCOME_LABELS: Record<string, string> = {
  upgraded: "已完成升级",
  queued_pending: "已排入空闲升级队列",
  already_current: "已是最新版本",
  failed: "升级失败"
};

const AUDIT_CLIENT_TYPE_LABELS: Record<string, string> = {
  web: "Web 工作台",
  desktop: "桌面端",
  admin: "中控管理台",
  cli: "CLI"
};

const AUDIT_SCOPE_LABELS: Record<string, string> = {
  org: "组织",
  personal: "个人"
};

function formatAuditGenericStatusLabel(status: string, action?: string): string {
  if (action?.startsWith("user.")) return formatUserStatusLabel(status);
  if (action?.startsWith("bot.")) return formatAdminBotStatusLabel(status);
  if (action?.startsWith("session_space.") || action?.startsWith("sandbox.")) {
    return formatSandboxStatusLabel(status);
  }
  if (action?.startsWith("web_tool.")) return formatWebToolLogStatusLabel(status);
  switch (status) {
    case "active":
      return "正常";
    case "disabled":
      return "已禁用";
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
    case "revoked":
      return "已吊销";
    case "ok":
    case "success":
      return "成功";
    case "denied":
      return "已拒绝";
    case "failed":
    case "error":
      return "失败";
    case "quota_rejected":
      return "配额超限";
    default:
      return status;
  }
}

function formatSingleAuditDetailValue(key: string, val: string, action?: string): string {
  switch (key) {
    case "period":
      return formatQuotaPeriodLabel(val);
    case "targetType": {
      const quotaMapped = formatQuotaTargetTypeLabel(val);
      if (quotaMapped !== val) return quotaMapped;
      return formatAuditTargetTypeLabel(val);
    }
    case "role":
    case "orgRole":
      return formatOrgRoleLabel(val);
    case "platformRole":
      return formatPlatformRoleLabel(val);
    case "status":
      return formatAuditGenericStatusLabel(val, action);
    case "spaceStatus":
      return formatSandboxStatusLabel(val);
    case "visibility":
      return formatModelVisibilityLabel(val);
    case "providerType":
      return action?.startsWith("web_tool.")
        ? formatWebToolProviderTypeLabel(val)
        : formatProviderTypeLabel(val);
    case "type":
      if (action?.startsWith("web_tool.")) return formatWebToolProviderTypeLabel(val);
      if (action?.startsWith("provider.") || action?.startsWith("admin.providers.")) {
        return formatProviderTypeLabel(val);
      }
      return val;
    case "scope":
      return AUDIT_SCOPE_LABELS[val] ?? val;
    case "scopeKind":
      return formatBrowserScopeKindLabel(val);
    case "billingSource":
      return formatBillingSourceLabel(val);
    case "credentialSource":
      return formatWebToolCredentialSourceLabel(val);
    case "defaultPermissionMode":
    case "previousDefaultPermissionMode":
    case "allowedPermissionModes":
    case "previousAllowedPermissionModes":
      return formatPermissionModeLabel(val);
    case "confirmationResult":
      return AUDIT_CONFIRMATION_RESULT_LABELS[val] ?? val;
    case "reasoningEffort":
    case "supportedReasoningEfforts":
    case "botReasoningEffort":
    case "botRouterReasoningEffort":
      return formatReasoningEffortLabel(val);
    case "transport":
      return formatMcpTransportLabel(val);
    case "category":
      return formatMcpCategoryLabel(val);
    case "busyReasons":
      return formatBusyReasonLabel(val);
    case "changedFields":
    case "updatedFields":
      return formatAuditDetailKeyLabel(val);
    case "outcome":
      return AUDIT_OUTCOME_LABELS[val] ?? val;
    case "clientType":
      return AUDIT_CLIENT_TYPE_LABELS[val] ?? val;
    case "reason":
    case "trigger":
      return AUDIT_REASON_LABELS[val] ?? val;
    default:
      return val;
  }
}

/**
 * 结合审计详情字段名与动作类型，将结构化详情值映射为面向管理员的中文可读文本。
 * @author ding.shichen
 */
export function formatAuditDetailValue(key: string, val: unknown, action?: string): string {
  if (val === null || val === undefined) return "—";
  if (typeof val === "boolean") return val ? "是" : "否";
  if (typeof val === "number") return String(val);
  if (typeof val === "string") {
    return val.trim() ? formatSingleAuditDetailValue(key, val, action) : "—";
  }
  if (Array.isArray(val)) {
    if (val.length === 0) return "—";
    return val
      .map((item) =>
        typeof item === "string"
          ? formatSingleAuditDetailValue(key, item, action)
          : typeof item === "object"
            ? JSON.stringify(item)
            : String(item)
      )
      .join("、");
  }
  return JSON.stringify(val);
}
