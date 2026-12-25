import type React from "react";
import {
  BarChart3,
  Blocks,
  BookOpen,
  Cpu,
  FileText,
  FolderKanban,
  GitBranch,
  MessageSquare,
  Plug,
  Server,
  Shield,
  SlidersHorizontal,
  User
} from "lucide-react";
import {
  filterCloudAllowedMcpServers,
  findHighlightRanges,
  type EffectiveCatalogResponse,
  type HarnessSettings,
  type MemoryFileSummary,
  type SearchMatchRange,
  type SkillSummary
} from "@tracking-harness/protocol";
import type { SettingsSection } from "../../store/useHarnessStore.js";

export type SettingsGroupId = "preferences" | "workspace" | "customize";

export type SettingsMenuId =
  | "appearance"
  | "account"
  | "usage"
  | "projects"
  | "providers"
  | "permissions"
  | "session"
  | "worktree"
  | "gateway"
  | "instructions"
  | "skills"
  | "mcp"
  | "plugins";

export interface SettingsGroupMeta {
  id: SettingsGroupId;
  label: string;
}

export interface SettingsMenuMeta {
  id: SettingsMenuId;
  groupId: SettingsGroupId;
  label: string;
  title: string;
  Icon: React.FC<{ className?: string }>;
  controlCenterOnly?: boolean;
}

export interface SettingsVisibilityContext {
  isControlCenterMode: boolean;
  isDesktop: boolean;
  hasSettings: boolean;
  isCloudMode?: boolean;
}

export interface SettingsSearchContext extends SettingsVisibilityContext {
  settings: HarnessSettings | null;
  effectiveCatalog: EffectiveCatalogResponse | null;
  skills: SkillSummary[];
  memories: MemoryFileSummary[];
}

export interface SettingsSearchItem {
  id: string;
  menuId: SettingsMenuId;
  anchorId?: string;
  title: string;
  description?: string;
  keywords: string[];
  badge?: string;
  isVisible?: (ctx: SettingsSearchContext) => boolean;
}

export interface SettingsSearchHit {
  id: string;
  menuId: SettingsMenuId;
  groupId: SettingsGroupId;
  groupLabel: string;
  menuLabel: string;
  anchorId?: string;
  title: string;
  description?: string;
  badge?: string;
  titleRanges: SearchMatchRange[];
  score: number;
}

export const SETTINGS_GROUPS: readonly SettingsGroupMeta[] = [
  { id: "preferences", label: "偏好设置" },
  { id: "workspace", label: "智能体与工作区" },
  { id: "customize", label: "自定义与扩展" }
];

export const SETTINGS_MENUS: readonly SettingsMenuMeta[] = [
  {
    id: "appearance",
    groupId: "preferences",
    label: "常规与外观",
    title: "常规与外观",
    Icon: SlidersHorizontal
  },
  {
    id: "account",
    groupId: "preferences",
    label: "账户与安全",
    title: "账户与安全",
    Icon: User,
    controlCenterOnly: true
  },
  {
    id: "usage",
    groupId: "preferences",
    label: "用量与配额",
    title: "用量与配额",
    Icon: BarChart3,
    controlCenterOnly: true
  },
  {
    id: "projects",
    groupId: "workspace",
    label: "项目管理",
    title: "项目管理",
    Icon: FolderKanban
  },
  {
    id: "providers",
    groupId: "workspace",
    label: "模型与供应商",
    title: "模型与供应商",
    Icon: Cpu
  },
  {
    id: "permissions",
    groupId: "workspace",
    label: "权限与规则",
    title: "权限与规则",
    Icon: Shield
  },
  {
    id: "session",
    groupId: "workspace",
    label: "对话与上下文",
    title: "对话与上下文",
    Icon: MessageSquare
  },
  {
    id: "worktree",
    groupId: "workspace",
    label: "Git Worktree",
    title: "Git Worktree",
    Icon: GitBranch
  },
  {
    id: "gateway",
    groupId: "workspace",
    label: "网关与连接",
    title: "网关与连接",
    Icon: Server
  },
  {
    id: "instructions",
    groupId: "customize",
    label: "指令与记忆",
    title: "指令与记忆",
    Icon: FileText
  },
  {
    id: "skills",
    groupId: "customize",
    label: "Skills",
    title: "Skills",
    Icon: BookOpen
  },
  {
    id: "mcp",
    groupId: "customize",
    label: "MCP 连接器",
    title: "MCP 连接器",
    Icon: Plug
  },
  {
    id: "plugins",
    groupId: "customize",
    label: "插件",
    title: "插件",
    Icon: Blocks
  }
];

const MENU_BY_ID = new Map<SettingsMenuId, SettingsMenuMeta>(
  SETTINGS_MENUS.map((m) => [m.id, m])
);
const GROUP_BY_ID = new Map<SettingsGroupId, SettingsGroupMeta>(
  SETTINGS_GROUPS.map((g) => [g.id, g])
);

function resolveMenuMetaForContext(
  menu: SettingsMenuMeta,
  ctx?: Pick<SettingsVisibilityContext, "isCloudMode">
): SettingsMenuMeta {
  if (menu.id === "mcp" && ctx?.isCloudMode) {
    return {
      ...menu,
      label: "连接",
      title: "连接"
    };
  }
  return menu;
}

export function getVisibleSettingsMenus(
  ctx: Pick<SettingsVisibilityContext, "isControlCenterMode" | "isCloudMode">
): SettingsMenuMeta[] {
  return SETTINGS_MENUS.filter(
    (m) =>
      (!m.controlCenterOnly || ctx.isControlCenterMode) &&
      !(ctx.isCloudMode && (m.id === "worktree" || m.id === "projects"))
  ).map((m) => resolveMenuMetaForContext(m, ctx));
}

export function getSettingsMenuMeta(
  menuId: SettingsMenuId,
  ctx?: Pick<SettingsVisibilityContext, "isCloudMode">
): SettingsMenuMeta {
  const found = MENU_BY_ID.get(menuId) ?? SETTINGS_MENUS[0]!;
  return resolveMenuMetaForContext(found, ctx);
}

export function getDefaultSettingsMenu(
  ctx: Pick<SettingsVisibilityContext, "isControlCenterMode" | "hasSettings">
): SettingsMenuId {
  if (!ctx.isControlCenterMode && !ctx.hasSettings) {
    return "gateway";
  }
  return "appearance";
}

export function mapFocusSectionToMenu(
  section: SettingsSection | null,
  ctx: Pick<SettingsVisibilityContext, "isControlCenterMode">
): { menuId: SettingsMenuId; anchorId?: string } | null {
  if (!section) return null;
  switch (section) {
    case "appearance":
      return { menuId: "appearance" };
    case "account":
      return { menuId: ctx.isControlCenterMode ? "account" : "appearance" };
    case "usage":
      return { menuId: ctx.isControlCenterMode ? "usage" : "appearance" };
    case "usageHeatmap":
      return {
        menuId: ctx.isControlCenterMode ? "usage" : "appearance",
        anchorId: ctx.isControlCenterMode ? "usage-heatmap" : undefined
      };
    case "projects":
      return { menuId: "projects", anchorId: "projects-manager" };
    case "providers":
      return { menuId: "providers" };
    case "permissions":
      return { menuId: "permissions" };
    case "compaction":
      return { menuId: "session", anchorId: "session-compaction" };
    case "trace":
      return { menuId: "session", anchorId: "session-trace" };
    case "autoArchive":
      return { menuId: "session", anchorId: "session-auto-archive" };
    case "worktree":
      return { menuId: "worktree", anchorId: "worktree-preferences" };
    case "gateway":
      return { menuId: "gateway", anchorId: "gateway-connection" };
    case "instructions":
      return { menuId: "instructions", anchorId: "customize-instructions" };
    case "skills":
      return { menuId: "skills", anchorId: "customize-skills" };
    case "mcp":
      return { menuId: "mcp", anchorId: "mcp-connectors" };
    case "plugins":
      return { menuId: "plugins", anchorId: "plugins-packs" };
    default:
      return null;
  }
}

const STATIC_SEARCH_ITEMS: readonly SettingsSearchItem[] = [
  {
    id: "projects-manager",
    menuId: "projects",
    anchorId: "projects-manager",
    title: "项目管理与关联工作目录",
    keywords: [
      "project",
      "projects",
      "workspace",
      "directory",
      "folder",
      "项目",
      "项目管理",
      "工作目录",
      "目录",
      "主目录",
      "重命名",
      "删除项目"
    ],
    isVisible: (ctx) => !ctx.isCloudMode
  },
  {
    id: "appearance-theme",
    menuId: "appearance",
    anchorId: "appearance-theme",
    title: "主题模式",
    keywords: ["theme", "appearance", "dark", "light", "system", "深色", "浅色", "夜间", "外观", "皮肤"]
  },
  {
    id: "appearance-font-size",
    menuId: "appearance",
    anchorId: "appearance-font-size",
    title: "正文字号大小",
    keywords: ["font", "size", "scale", "typography", "字号", "字体", "大小", "缩放"]
  },
  {
    id: "appearance-view-density",
    menuId: "appearance",
    anchorId: "appearance-view-density",
    title: "对话视图密度",
    keywords: ["density", "view", "summary", "normal", "verbose", "ctrl+o", "视图密度", "密度", "摘要", "标准", "详细", "折叠", "展开"]
  },
  {
    id: "appearance-send-shortcut",
    menuId: "appearance",
    anchorId: "appearance-send-shortcut",
    title: "消息发送快捷键",
    keywords: ["shortcut", "send", "enter", "ctrl+enter", "ime", "快捷键", "回车", "发送"]
  },
  {
    id: "appearance-notifications",
    menuId: "appearance",
    anchorId: "appearance-notifications",
    title: "系统通知",
    keywords: ["notification", "alert", "bell", "mute", "通知", "提醒", "桌面通知", "系统通知", "任务状态通知", "免打扰"]
  },
  {
    id: "appearance-prevent-sleep",
    menuId: "appearance",
    anchorId: "appearance-prevent-sleep",
    title: "运行时防止系统休眠",
    keywords: ["sleep", "awake", "desktop", "休眠", "唤醒", "防休眠", "桌面端"],
    isVisible: (ctx) => ctx.isDesktop
  },
  {
    id: "appearance-app-update",
    menuId: "appearance",
    anchorId: "appearance-app-update",
    title: "应用更新与版本检查",
    keywords: [
      "update",
      "upgrade",
      "version",
      "release",
      "auto update",
      "更新",
      "升级",
      "版本",
      "自动更新",
      "检查更新",
      "手动更新",
      "桌面端"
    ],
    isVisible: (ctx) => ctx.isDesktop
  },
  {
    id: "account-profile",
    menuId: "account",
    anchorId: "account-profile",
    title: "个人资料与当前组织",
    keywords: ["account", "profile", "avatar", "org", "organization", "logout", "账户", "账号", "头像", "组织", "资料", "名称", "退出"],
    isVisible: (ctx) => ctx.isControlCenterMode
  },
  {
    id: "account-sessions",
    menuId: "account",
    anchorId: "account-sessions",
    title: "活跃设备会话",
    keywords: ["session", "device", "security", "revoke", "ip", "设备", "会话", "安全", "吊销"],
    isVisible: (ctx) => ctx.isControlCenterMode
  },
  {
    id: "usage-heatmap",
    menuId: "usage",
    anchorId: "usage-heatmap",
    title: "Tokens 消耗热力图",
    keywords: [
      "heatmap",
      "token",
      "tokens",
      "usage",
      "cache",
      "热力图",
      "消耗",
      "真实消耗",
      "缓存命中率",
      "用量"
    ],
    isVisible: (ctx) => ctx.isControlCenterMode
  },
  {
    id: "usage-quotas",
    menuId: "usage",
    anchorId: "usage-quotas",
    title: "个人配额与用量统计",
    keywords: ["usage", "quota", "token", "cost", "usd", "billing", "用量", "配额", "预算", "费用", "统计", "日志"],
    isVisible: (ctx) => ctx.isControlCenterMode
  },
  {
    id: "providers-org-models",
    menuId: "providers",
    anchorId: "providers-org-models",
    title: "组织托管模型",
    keywords: ["model", "org", "gateway", "llm", "模型", "组织模型", "托管"],
    isVisible: (ctx) => ctx.isControlCenterMode
  },
  {
    id: "providers-org-web-tools",
    menuId: "providers",
    anchorId: "providers-org-web-tools",
    title: "组织联网工具",
    keywords: ["web", "search", "fetch", "联网", "网页搜索", "网页抓取"],
    isVisible: (ctx) => ctx.isControlCenterMode && Boolean(ctx.effectiveCatalog?.webTools)
  },
  {
    id: "providers-local-custom",
    menuId: "providers",
    anchorId: "providers-local-custom",
    title: "模型供应商与模型列表",
    keywords: [
      "provider",
      "api key",
      "baseurl",
      "openai",
      "openai-responses",
      "responses",
      "completions",
      "anthropic",
      "google-genai",
      "gemini",
      "deepseek",
      "mock",
      "catalog",
      "供应商",
      "模型",
      "密钥",
      "直连"
    ],
    isVisible: (ctx) => ctx.hasSettings && !(ctx.isControlCenterMode && ctx.isCloudMode)
  },
  {
    id: "permissions-default-mode",
    menuId: "permissions",
    anchorId: "permissions-default-mode",
    title: "默认权限模式",
    keywords: ["permission", "mode", "auto", "ask", "plan", "code", "权限", "审批", "默认模式"],
    isVisible: (ctx) => ctx.hasSettings
  },
  {
    id: "permissions-org-denied",
    menuId: "permissions",
    anchorId: "permissions-org-denied",
    title: "组织策略禁用列表",
    keywords: ["denied", "policy", "org", "禁用", "策略", "组织禁用"],
    isVisible: (ctx) => ctx.hasSettings && Boolean(ctx.effectiveCatalog?.policy?.deniedTools?.length)
  },
  {
    id: "permissions-tool-rules",
    menuId: "permissions",
    anchorId: "permissions-tool-rules",
    title: "按工具权限规则（允许 / 询问 / 拒绝）",
    keywords: ["allow", "ask", "deny", "rule", "tool", "wildcard", "规则", "允许", "询问", "拒绝", "通配符"],
    isVisible: (ctx) => ctx.hasSettings
  },
  {
    id: "session-compaction",
    menuId: "session",
    anchorId: "session-compaction",
    title: "上下文压缩阈值与预留缓冲",
    keywords: ["compact", "compaction", "autocompact", "buffer", "threshold", "context", "压缩", "上下文", "阈值", "缓冲"],
    isVisible: (ctx) => ctx.hasSettings
  },
  {
    id: "session-auto-archive",
    menuId: "session",
    anchorId: "session-auto-archive",
    title: "对话自动归档策略",
    keywords: ["archive", "autoarchive", "inactive", "pinned", "归档", "自动归档", "天数", "置顶"],
    isVisible: (ctx) => ctx.hasSettings
  },
  {
    id: "session-trace",
    menuId: "session",
    anchorId: "session-trace",
    title: "执行追踪与分析（深度追踪开关）",
    keywords: ["trace", "debug", "prompt", "tool", "log", "追踪", "深度追踪", "提示词", "分析", "日志", "耗时"],
    isVisible: (ctx) => ctx.hasSettings
  },
  {
    id: "worktree-preferences",
    menuId: "worktree",
    anchorId: "worktree-preferences",
    title: "Git Worktree 隔离偏好",
    keywords: ["git", "worktree", "branch", "prefix", "隔离", "分支", "前缀"],
    isVisible: (ctx) => ctx.hasSettings
  },
  {
    id: "remote-control-default",
    menuId: "worktree",
    anchorId: "worktree-preferences",
    title: "默认允许远程接管",
    keywords: ["remote", "remote control", "takeover", "远程接管", "接管", "控制权", "跨设备"],
    isVisible: (ctx) => ctx.hasSettings
  },
  {
    id: "gateway-connection",
    menuId: "gateway",
    anchorId: "gateway-connection",
    title: "网关与连接配置",
    keywords: ["gateway", "server", "url", "daemon", "control center", "网关", "中控", "守护进程", "连接", "地址"]
  },
  {
    id: "customize-instructions",
    menuId: "instructions",
    anchorId: "customize-instructions",
    title: "自定义系统指令",
    keywords: ["instruction", "system", "prompt", "customize", "指令", "提示词", "系统指令", "风格"]
  },
  {
    id: "customize-memory",
    menuId: "instructions",
    anchorId: "customize-memory",
    title: "记忆文件（AGENTS.md / MEMORY.md）",
    keywords: ["memory", "agents.md", "memory.md", "记忆", "记忆文件"]
  },
  {
    id: "customize-skills",
    menuId: "skills",
    anchorId: "customize-skills",
    title: "Skills 技能管理",
    keywords: ["skill", "skills", "skill.md", "技能", "能力"]
  },
  {
    id: "mcp-connectors",
    menuId: "mcp",
    anchorId: "mcp-connectors",
    title: "MCP 连接器与 OAuth 授权",
    keywords: ["mcp", "connector", "stdio", "sse", "http", "oauth", "template", "连接器", "模板", "测试"],
    isVisible: (ctx) => ctx.hasSettings && !ctx.isCloudMode
  },
  {
    id: "cloud-connections",
    menuId: "mcp",
    anchorId: "cloud-connections",
    title: "一键连接（GitHub）",
    keywords: ["connection", "connections", "github", "连接", "一键连接"],
    isVisible: (ctx) => Boolean(ctx.isCloudMode || (ctx.isControlCenterMode && ctx.hasSettings))
  },
  {
    id: "plugins-packs",
    menuId: "plugins",
    anchorId: "plugins-packs",
    title: "插件与能力包",
    keywords: ["plugin", "plugins", "bundle", "插件", "能力包"],
    isVisible: (ctx) => ctx.hasSettings && !ctx.isCloudMode
  },
  {
    id: "cloud-plugins-packs",
    menuId: "plugins",
    anchorId: "plugins-packs",
    title: "插件与能力包",
    keywords: ["plugin", "plugins", "bundle", "插件", "能力包"],
    isVisible: (ctx) => ctx.hasSettings && Boolean(ctx.isCloudMode)
  }
];

function buildDynamicSearchItems(ctx: SettingsSearchContext): SettingsSearchItem[] {
  const items: SettingsSearchItem[] = [];
  const seen = new Set<string>();

  for (const prov of ctx.settings?.providers ?? []) {
    const id = `dyn-prov-${prov.id}`;
    if (seen.has(id)) continue;
    seen.add(id);
    items.push({
      id,
      menuId: "providers",
      anchorId: ctx.isControlCenterMode ? "providers-local-custom" : undefined,
      title: prov.name,
      description: `模型供应商（${prov.type}${prov.baseUrl ? ` · ${prov.baseUrl}` : ""}）`,
      keywords: [prov.name, prov.type, prov.baseUrl ?? "", "供应商", "provider"],
      badge: "供应商"
    });
  }

  for (const model of ctx.settings?.models ?? []) {
    const id = `dyn-model-${model.id}`;
    if (seen.has(id)) continue;
    seen.add(id);
    items.push({
      id,
      menuId: "providers",
      anchorId: ctx.isControlCenterMode ? "providers-local-custom" : undefined,
      title: model.label || model.model,
      description: `已配置模型 · ${model.model}`,
      keywords: [model.label, model.model, model.provider, "model", "模型"],
      badge: "模型"
    });
  }

  if (ctx.isControlCenterMode) {
    for (const model of ctx.effectiveCatalog?.models ?? []) {
      if (model.scope !== "org") continue;
      const id = `dyn-org-model-${model.id}`;
      if (seen.has(id)) continue;
      seen.add(id);
      items.push({
        id,
        menuId: "providers",
        anchorId: "providers-org-models",
        title: model.label,
        description: `组织托管模型 · ${model.providerName} (${model.modelKey})`,
        keywords: [model.label, model.modelKey, model.providerName, "组织模型", "model"],
        badge: "组织模型"
      });
    }
  }

  const visibleMcpServers = ctx.isCloudMode
    ? filterCloudAllowedMcpServers(ctx.settings?.mcpServers ?? [])
    : (ctx.settings?.mcpServers ?? []);

  for (const srv of visibleMcpServers) {
    const id = `dyn-mcp-${srv.id}`;
    if (seen.has(id)) continue;
    seen.add(id);
    items.push({
      id,
      menuId: "mcp",
      anchorId: "mcp-connectors",
      title: srv.name,
      description: ctx.isCloudMode ? "GitHub 连接" : (srv.description || `MCP 连接器（${srv.transport}）`),
      keywords: ctx.isCloudMode
        ? [srv.name, "github", "连接"]
        : [srv.name, srv.description ?? "", srv.transport, srv.command ?? "", srv.url ?? "", "mcp", "连接器"],
      badge: ctx.isCloudMode ? "连接" : "MCP"
    });
  }

  const allowedMcpIds = new Set(visibleMcpServers.map((s) => s.id));
  for (const plugin of ctx.settings?.plugins ?? []) {
    const id = `dyn-plugin-${plugin.id}`;
    if (seen.has(id)) continue;
    seen.add(id);
    const pluginMcpCount = ctx.isCloudMode
      ? plugin.mcpServerIds.filter((mcpId) => allowedMcpIds.has(mcpId)).length
      : plugin.mcpServerIds.length;
    items.push({
      id,
      menuId: "plugins",
      anchorId: "plugins-packs",
      title: plugin.name,
      description:
        plugin.description ||
        (ctx.isCloudMode && pluginMcpCount === 0
          ? `插件能力包（${plugin.skills.length} Skills）`
          : `插件能力包（${plugin.skills.length} Skills · ${pluginMcpCount} ${ctx.isCloudMode ? "连接" : "连接器"}）`),
      keywords: [plugin.name, plugin.description, ...plugin.skills, "plugin", "插件"],
      badge: "插件"
    });
  }

  for (const skill of ctx.skills) {
    const id = `dyn-skill-${skill.id}`;
    if (seen.has(id)) continue;
    seen.add(id);
    items.push({
      id,
      menuId: "skills",
      anchorId: "customize-skills",
      title: skill.name,
      description: skill.description || skill.path,
      keywords: [skill.name, skill.id, skill.description, skill.path, "skill", "技能"],
      badge: "Skill"
    });
  }

  for (const mem of ctx.memories) {
    const id = `dyn-mem-${mem.path}`;
    if (seen.has(id)) continue;
    seen.add(id);
    items.push({
      id,
      menuId: "instructions",
      anchorId: "customize-memory",
      title: mem.title,
      description: `记忆文件 · ${mem.path}`,
      keywords: [mem.title, mem.path, "memory", "记忆"],
      badge: "记忆"
    });
  }

  return items;
}

/**
 * 在可见设置项与用户已配置动态条目（模型、供应商、MCP、插件、Skills、记忆）中执行检索。
 * 支持空格分隔多词匹配及中英文同义词命中。
 *
 * @author ding.shichen
 */
export function searchSettings(
  rawQuery: string,
  ctx: SettingsSearchContext
): {
  hits: SettingsSearchHit[];
  countByMenu: Partial<Record<SettingsMenuId, number>>;
} {
  const cleanQuery = rawQuery.trim();
  if (!cleanQuery) {
    return { hits: [], countByMenu: {} };
  }

  const tokens = cleanQuery
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);
  const visibleMenus = new Map(getVisibleSettingsMenus(ctx).map((m) => [m.id, m]));

  const allItems = [...STATIC_SEARCH_ITEMS, ...buildDynamicSearchItems(ctx)];
  const hits: SettingsSearchHit[] = [];
  const countByMenu: Partial<Record<SettingsMenuId, number>> = {};

  for (const item of allItems) {
    const menuMeta = visibleMenus.get(item.menuId);
    if (!menuMeta) continue;
    if (item.isVisible && !item.isVisible(ctx)) continue;

    const groupMeta = GROUP_BY_ID.get(menuMeta.groupId);
    if (!groupMeta) continue;

    const titleLower = item.title.toLowerCase();
    const descLower = item.description?.toLowerCase() ?? "";
    const menuLower = menuMeta.label.toLowerCase();
    const groupLower = groupMeta.label.toLowerCase();
    const keywordsJoined = item.keywords.join(" ").toLowerCase();

    let matched = true;
    let score = item.badge ? 0 : 10;

    for (const token of tokens) {
      const inTitle = titleLower.includes(token);
      const inMenu = menuLower.includes(token);
      const inDesc = descLower.includes(token);
      const inKeywords = keywordsJoined.includes(token);
      const inGroup = groupLower.includes(token);

      if (!inTitle && !inMenu && !inDesc && !inKeywords && !inGroup) {
        matched = false;
        break;
      }

      if (inTitle) score += titleLower.startsWith(token) ? 35 : 25;
      if (inKeywords) score += 16;
      if (inMenu) score += 12;
      if (inDesc) score += 8;
      if (inGroup) score += 4;
    }

    if (!matched) continue;

    countByMenu[item.menuId] = (countByMenu[item.menuId] ?? 0) + 1;
    hits.push({
      id: item.id,
      menuId: item.menuId,
      groupId: groupMeta.id,
      groupLabel: groupMeta.label,
      menuLabel: menuMeta.label,
      anchorId: item.anchorId,
      title: item.title,
      description: item.description,
      badge: item.badge,
      titleRanges: findHighlightRanges(item.title, cleanQuery),
      score
    });
  }

  hits.sort((a, b) => b.score - a.score || a.title.localeCompare(b.title, "zh-CN"));
  return { hits, countByMenu };
}
