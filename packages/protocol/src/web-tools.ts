import { z } from "zod";

/**
 * 联网工具供应商类型枚举 Schema（首期对接 DeepSeek，预留多供应商扩展能力）。
 * @author ding.shichen
 */
export const WebToolsProviderTypeSchema = z.enum([
  "deepseek",
  "tavily",
  "exa",
  "brave",
  "jina",
  "firecrawl",
  "custom_http"
]);
/**
 * 联网工具供应商类型。
 * @author ding.shichen
 */
export type WebToolsProviderType = z.infer<typeof WebToolsProviderTypeSchema>;

/**
 * 联网工具供应商凭据来源枚举 Schema。
 * @author ding.shichen
 */
export const WebToolCredentialSourceSchema = z.enum([
  "direct",
  "env",
  "linked_llm_provider"
]);
/**
 * 联网工具供应商凭据来源类型。
 * @author ding.shichen
 */
export type WebToolCredentialSource = z.infer<typeof WebToolCredentialSourceSchema>;

/**
 * 联网内置工具名称枚举 Schema。
 * @author ding.shichen
 */
export const WebToolNameSchema = z.enum(["web_search", "web_fetch"]);
/**
 * 联网内置工具名称类型。
 * @author ding.shichen
 */
export type WebToolName = z.infer<typeof WebToolNameSchema>;

/**
 * 联网工具调用日志状态枚举 Schema。
 * @author ding.shichen
 */
export const WebToolLogStatusSchema = z.enum(["ok", "not_found", "denied", "error"]);
/**
 * 联网工具调用日志状态类型。
 * @author ding.shichen
 */
export type WebToolLogStatus = z.infer<typeof WebToolLogStatusSchema>;

/**
 * 联网供应商能力元信息描述。
 * @author ding.shichen
 */
export interface WebToolsProviderCatalogEntry {
  type: WebToolsProviderType;
  label: string;
  defaultBaseUrl: string;
  supportsSearch: boolean;
  supportsFetch: boolean;
  implemented: boolean;
  supportsLinkedLlmProvider: boolean;
  description: string;
}

/**
 * 内置联网工具供应商目录：描述各供应商默认接入地址、能力与适配状态。
 * @author ding.shichen
 */
export const WEB_TOOLS_PROVIDER_CATALOG: readonly WebToolsProviderCatalogEntry[] = [
  {
    type: "deepseek",
    label: "DeepSeek",
    defaultBaseUrl: "https://api.deepseek.com",
    supportsSearch: true,
    supportsFetch: true,
    implemented: true,
    supportsLinkedLlmProvider: true,
    description: "对接 DeepSeek 独立网页搜索与抓取 API，返回高相关性网页摘要与 Markdown 正文。"
  },
  {
    type: "tavily",
    label: "Tavily",
    defaultBaseUrl: "https://api.tavily.com",
    supportsSearch: true,
    supportsFetch: true,
    implemented: false,
    supportsLinkedLlmProvider: false,
    description: "面向 AI 智能体的实时网页检索与正文提取接口（即将支持）。"
  },
  {
    type: "exa",
    label: "Exa",
    defaultBaseUrl: "https://api.exa.ai",
    supportsSearch: true,
    supportsFetch: true,
    implemented: false,
    supportsLinkedLlmProvider: false,
    description: "基于语义检索的网页搜索与内容抽取服务（即将支持）。"
  },
  {
    type: "brave",
    label: "Brave Search",
    defaultBaseUrl: "https://api.search.brave.com",
    supportsSearch: true,
    supportsFetch: false,
    implemented: false,
    supportsLinkedLlmProvider: false,
    description: "独立网页索引与新闻搜索接口（即将支持）。"
  },
  {
    type: "jina",
    label: "Jina Reader",
    defaultBaseUrl: "https://r.jina.ai",
    supportsSearch: true,
    supportsFetch: true,
    implemented: false,
    supportsLinkedLlmProvider: false,
    description: "专注网页转 Markdown 与搜索解析的服务（即将支持）。"
  },
  {
    type: "firecrawl",
    label: "Firecrawl",
    defaultBaseUrl: "https://api.firecrawl.dev",
    supportsSearch: true,
    supportsFetch: true,
    implemented: false,
    supportsLinkedLlmProvider: false,
    description: "动态网页渲染抓取与结构化提取服务（即将支持）。"
  },
  {
    type: "custom_http",
    label: "自定义 HTTP",
    defaultBaseUrl: "",
    supportsSearch: true,
    supportsFetch: true,
    implemented: false,
    supportsLinkedLlmProvider: false,
    description: "企业内部自建联网搜索与抓取网关适配器（即将支持）。"
  }
];

/**
 * 联网工具供应商摘要信息数据结构 Schema（严禁包含明文 API Key）。
 * @author ding.shichen
 */
export const WebToolProviderSummarySchema = z.object({
  id: z.string(),
  orgId: z.string(),
  name: z.string(),
  type: WebToolsProviderTypeSchema,
  baseUrl: z.string().nullable().optional(),
  credentialSource: WebToolCredentialSourceSchema,
  linkedLlmProviderId: z.string().nullable().optional(),
  linkedLlmProviderName: z.string().nullable().optional(),
  apiKeyMasked: z.string().nullable().optional(),
  apiKeyEnv: z.string().nullable().optional(),
  hasApiKey: z.boolean(),
  extraConfig: z.record(z.string(), z.unknown()).default({}),
  enabled: z.boolean(),
  remark: z.string().nullable().optional(),
  lastCheckedAt: z.string().nullable().optional(),
  lastCheckStatus: z.enum(["ok", "error"]).nullable().optional(),
  lastCheckLatencyMs: z.number().int().nonnegative().nullable().optional(),
  createdAt: z.string(),
  updatedAt: z.string()
});
/**
 * 联网工具供应商摘要信息类型。
 * @author ding.shichen
 */
export type WebToolProviderSummary = z.infer<typeof WebToolProviderSummarySchema>;

/**
 * 新增或更新联网工具供应商请求数据结构 Schema。
 * @author ding.shichen
 */
export const WebToolProviderUpsertInputSchema = z.object({
  name: z.string().trim().min(1).max(80),
  type: WebToolsProviderTypeSchema,
  baseUrl: z.string().trim().optional(),
  credentialSource: WebToolCredentialSourceSchema.default("direct"),
  linkedLlmProviderId: z.string().trim().nullable().optional(),
  apiKey: z.string().optional(),
  apiKeyEnv: z.string().trim().optional(),
  extraConfig: z.record(z.string(), z.unknown()).optional(),
  enabled: z.boolean().default(true),
  remark: z.string().max(500).optional()
});
/**
 * 新增或更新联网工具供应商请求类型。
 * @author ding.shichen
 */
export type WebToolProviderUpsertInput = z.infer<typeof WebToolProviderUpsertInputSchema>;

/**
 * 联网供应商连通性探测结果数据结构 Schema。
 * @author ding.shichen
 */
export const WebToolProviderCheckResultSchema = z.object({
  ok: z.boolean(),
  latencyMs: z.number().int().nonnegative(),
  error: z.string().optional(),
  searchOk: z.boolean().optional(),
  fetchOk: z.boolean().optional()
});
/**
 * 联网供应商连通性探测结果类型。
 * @author ding.shichen
 */
export type WebToolProviderCheckResult = z.infer<typeof WebToolProviderCheckResultSchema>;

/**
 * 组织级联网工具总控与路由策略数据结构 Schema。
 * @author ding.shichen
 */
export const OrgWebToolsSettingsSchema = z.object({
  enabled: z.boolean().default(false),
  searchEnabled: z.boolean().default(true),
  fetchEnabled: z.boolean().default(true),
  defaultSearchProviderId: z.string().nullable().default(null),
  defaultFetchProviderId: z.string().nullable().default(null),
  fallbackSearchProviderIds: z.array(z.string()).default([]),
  fallbackFetchProviderIds: z.array(z.string()).default([]),
  defaultSearchCount: z.number().int().min(1).max(50).default(10),
  defaultLocalization: z.string().max(64).default(""),
  maxFetchContentChars: z.number().int().min(1000).max(200000).default(40000),
  timeoutMs: z.number().int().min(2000).max(120000).default(20000),
  allowDomainPatterns: z.array(z.string()).default([]),
  denyDomainPatterns: z.array(z.string()).default([])
});
/**
 * 组织级联网工具总控与路由策略类型。
 * @author ding.shichen
 */
export type OrgWebToolsSettings = z.infer<typeof OrgWebToolsSettingsSchema>;

/**
 * 默认组织级联网工具配置。
 * @author ding.shichen
 */
export const DEFAULT_ORG_WEB_TOOLS_SETTINGS: OrgWebToolsSettings = OrgWebToolsSettingsSchema.parse({});

/**
 * 组织级联网工具部分更新数据结构 Schema。
 * @author ding.shichen
 */
export const OrgWebToolsSettingsPatchSchema = OrgWebToolsSettingsSchema.partial();
/**
 * 组织级联网工具部分更新类型。
 * @author ding.shichen
 */
export type OrgWebToolsSettingsPatch = z.infer<typeof OrgWebToolsSettingsPatchSchema>;

/**
 * 中控下发至运行时与客户端的非敏感联网工具配置摘要 Schema（不含任何密钥）。
 * @author ding.shichen
 */
export const ManagedWebToolsRuntimeConfigSchema = z.object({
  enabled: z.boolean().default(false),
  searchEnabled: z.boolean().default(false),
  fetchEnabled: z.boolean().default(false),
  gatewayBaseUrl: z.string().optional(),
  searchProviderType: WebToolsProviderTypeSchema.optional(),
  searchProviderName: z.string().optional(),
  fetchProviderType: WebToolsProviderTypeSchema.optional(),
  fetchProviderName: z.string().optional(),
  defaultSearchCount: z.number().int().min(1).max(50).default(10),
  maxFetchContentChars: z.number().int().min(1000).max(200000).default(40000)
});
/**
 * 中控下发至运行时与客户端的非敏感联网工具配置摘要类型。
 * @author ding.shichen
 */
export type ManagedWebToolsRuntimeConfig = z.infer<typeof ManagedWebToolsRuntimeConfigSchema>;

/**
 * 标准化网页搜索请求数据结构 Schema（兼容 DeepSeek Search API 参数）。
 * @author ding.shichen
 */
export const WebSearchRequestSchema = z.object({
  query: z.string().trim().min(1).max(128),
  count: z.number().int().min(1).max(50).optional(),
  oriQuestion: z.string().trim().min(1).max(128).nullable().optional(),
  localization: z.string().max(64).optional(),
  needContent: z.boolean().optional()
});
/**
 * 标准化网页搜索请求类型。
 * @author ding.shichen
 */
export type WebSearchRequest = z.infer<typeof WebSearchRequestSchema>;

/**
 * 标准化单条网页搜索结果数据结构 Schema。
 * @author ding.shichen
 */
export const WebSearchResultItemSchema = z.object({
  title: z.string(),
  url: z.string(),
  snippet: z.string().default(""),
  summary: z.string().optional(),
  content: z.string().optional(),
  score: z.number().optional()
});
/**
 * 标准化单条网页搜索结果类型。
 * @author ding.shichen
 */
export type WebSearchResultItem = z.infer<typeof WebSearchResultItemSchema>;

/**
 * 标准化网页搜索响应数据结构 Schema。
 * @author ding.shichen
 */
export const WebSearchResponseSchema = z.object({
  providerId: z.string(),
  providerType: WebToolsProviderTypeSchema,
  providerName: z.string(),
  query: z.string(),
  results: z.array(WebSearchResultItemSchema),
  latencyMs: z.number().int().nonnegative()
});
/**
 * 标准化网页搜索响应类型。
 * @author ding.shichen
 */
export type WebSearchResponse = z.infer<typeof WebSearchResponseSchema>;

/**
 * 标准化网页抓取请求数据结构 Schema（兼容 DeepSeek Fetch API 参数）。
 * @author ding.shichen
 */
export const WebFetchRequestSchema = z.object({
  url: z.string().trim().min(1).max(8192),
  maxChars: z.number().int().min(500).max(200000).optional()
});
/**
 * 标准化网页抓取请求类型。
 * @author ding.shichen
 */
export type WebFetchRequest = z.infer<typeof WebFetchRequestSchema>;

/**
 * 标准化网页抓取响应数据结构 Schema。
 * @author ding.shichen
 */
export const WebFetchResponseSchema = z.object({
  providerId: z.string(),
  providerType: WebToolsProviderTypeSchema,
  providerName: z.string(),
  url: z.string(),
  title: z.string(),
  content: z.string(),
  truncated: z.boolean().default(false),
  totalChars: z.number().int().nonnegative(),
  latencyMs: z.number().int().nonnegative()
});
/**
 * 标准化网页抓取响应类型。
 * @author ding.shichen
 */
export type WebFetchResponse = z.infer<typeof WebFetchResponseSchema>;

/**
 * 联网工具调用日志明细记录数据结构 Schema。
 * @author ding.shichen
 */
export const WebToolUsageLogRecordSchema = z.object({
  id: z.string(),
  requestId: z.string(),
  orgId: z.string(),
  userId: z.string(),
  userEmail: z.string().optional(),
  workspaceId: z.string(),
  sessionId: z.string().nullable().optional(),
  toolName: WebToolNameSchema,
  providerId: z.string().nullable().optional(),
  providerType: z.string(),
  queryOrDomain: z.string(),
  resultCount: z.number().int().nonnegative(),
  latencyMs: z.number().int().nonnegative(),
  httpStatus: z.number().int(),
  status: WebToolLogStatusSchema,
  errorCode: z.string().nullable().optional(),
  estimatedCostUsd: z.number().nonnegative(),
  callSource: z.enum(["interactive", "routine"]),
  createdAt: z.string()
});
/**
 * 联网工具调用日志明细记录类型。
 * @author ding.shichen
 */
export type WebToolUsageLogRecord = z.infer<typeof WebToolUsageLogRecordSchema>;

/**
 * 联网工具调用聚合统计数据结构 Schema。
 * @author ding.shichen
 */
export const WebToolUsageStatsSchema = z.object({
  range: z.enum(["today", "7d", "30d"]),
  totalRequests: z.number().int().nonnegative(),
  searchRequests: z.number().int().nonnegative(),
  fetchRequests: z.number().int().nonnegative(),
  successCount: z.number().int().nonnegative(),
  notFoundCount: z.number().int().nonnegative(),
  deniedCount: z.number().int().nonnegative(),
  errorCount: z.number().int().nonnegative(),
  successRate: z.number().min(0).max(1),
  avgLatencyMs: z.number().nonnegative(),
  estimatedCostUsd: z.number().nonnegative()
});
/**
 * 联网工具调用聚合统计类型。
 * @author ding.shichen
 */
export type WebToolUsageStats = z.infer<typeof WebToolUsageStatsSchema>;

/**
 * 归一化主机名：去除空白、方括号、转小写并剥离 FQDN 末尾点号（防止 `localhost.` / `blocked.com.` 绕过）。
 * @author ding.shichen
 */
export function normalizeWebHostname(rawHostname: string): string {
  return rawHostname.trim().toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
}

function isRestrictedIpv4Octets(a: number, b: number, c: number, d: number): boolean {
  if (
    !Number.isInteger(a) ||
    !Number.isInteger(b) ||
    !Number.isInteger(c) ||
    !Number.isInteger(d) ||
    a < 0 ||
    a > 255 ||
    b < 0 ||
    b > 255 ||
    c < 0 ||
    c > 255 ||
    d < 0 ||
    d > 255
  ) {
    return true;
  }
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true;
  if (a === 198 && b === 51 && c === 100) return true;
  if (a === 203 && b === 0 && c === 113) return true;
  if (a >= 224) return true;
  return false;
}

function parseDottedIpv4(ip: string): [number, number, number, number] | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  const nums: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number(part);
    if (!Number.isInteger(n) || n < 0 || n > 255) return null;
    nums.push(n);
  }
  return [nums[0]!, nums[1]!, nums[2]!, nums[3]!];
}

function parseIpv6Hextets(rawIp: string): number[] | null {
  const withoutZone = rawIp.split("%")[0] ?? rawIp;
  const lower = withoutZone.trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (!lower.includes(":")) return null;

  let working = lower;
  const lastColon = working.lastIndexOf(":");
  const tail = lastColon >= 0 ? working.slice(lastColon + 1) : "";
  if (tail.includes(".")) {
    const v4 = parseDottedIpv4(tail);
    if (!v4) return null;
    const hi = ((v4[0] << 8) | v4[1]).toString(16);
    const lo = ((v4[2] << 8) | v4[3]).toString(16);
    working = `${working.slice(0, lastColon)}:${hi}:${lo}`;
  }

  const halves = working.split("::");
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(":") : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  if (left.some((p) => !/^[0-9a-f]{1,4}$/.test(p))) return null;
  if (right.some((p) => !/^[0-9a-f]{1,4}$/.test(p))) return null;

  const missing = 8 - (left.length + right.length);
  if (halves.length === 1 && missing !== 0) return null;
  if (halves.length === 2 && missing < 0) return null;

  const full = [...left, ...Array<string>(Math.max(0, missing)).fill("0"), ...right];
  if (full.length !== 8) return null;
  return full.map((part) => Number.parseInt(part, 16));
}

/**
 * 判断 IPv4/IPv6 地址是否属于内网、回环、元数据、CGNAT、文档或保留段
 * （覆盖 IPv4-compatible `::/96`、IPv4-mapped `::ffff:`、IPv4-translated、NAT64 `64:ff9b::`、6to4 `2002::` 与 Teredo）。
 * @author ding.shichen
 */
export function isRestrictedIpAddress(rawIp: string): boolean {
  const cleaned = normalizeWebHostname(rawIp.split("%")[0] ?? rawIp);
  if (!cleaned) return true;

  const v4 = parseDottedIpv4(cleaned);
  if (v4) {
    return isRestrictedIpv4Octets(v4[0], v4[1], v4[2], v4[3]);
  }

  if (cleaned.includes(":")) {
    const h = parseIpv6Hextets(cleaned);
    if (!h) return true;
    if (h.every((x) => x === 0)) return true; // ::
    if (h.slice(0, 7).every((x) => x === 0) && h[7] === 1) return true; // ::1
    if (h.slice(0, 6).every((x) => x === 0)) return true; // ::/96 (IPv4-compatible IPv6，如 ::7f00:1)
    if (h[0] === 0x0064 && h[1] === 0xff9b && h[2] === 0x0001) return true; // RFC 8215 local NAT64
    if (h[0] === 0x2001 && h[1] === 0x0000) return true; // Teredo

    const isV4Mapped = h.slice(0, 5).every((x) => x === 0) && h[5] === 0xffff;
    const isV4Translated = h.slice(0, 4).every((x) => x === 0) && h[4] === 0xffff && h[5] === 0;
    const isNat64 = h[0] === 0x0064 && h[1] === 0xff9b && h.slice(2, 6).every((x) => x === 0);
    if (isV4Mapped || isV4Translated || isNat64) {
      return isRestrictedIpv4Octets(
        (h[6]! >> 8) & 0xff,
        h[6]! & 0xff,
        (h[7]! >> 8) & 0xff,
        h[7]! & 0xff
      );
    }
    if (h[0] === 0x2002) {
      // 6to4: 2002:AABB:CCDD:: -> IPv4 AA.BB.CC.DD
      return isRestrictedIpv4Octets(
        (h[1]! >> 8) & 0xff,
        h[1]! & 0xff,
        (h[2]! >> 8) & 0xff,
        h[2]! & 0xff
      );
    }
    if ((h[0]! & 0xfe00) === 0xfc00) return true; // fc00::/7 ULA (含 fd00:ec2::254)
    if ((h[0]! & 0xffc0) === 0xfe80 || (h[0]! & 0xffc0) === 0xfec0) return true; // link/site local
    if ((h[0]! & 0xff00) === 0xff00) return true; // multicast
    if (h[0] === 0x2001 && h[1] === 0x0db8) return true; // documentation
    return false;
  }

  return false;
}

/**
 * 判断主机名是否属于本机、内网、容器内部服务名或受限 IP 地址（统一剥离 FQDN 尾点号 `.`）。
 * @author ding.shichen
 */
export function isRestrictedHostname(rawHostname: string): boolean {
  const host = normalizeWebHostname(rawHostname);
  if (!host) return true;
  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host === "control-plane" ||
    host === "th-postgres" ||
    host === "th-edge" ||
    host.startsWith("th-sandbox-") ||
    host.startsWith("th-browser-") ||
    host.startsWith("th-control-plane-")
  ) {
    return true;
  }
  if (isRestrictedIpAddress(host)) {
    return true;
  }
  return false;
}

/**
 * 校验浏览器导航目标 URL 协议合法性，严禁导航至 file://、chrome://、javascript:、data: 等危险本地协议。
 * 供协议层、核心工具层（browser_navigate）与本地/沙箱浏览器驱动共同强制执行。
 * @author ding.shichen
 */
export function assertSafeBrowserNavigationUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    throw new Error("URL 不能为空。");
  }
  if (trimmed === "about:blank") return trimmed;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`无效的 URL：${trimmed}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`不允许访问协议 ${parsed.protocol}，仅支持 http/https 网页地址。`);
  }
  return parsed.toString();
}

/**
 * 校验公网 HTTP/HTTPS 网页地址，防止内网 SSRF、云元数据访问及携带凭据的异常 URL。
 * @author ding.shichen
 */
export function validatePublicWebUrl(
  rawUrl: string
): { valid: true; url: URL; hostname: string } | { valid: false; reason: string } {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    return { valid: false, reason: "目标 URL 不能为空。" };
  }
  if (trimmed.length > 8192) {
    return { valid: false, reason: "目标 URL 长度超出 8192 字符上限。" };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { valid: false, reason: "目标 URL 格式无效。" };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { valid: false, reason: "仅允许抓取 http:// 或 https:// 协议地址。" };
  }
  if (parsed.username || parsed.password) {
    return { valid: false, reason: "URL 不允许包含用户名或密码凭据。" };
  }
  const hostname = normalizeWebHostname(parsed.hostname);
  if (!hostname) {
    return { valid: false, reason: "目标 URL 缺少有效主机名。" };
  }
  if (isRestrictedHostname(hostname)) {
    return { valid: false, reason: `禁止访问本地或内网地址：${hostname}` };
  }
  return { valid: true, url: parsed, hostname };
}

/**
 * 判断主机名是否匹配单条域名规则（支持精确匹配与 `*.example.com` 通配符，自动剥离尾点号 `.`）。
 * @author ding.shichen
 */
export function matchDomainPattern(hostname: string, pattern: string): boolean {
  const cleanHost = normalizeWebHostname(hostname);
  const cleanPattern = normalizeWebHostname(pattern);
  if (!cleanHost || !cleanPattern) return false;
  if (cleanPattern === "*") return true;
  if (cleanPattern.startsWith("*.")) {
    const suffix = cleanPattern.slice(2);
    if (!suffix) return false;
    return cleanHost === suffix || cleanHost.endsWith(`.${suffix}`);
  }
  return cleanHost === cleanPattern;
}

/**
 * 评估目标域名是否符合组织允许与禁止域名策略（黑名单优先于白名单）。
 * @author ding.shichen
 */
export function evaluateWebDomainPolicy(
  hostname: string,
  allowPatterns?: readonly string[] | null,
  denyPatterns?: readonly string[] | null
): { allowed: boolean; reason?: string } {
  const cleanHost = normalizeWebHostname(hostname);
  const denies = (denyPatterns ?? []).map((p) => p.trim()).filter(Boolean);
  for (const pattern of denies) {
    if (matchDomainPattern(cleanHost, pattern)) {
      return {
        allowed: false,
        reason: `域名 "${cleanHost}" 已被组织联网黑名单规则（${pattern}）拦截。`
      };
    }
  }
  const allows = (allowPatterns ?? []).map((p) => p.trim()).filter(Boolean);
  if (allows.length > 0 && !allows.some((p) => matchDomainPattern(cleanHost, p))) {
    return {
      allowed: false,
      reason: `域名 "${cleanHost}" 不在组织允许访问的联网域名白名单内。`
    };
  }
  return { allowed: true };
}
