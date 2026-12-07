import { z } from "zod";
import { McpServerConfigSchema, type McpServerConfig } from "./models.js";

const MCP_SECRET_MASK_GLYPH = "••••";

const ENV_REF_ONLY_PATTERN = /^\$\{(?:env:)?([A-Za-z_][A-Za-z0-9_]*)\}$/;
const AUTH_ENV_REF_PATTERN = /^(?:Bearer|Basic|Token)\s+\$\{(?:env:)?([A-Za-z_][A-Za-z0-9_]*)\}$/i;

/**
 * 判断值是否为安全的环境变量引用（如 `${GITHUB_TOKEN}`、`${env:API_KEY}` 或 `Bearer ${MCP_TOKEN}`）。
 * @author ding.shichen
 */
export function isSafeMcpEnvReferenceValue(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed) return false;
  return ENV_REF_ONLY_PATTERN.test(trimmed) || AUTH_ENV_REF_PATTERN.test(trimmed);
}

const SENSITIVE_KEY_PATTERN =
  /^(authorization|proxy-authorization|cookie|set-cookie|x-api-key|x-auth-token)$/i;
const SENSITIVE_KEY_TOKEN_PATTERN =
  /(token|secret|password|passwd|pwd|api[-_]?key|access[-_]?key|auth|credential|private[-_]?key|signature)/i;
const SENSITIVE_VALUE_PREFIX_PATTERN =
  /^(Bearer\s+\S+|Basic\s+\S+|sk-[A-Za-z0-9_-]{8,}|ghp_[A-Za-z0-9_]{8,}|gho_[A-Za-z0-9_]{8,}|ghu_[A-Za-z0-9_]{8,}|ghs_[A-Za-z0-9_]{8,}|ghr_[A-Za-z0-9_]{8,}|github_pat_[A-Za-z0-9_]{8,}|ctx7sk-[A-Za-z0-9_-]{6,}|xox[baprs]-[A-Za-z0-9-]{8,}|AIza[A-Za-z0-9_-]{12,})/i;

/**
 * 判断 MCP 环境变量或请求头的键名是否属于敏感凭据字段。
 * @author ding.shichen
 */
export function isSensitiveMcpKey(key: string): boolean {
  const trimmed = key.trim();
  if (!trimmed) return false;
  return SENSITIVE_KEY_PATTERN.test(trimmed) || SENSITIVE_KEY_TOKEN_PATTERN.test(trimmed);
}

/**
 * 判断 MCP 配置键值对是否需要脱敏处理（键名匹配、值具有凭据前缀或已被显式标记为敏感字段）。
 * @author ding.shichen
 */
export function isSensitiveMcpEntry(
  key: string,
  value: string,
  explicitSecretKeys?: readonly string[]
): boolean {
  if (explicitSecretKeys?.includes(key)) return true;
  if (isSensitiveMcpKey(key)) return true;
  return SENSITIVE_VALUE_PREFIX_PATTERN.test(value.trim());
}

/**
 * 判断字符串是否已是脱敏掩码占位符。
 * @author ding.shichen
 */
export function isMaskedMcpValue(value: string): boolean {
  return value.includes(MCP_SECRET_MASK_GLYPH);
}

function maskCoreSecret(raw: string): string {
  if (raw.length <= 6) {
    return "••••••";
  }
  if (raw.length <= 12) {
    return `${MCP_SECRET_MASK_GLYPH}${raw.slice(-2)}`;
  }
  return `${raw.slice(0, 4)}${MCP_SECRET_MASK_GLYPH}${raw.slice(-4)}`;
}

/**
 * 对单条 MCP 敏感值进行掩码脱敏，保留协议前缀（如 Bearer）与极短末位提示。
 * @author ding.shichen
 */
export function maskMcpSecretValue(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) return "";
  if (isMaskedMcpValue(trimmed)) return trimmed;
  const bearerMatch = trimmed.match(/^(Bearer\s+)(.+)$/i);
  if (bearerMatch) {
    return `${bearerMatch[1]}${maskCoreSecret(bearerMatch[2]!.trim())}`;
  }
  if (/^Basic\s+/i.test(trimmed)) {
    return "Basic ••••••";
  }
  return maskCoreSecret(trimmed);
}

/**
 * 对键值对记录中的敏感字段执行脱敏，并返回脱敏后对象及被识别为敏感的键列表。
 * @author ding.shichen
 */
export function redactMcpRecord(
  record?: Record<string, string>,
  explicitSecretKeys?: readonly string[]
): { record?: Record<string, string>; secretKeys: string[] } {
  if (!record || Object.keys(record).length === 0) {
    return {
      record: undefined,
      secretKeys: explicitSecretKeys ? [...explicitSecretKeys] : []
    };
  }
  const out: Record<string, string> = {};
  const secretSet = new Set<string>(explicitSecretKeys ?? []);
  for (const [key, value] of Object.entries(record)) {
    const trimmed = value.trim();
    const isEmptyOrEnvRef = trimmed === "" || isSafeMcpEnvReferenceValue(trimmed);
    if (isSensitiveMcpEntry(key, value, explicitSecretKeys)) {
      secretSet.add(key);
      out[key] = isEmptyOrEnvRef ? value : maskMcpSecretValue(value);
    } else {
      out[key] = value;
    }
  }
  return {
    record: out,
    secretKeys: Array.from(secretSet)
  };
}

/**
 * 当客户端提交更新时，若某敏感字段保留掩码占位符，则从已有持久化记录中恢复原明文值。
 * @author ding.shichen
 */
export function restoreMaskedMcpRecord(
  incoming?: Record<string, string>,
  existing?: Record<string, string>
): Record<string, string> | undefined {
  if (!incoming || Object.keys(incoming).length === 0) {
    return undefined;
  }
  const out: Record<string, string> = {};
  for (const [rawKey, rawVal] of Object.entries(incoming)) {
    const key = rawKey.trim();
    if (!key) continue;
    if (isMaskedMcpValue(rawVal)) {
      const prevVal = existing?.[key];
      if (prevVal !== undefined) {
        out[key] = prevVal;
      }
    } else {
      out[key] = rawVal;
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * 返回适合通过 RPC/API 回显给客户端的安全 MCP 配置（所有敏感 env/headers 值均已脱敏）。
 * @author ding.shichen
 */
export function redactMcpServerConfig(server: McpServerConfig): McpServerConfig {
  const envRedacted = redactMcpRecord(server.env, server.secretEnvKeys);
  const headersRedacted = redactMcpRecord(server.headers, server.secretHeaderKeys);
  return {
    ...server,
    ...(envRedacted.record ? { env: envRedacted.record } : { env: undefined }),
    ...(headersRedacted.record ? { headers: headersRedacted.record } : { headers: undefined }),
    ...(envRedacted.secretKeys.length > 0 ? { secretEnvKeys: envRedacted.secretKeys } : {}),
    ...(headersRedacted.secretKeys.length > 0
      ? { secretHeaderKeys: headersRedacted.secretKeys }
      : {})
  };
}

/**
 * 合并客户端提交的 MCP 配置，还原未修改的脱敏掩码值以防止二次保存覆盖真实凭据。
 * @author ding.shichen
 */
export function restoreMaskedMcpSecrets(
  incoming: McpServerConfig,
  existing?: McpServerConfig
): McpServerConfig {
  const restoredEnv =
    incoming.transport === "stdio"
      ? restoreMaskedMcpRecord(incoming.env, existing?.env)
      : undefined;
  const restoredHeaders =
    incoming.transport !== "stdio"
      ? restoreMaskedMcpRecord(incoming.headers, existing?.headers)
      : undefined;

  return {
    ...incoming,
    env: restoredEnv,
    headers: restoredHeaders,
    secretEnvKeys:
      incoming.transport === "stdio" && incoming.secretEnvKeys?.length
        ? incoming.secretEnvKeys
        : undefined,
    secretHeaderKeys:
      incoming.transport !== "stdio" && incoming.secretHeaderKeys?.length
        ? incoming.secretHeaderKeys
        : undefined
  };
}

/**
 * MCP 模板推荐的环境变量或请求头字段提示定义 Schema。
 * @author ding.shichen
 */
export const McpTemplateFieldHintSchema = z.object({
  key: z.string().trim().min(1),
  placeholder: z.string().optional(),
  required: z.boolean().default(false),
  secret: z.boolean().default(true),
  description: z.string().optional()
});
export type McpTemplateFieldHint = z.infer<typeof McpTemplateFieldHintSchema>;

/**
 * MCP 连接器目录分类枚举 Schema。
 * @author ding.shichen
 */
export const McpCatalogCategorySchema = z.enum([
  "docs",
  "filesystem",
  "developer",
  "browser",
  "web",
  "data",
  "custom"
]);
export type McpCatalogCategory = z.infer<typeof McpCatalogCategorySchema>;

/**
 * 内置与组织推荐 MCP 连接器模板数据结构 Schema。
 * @author ding.shichen
 */
export const McpCatalogTemplateSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  description: z.string().default(""),
  category: McpCatalogCategorySchema.default("developer"),
  transport: z.enum(["stdio", "sse", "streamable_http"]),
  command: z.string().optional(),
  args: z.array(z.string()).optional(),
  env: z.record(z.string(), z.string()).optional(),
  url: z.string().optional(),
  headers: z.record(z.string(), z.string()).optional(),
  recommendedEnvKeys: z.array(McpTemplateFieldHintSchema).default([]),
  recommendedHeaderKeys: z.array(McpTemplateFieldHintSchema).default([]),
  source: z.enum(["builtin", "org"]).default("builtin"),
  enabled: z.boolean().default(true)
});
export type McpCatalogTemplate = z.infer<typeof McpCatalogTemplateSchema>;

/**
 * 组织中控发布的推荐 MCP 目录条目数据结构 Schema（敏感 env/headers 仅返回掩码）。
 * @author ding.shichen
 */
export const OrgMcpCatalogItemSchema = z.object({
  id: z.string(),
  orgId: z.string(),
  name: z.string(),
  description: z.string().default(""),
  category: McpCatalogCategorySchema.default("developer"),
  transport: z.enum(["stdio", "sse", "streamable_http"]),
  command: z.string().nullable().optional(),
  args: z.array(z.string()).default([]),
  env: z.record(z.string(), z.string()).default({}),
  secretEnvKeys: z.array(z.string()).default([]),
  url: z.string().nullable().optional(),
  headers: z.record(z.string(), z.string()).default({}),
  secretHeaderKeys: z.array(z.string()).default([]),
  enabled: z.boolean().default(true),
  createdAt: z.string(),
  updatedAt: z.string()
});
export type OrgMcpCatalogItem = z.infer<typeof OrgMcpCatalogItemSchema>;

/**
 * 管理员新增或编辑组织推荐 MCP 目录条目入参 Schema。
 * @author ding.shichen
 */
export const OrgMcpCatalogUpsertInputSchema = z.object({
  id: z.string().optional(),
  name: z.string().trim().min(1).max(80),
  description: z.string().max(500).default(""),
  category: McpCatalogCategorySchema.default("developer"),
  transport: z.enum(["stdio", "sse", "streamable_http"]),
  command: z.string().trim().optional(),
  args: z.array(z.string()).default([]),
  env: z.record(z.string(), z.string()).default({}),
  secretEnvKeys: z.array(z.string()).default([]),
  url: z.string().trim().optional(),
  headers: z.record(z.string(), z.string()).default({}),
  secretHeaderKeys: z.array(z.string()).default([]),
  enabled: z.boolean().default(true)
});
export type OrgMcpCatalogUpsertInput = z.infer<typeof OrgMcpCatalogUpsertInputSchema>;

/**
 * 云沙箱 MCP 安全策略配置数据结构 Schema。
 * @author ding.shichen
 */
export const McpSecurityPolicySchema = z.object({
  allowCustomMcpInSandbox: z.boolean().default(false),
  allowedTransports: z
    .array(z.enum(["stdio", "sse", "streamable_http"]))
    .min(1)
    .default(["stdio", "sse", "streamable_http"]),
  allowedStdioCommands: z.array(z.string()).default([]),
  blockedStdioCommands: z.array(z.string()).default([]),
  allowedRemoteHostPatterns: z.array(z.string()).default([])
});
export type McpSecurityPolicy = z.infer<typeof McpSecurityPolicySchema>;

export const DEFAULT_MCP_SECURITY_POLICY: McpSecurityPolicy = {
  allowCustomMcpInSandbox: false,
  allowedTransports: ["stdio", "sse", "streamable_http"],
  allowedStdioCommands: [],
  blockedStdioCommands: [],
  allowedRemoteHostPatterns: []
};

/**
 * MCP 连通性测试发现的单条工具摘要数据结构 Schema。
 * @author ding.shichen
 */
export const McpDiscoveredToolSummarySchema = z.object({
  name: z.string(),
  description: z.string().default("")
});
export type McpDiscoveredToolSummary = z.infer<typeof McpDiscoveredToolSummarySchema>;

/**
 * MCP 连接器发现的单条资源（含资源模板）摘要数据结构 Schema。
 * @author ding.shichen
 */
export const McpDiscoveredResourceSummarySchema = z.object({
  uri: z.string(),
  name: z.string(),
  title: z.string().optional(),
  description: z.string().default(""),
  mimeType: z.string().optional(),
  isTemplate: z.boolean().optional()
});
export type McpDiscoveredResourceSummary = z.infer<typeof McpDiscoveredResourceSummarySchema>;

/**
 * MCP 提示词模板的单个参数声明摘要 Schema。
 * @author ding.shichen
 */
export const McpPromptArgumentSummarySchema = z.object({
  name: z.string(),
  description: z.string().default(""),
  required: z.boolean().default(false)
});
export type McpPromptArgumentSummary = z.infer<typeof McpPromptArgumentSummarySchema>;

/**
 * MCP 连接器发现的单条提示词模板摘要数据结构 Schema。
 * @author ding.shichen
 */
export const McpDiscoveredPromptSummarySchema = z.object({
  name: z.string(),
  title: z.string().optional(),
  description: z.string().default(""),
  arguments: z.array(McpPromptArgumentSummarySchema).default([])
});
export type McpDiscoveredPromptSummary = z.infer<typeof McpDiscoveredPromptSummarySchema>;

/**
 * MCP 资源读取返回的单个内容块数据结构 Schema。
 * @author ding.shichen
 */
export const McpResourceContentBlockSchema = z.object({
  uri: z.string(),
  mimeType: z.string().optional(),
  text: z.string().optional(),
  blobBase64: z.string().optional(),
  sizeBytes: z.number().int().nonnegative().optional()
});
export type McpResourceContentBlock = z.infer<typeof McpResourceContentBlockSchema>;

/**
 * MCP 提示词渲染消息条目 Schema。
 * @author ding.shichen
 */
export const McpPromptMessageSchema = z.object({
  role: z.enum(["user", "assistant"]),
  text: z.string()
});
export type McpPromptMessage = z.infer<typeof McpPromptMessageSchema>;

/**
 * MCP 提示词获取与展开结果数据结构 Schema。
 * @author ding.shichen
 */
export const McpPromptResultSchema = z.object({
  serverId: z.string(),
  serverName: z.string(),
  name: z.string(),
  description: z.string().optional(),
  messages: z.array(McpPromptMessageSchema).default([]),
  renderedText: z.string()
});
export type McpPromptResult = z.infer<typeof McpPromptResultSchema>;

/**
 * 单个 MCP 连接器已发现的 Resources 与 Prompts 能力快照 Schema。
 * @author ding.shichen
 */
export const McpServerCapabilitiesSnapshotSchema = z.object({
  serverId: z.string(),
  serverName: z.string(),
  enabled: z.boolean(),
  resources: z.array(McpDiscoveredResourceSummarySchema).default([]),
  prompts: z.array(McpDiscoveredPromptSummarySchema).default([]),
  resourcesError: z.string().optional(),
  promptsError: z.string().optional(),
  error: z.string().optional(),
  discoveredAt: z.string()
});
export type McpServerCapabilitiesSnapshot = z.infer<typeof McpServerCapabilitiesSnapshotSchema>;

/**
 * MCP 连通性测试与能力刷新响应数据结构 Schema。
 * @author ding.shichen
 */
export const McpTestResultSchema = z.object({
  ok: z.boolean(),
  latencyMs: z.number().int().nonnegative(),
  toolCount: z.number().int().nonnegative(),
  tools: z.array(McpDiscoveredToolSummarySchema).default([]),
  resourceCount: z.number().int().nonnegative().optional(),
  resources: z.array(McpDiscoveredResourceSummarySchema).optional(),
  resourcesError: z.string().optional(),
  promptCount: z.number().int().nonnegative().optional(),
  prompts: z.array(McpDiscoveredPromptSummarySchema).optional(),
  promptsError: z.string().optional(),
  error: z.string().optional(),
  testedAt: z.string(),
  server: McpServerConfigSchema.optional()
});
export type McpTestResult = z.infer<typeof McpTestResultSchema>;

/**
 * 内置常用 MCP 连接器模板目录，支持一键预填表单并补充凭据后接入。
 * @author ding.shichen
 */
export const BUILTIN_MCP_TEMPLATES: readonly McpCatalogTemplate[] = [
  {
    id: "tpl-context7",
    name: "Context7",
    description: "将最新的开发库文档与代码示例直接拉取到上下文中。",
    category: "docs",
    transport: "stdio",
    command: "npx",
    args: ["-y", "@upstash/context7-mcp"],
    recommendedEnvKeys: [
      {
        key: "CONTEXT7_API_KEY",
        placeholder: "ctx7sk-...",
        required: false,
        secret: true,
        description: "可选的 Context7 API Key，用于提升请求速率上限"
      }
    ],
    recommendedHeaderKeys: [],
    source: "builtin",
    enabled: true
  },
  {
    id: "tpl-filesystem",
    name: "文件系统",
    description: "为授权目录提供受控的读取、搜索和文件检查工具。",
    category: "filesystem",
    transport: "stdio",
    command: "npx",
    args: ["-y", "@modelcontextprotocol/server-filesystem", "."],
    recommendedEnvKeys: [],
    recommendedHeaderKeys: [],
    source: "builtin",
    enabled: true
  },
  {
    id: "tpl-github",
    name: "GitHub",
    description: "通过 MCP 查询 GitHub 仓库、Issue、Pull Request 与代码。",
    category: "developer",
    transport: "stdio",
    command: "npx",
    args: ["-y", "@modelcontextprotocol/server-github"],
    recommendedEnvKeys: [
      {
        key: "GITHUB_PERSONAL_ACCESS_TOKEN",
        placeholder: "ghp_...",
        required: true,
        secret: true,
        description: "GitHub 个人访问令牌"
      }
    ],
    recommendedHeaderKeys: [],
    source: "builtin",
    enabled: true
  },
  {
    id: "tpl-playwright",
    name: "Playwright",
    description: "执行结构化浏览器导航、DOM 无障碍快照与 Web 页面验证。",
    category: "browser",
    transport: "stdio",
    command: "npx",
    args: ["-y", "@playwright/mcp@latest"],
    recommendedEnvKeys: [],
    recommendedHeaderKeys: [],
    source: "builtin",
    enabled: true
  },
  {
    id: "tpl-fetch",
    name: "Fetch",
    description: "抓取外部网页与 API 文档并转换为整洁的 Markdown。",
    category: "web",
    transport: "stdio",
    command: "uvx",
    args: ["mcp-server-fetch"],
    recommendedEnvKeys: [],
    recommendedHeaderKeys: [],
    source: "builtin",
    enabled: true
  },
  {
    id: "tpl-remote-http",
    name: "远程 HTTP MCP",
    description: "使用自定义鉴权请求头连接托管的 Streamable HTTP MCP 服务。",
    category: "custom",
    transport: "streamable_http",
    url: "https://mcp.example.com/mcp",
    recommendedEnvKeys: [],
    recommendedHeaderKeys: [
      {
        key: "Authorization",
        placeholder: "Bearer sk-...",
        required: true,
        secret: true,
        description: "Bearer Token 或自定义 API 鉴权请求头"
      }
    ],
    source: "builtin",
    enabled: true
  }
];

function normalizeStdioCommandToken(cmd: string): string {
  const trimmed = cmd.trim();
  if (!trimmed) return "";
  const base = trimmed.split(/[\\/]/).pop() ?? "";
  return base.toLowerCase().replace(/\.(exe|cmd|bat|ps1)$/i, "");
}

function matchesHostPattern(hostname: string, rawPattern: string): boolean {
  const host = hostname.toLowerCase();
  const pattern = rawPattern.trim().toLowerCase();
  if (!pattern) return false;
  if (pattern.startsWith("*.")) {
    const suffix = pattern.slice(1);
    return host.endsWith(suffix) && host.length > suffix.length;
  }
  return host === pattern;
}

function serverMatchesOrgCatalogItem(
  server: McpServerConfig,
  item: OrgMcpCatalogItem
): boolean {
  if (!item.enabled || server.transport !== item.transport) {
    return false;
  }
  if (server.transport === "stdio") {
    const serverCmd = (server.command ?? "").trim();
    const itemCmd = (item.command ?? "").trim();
    if (!serverCmd || serverCmd !== itemCmd) return false;
    const serverArgs = server.args ?? [];
    const itemArgs = item.args ?? [];
    return (
      serverArgs.length === itemArgs.length &&
      serverArgs.every((arg, idx) => arg === itemArgs[idx])
    );
  }
  const serverUrl = (server.url ?? "").trim();
  const itemUrl = (item.url ?? "").trim();
  return Boolean(serverUrl && itemUrl && serverUrl === itemUrl);
}

/**
 * 校验单个 MCP 连接器配置是否符合组织云沙箱 MCP 安全策略。
 * @author ding.shichen
 */
export function evaluateMcpSandboxPolicy(
  server: McpServerConfig,
  policy?: McpSecurityPolicy | null,
  orgCatalog?: readonly OrgMcpCatalogItem[] | null
): { allowed: boolean; reason?: string } {
  const effectivePolicy = policy ?? DEFAULT_MCP_SECURITY_POLICY;

  if (!effectivePolicy.allowedTransports.includes(server.transport)) {
    return {
      allowed: false,
      reason: `组织沙箱策略已禁用 "${server.transport}" 传输协议（允许：${effectivePolicy.allowedTransports.join(", ")}）。`
    };
  }

  if (effectivePolicy.allowCustomMcpInSandbox === false) {
    const catalog = orgCatalog ?? [];
    const approved = catalog.some((item) => serverMatchesOrgCatalogItem(server, item));
    if (!approved) {
      return {
        allowed: false,
        reason: `组织沙箱策略禁止自定义 MCP 连接器 "${server.name}"（仅允许使用组织已发布的 MCP 目录项）。`
      };
    }
  }

  if (server.transport === "stdio") {
    const cmdName = normalizeStdioCommandToken(server.command ?? "");
    const blocked = effectivePolicy.blockedStdioCommands
      .map(normalizeStdioCommandToken)
      .filter(Boolean);
    if (cmdName && blocked.includes(cmdName)) {
      return {
        allowed: false,
        reason: `组织沙箱策略禁止执行 Stdio MCP 命令 "${cmdName}"。`
      };
    }
    const allowed = effectivePolicy.allowedStdioCommands
      .map(normalizeStdioCommandToken)
      .filter(Boolean);
    if (allowed.length > 0 && (!cmdName || !allowed.includes(cmdName))) {
      return {
        allowed: false,
        reason: `Stdio MCP 命令 "${cmdName || server.command || ""}" 不在组织允许的命令白名单中（${allowed.join(", ")}）。`
      };
    }
  } else if (effectivePolicy.allowedRemoteHostPatterns.length > 0) {
    let hostname = "";
    try {
      hostname = new URL((server.url ?? "").trim()).hostname.toLowerCase();
    } catch {
      hostname = "";
    }
    const matched =
      hostname !== "" &&
      effectivePolicy.allowedRemoteHostPatterns.some((pat) => matchesHostPattern(hostname, pat));
    if (!matched) {
      return {
        allowed: false,
        reason: `组织沙箱策略不允许访问远程 MCP 主机 "${hostname || server.url || ""}"。`
      };
    }
  }

  return { allowed: true };
}

export const CLOUD_CUSTOM_MCP_DISABLED_REASON =
  "云端仅支持使用封装好的一键连接，不支持自定义连接配置。";

export const CLOUD_ONE_CLICK_GITHUB_ID = "github";
export const CLOUD_ONE_CLICK_GITHUB_TEMPLATE_ID = "cloud-one-click:github";
export const DEFAULT_GITHUB_REMOTE_MCP_URL = "https://api.githubcopilot.com/mcp/";
export const DEFAULT_GITHUB_GIT_BASE_URL = "https://github.com";
export const CLOUD_ONE_CLICK_GITHUB_GIT_BASE_URL_KEY = "githubGitBaseUrl";

/**
 * 云端一键连接白名单校验附加选项（支持服务端受信任端点覆盖校验）。
 * @author ding.shichen
 */
export interface CloudOneClickMcpValidationOptions {
  allowedGithubUrl?: string;
}

function normalizeOneClickEndpointUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      return "";
    }
    const cleanPath = parsed.pathname.replace(/\/+$/, "");
    return `${parsed.protocol.toLowerCase()}//${parsed.host.toLowerCase()}${cleanPath}${parsed.search}`;
  } catch {
    return "";
  }
}

/**
 * 构造纯净的云端官方 GitHub 一键连接描述符（不含任何命令、环境变量、自定义头或明文令牌）。
 * @author ding.shichen
 */
export function buildCloudGitHubMcpServerConfig(options?: {
  url?: string;
  enabled?: boolean;
  status?: NonNullable<McpServerConfig["oauth"]>["status"];
  existing?: Partial<McpServerConfig>;
}): McpServerConfig {
  const endpointUrl = options?.url?.trim() || DEFAULT_GITHUB_REMOTE_MCP_URL;
  return {
    id: CLOUD_ONE_CLICK_GITHUB_ID,
    name: "GitHub",
    transport: "streamable_http",
    url: endpointUrl,
    templateId: CLOUD_ONE_CLICK_GITHUB_TEMPLATE_ID,
    oauth: {
      enabled: true,
      scopes: [],
      ...(options?.status ? { status: options.status } : {})
    },
    enabled: options?.enabled ?? true,
    toolCount: options?.existing?.toolCount ?? 0,
    ...(options?.existing?.resourceCount !== undefined
      ? { resourceCount: options.existing.resourceCount }
      : {}),
    ...(options?.existing?.promptCount !== undefined
      ? { promptCount: options.existing.promptCount }
      : {}),
    ...(options?.existing?.lastTestedAt ? { lastTestedAt: options.existing.lastTestedAt } : {}),
    ...(options?.existing?.lastTestStatus
      ? { lastTestStatus: options.existing.lastTestStatus }
      : {}),
    ...(options?.existing?.lastTestError ? { lastTestError: options.existing.lastTestError } : {})
  };
}

/**
 * 判断连接器配置是否属于产品封装好的云端受控一键连接（当前仅严格放行官方 GitHub 远程连接）。
 * 任何伪造端点、自定义请求头/环境变量/命令或缺失授权标识的配置一律返回 false。
 * @author ding.shichen
 */
export function isCloudOneClickMcpServer(
  server: McpServerConfig,
  options?: CloudOneClickMcpValidationOptions
): boolean {
  if (server.id !== CLOUD_ONE_CLICK_GITHUB_ID) return false;
  if (server.templateId !== CLOUD_ONE_CLICK_GITHUB_TEMPLATE_ID) return false;
  if (server.transport !== "streamable_http") return false;
  if (server.command?.trim()) return false;
  if (server.args && server.args.length > 0) return false;
  if (server.env && Object.keys(server.env).length > 0) return false;
  if (server.headers && Object.keys(server.headers).length > 0) return false;
  if (server.oauth?.enabled !== true) return false;

  const actualUrl = normalizeOneClickEndpointUrl(server.url ?? "");
  const expectedUrl = normalizeOneClickEndpointUrl(
    options?.allowedGithubUrl || DEFAULT_GITHUB_REMOTE_MCP_URL
  );
  return Boolean(actualUrl && expectedUrl && actualUrl === expectedUrl);
}

/**
 * 校验单个连接器是否允许进入云端网关与云端沙箱（仅放行受控一键连接）。
 * @author ding.shichen
 */
export function evaluateCloudMcpServer(
  server: McpServerConfig,
  options?: CloudOneClickMcpValidationOptions
): {
  allowed: boolean;
  reason?: string;
} {
  if (isCloudOneClickMcpServer(server, options)) {
    return { allowed: true };
  }
  return {
    allowed: false,
    reason: CLOUD_CUSTOM_MCP_DISABLED_REASON
  };
}

/**
 * 过滤连接器列表，仅保留允许在云端运行的一键连接。
 * @author ding.shichen
 */
export function filterCloudAllowedMcpServers(
  servers: readonly McpServerConfig[],
  options?: CloudOneClickMcpValidationOptions
): McpServerConfig[] {
  return servers.filter((srv) => isCloudOneClickMcpServer(srv, options));
}

/**
 * 检查连接器列表中是否存在云端不允许的自定义或未封装连接。
 * @author ding.shichen
 */
export function hasDisallowedCloudMcpServers(
  servers: readonly McpServerConfig[],
  options?: CloudOneClickMcpValidationOptions
): boolean {
  return servers.some((srv) => !isCloudOneClickMcpServer(srv, options));
}
