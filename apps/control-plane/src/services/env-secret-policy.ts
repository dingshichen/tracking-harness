import type { PlatformRole } from "@tracking-harness/protocol";
import { HttpError } from "../errors.js";

const ENV_NAME_RE = /^[A-Z][A-Z0-9_]{1,127}$/;

/**
 * 严禁作为模型或联网工具供应商 apiKeyEnv 读取的控制面及系统内部敏感环境变量完整名称。
 * @author ding.shichen
 */
const FORBIDDEN_EXACT_ENV_NAMES = new Set([
  "DATABASE_URL",
  "REDIS_URL",
  "PORT",
  "HOST",
  "NODE_ENV",
  "PATH",
  "HOME",
  "USER",
  "USERNAME",
  "SHELL",
  "PWD",
  "LANG",
  "TZ",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
  "PGHOST",
  "PGPORT",
  "PGUSER",
  "PGPASSWORD",
  "PGDATABASE",
  "PGSSLMODE",
  "PGPASSFILE",
  "GITHUB_CLIENT_SECRET",
  "GITHUB_CLIENT_ID",
  "GITHUB_TOKEN",
  "GH_TOKEN",
  "FEISHU_APP_SECRET",
  "FEISHU_WEBHOOK_SECRET",
  "FEISHU_WEBHOOK_URL"
]);

/**
 * 严禁读取的敏感环境变量前缀黑名单。
 * @author ding.shichen
 */
const FORBIDDEN_ENV_PREFIXES = [
  "CONTROL_PLANE_",
  "DATABASE_",
  "DB_",
  "POSTGRES_",
  "PG_",
  "JWT_",
  "HARNESS_",
  "SANDBOX_",
  "REDIS_",
  "AWS_",
  "GCP_",
  "OIDC_",
  "ENCRYPTION_",
  "SESSION_",
  "COOKIE_",
  "AUTH_",
  "ADMIN_",
  "SECRET_",
  "PRIVATE_",
  "PASSWORD_",
  "PASSWD_",
  "SSH_",
  "TLS_",
  "SSL_",
  "NPM_",
  "GIT_"
] as const;

/**
 * 允许用于模型/联网工具供应商密钥的环境变量前缀白名单。
 * @author ding.shichen
 */
const ALLOWED_PROVIDER_ENV_PREFIXES = [
  "LLM_API_KEY_",
  "PROVIDER_API_KEY_",
  "WEB_TOOL_API_KEY_",
  "MODEL_API_KEY_",
  "TH_LLM_",
  "TH_PROVIDER_",
  "TH_WEB_TOOL_",
  "TH_TEST_",
  "OPENAI_",
  "ANTHROPIC_",
  "GEMINI_",
  "GOOGLE_GEMINI_",
  "DEEPSEEK_",
  "DASHSCOPE_",
  "MOONSHOT_",
  "ZHIPU_",
  "OPENROUTER_",
  "SILICONFLOW_",
  "AZURE_OPENAI_",
  "TAVILY_",
  "EXA_",
  "SERPER_",
  "BRAVE_",
  "FIRECRAWL_",
  "JINA_",
  "BOCHA_",
  "PERPLEXITY_"
] as const;

/**
 * 允许精确匹配的标准供应商密钥环境变量名。
 * @author ding.shichen
 */
const ALLOWED_PROVIDER_ENV_EXACT = new Set([
  "OPENAI_API_KEY",
  "ANTHROPIC_API_KEY",
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "DEEPSEEK_API_KEY",
  "DASHSCOPE_API_KEY",
  "MOONSHOT_API_KEY",
  "ZHIPU_API_KEY",
  "OPENROUTER_API_KEY",
  "SILICONFLOW_API_KEY",
  "ARK_API_KEY",
  "TAVILY_API_KEY",
  "EXA_API_KEY",
  "SERPER_API_KEY",
  "BRAVE_API_KEY",
  "FIRECRAWL_API_KEY",
  "JINA_API_KEY",
  "BOCHA_API_KEY",
  "PERPLEXITY_API_KEY"
]);

function isForbiddenEnvName(name: string): boolean {
  if (FORBIDDEN_EXACT_ENV_NAMES.has(name)) {
    return true;
  }
  return FORBIDDEN_ENV_PREFIXES.some((prefix) => name.startsWith(prefix));
}

function getExtraAllowedPrefixes(): string[] {
  const raw = process.env.CONTROL_PLANE_ALLOWED_API_KEY_ENV_PREFIXES?.trim();
  if (!raw) return [];
  return raw
    .split(",")
    .map((item) => item.trim().toUpperCase())
    .filter((prefix) => /^[A-Z][A-Z0-9_]{1,63}_$/.test(prefix) && !isForbiddenEnvName(prefix));
}

/**
 * 校验环境变量名是否在允许的模型/联网工具供应商密钥白名单内，并显式拒绝控制面内部敏感变量。
 * @author ding.shichen
 */
export function isAllowedProviderApiKeyEnvName(rawName: string): boolean {
  const name = rawName.trim();
  if (!name || !ENV_NAME_RE.test(name)) {
    return false;
  }
  if (isForbiddenEnvName(name)) {
    return false;
  }
  if (ALLOWED_PROVIDER_ENV_EXACT.has(name)) {
    return true;
  }
  if (ALLOWED_PROVIDER_ENV_PREFIXES.some((prefix) => name.startsWith(prefix))) {
    return true;
  }
  const extraPrefixes = getExtraAllowedPrefixes();
  return extraPrefixes.some((prefix) => name.startsWith(prefix));
}

/**
 * 校验环境变量名合法性；非法或命敏感黑名单时抛出 400 HttpError。
 * @author ding.shichen
 */
export function assertAllowedProviderApiKeyEnvName(rawName: string): string {
  const normalized = rawName.trim();
  if (!isAllowedProviderApiKeyEnvName(normalized)) {
    throw new HttpError(
      400,
      "INVALID_API_KEY_ENV",
      "环境变量名不在允许的模型或联网工具密钥白名单内，禁止引用控制面敏感环境变量。"
    );
  }
  return normalized;
}

/**
 * 统一校验供应商配置/拉取模型/连通性测试中的 apiKeyEnv 权限与变量名白名单：
 * 1. 仅 platform_admin 允许配置或指定 apiKeyEnv；
 * 2. 变量名必须通过白名单与敏感前缀黑名单校验。
 * @author ding.shichen
 */
export function assertProviderApiKeyEnvAllowed(
  rawName: string,
  options: { platformRole?: PlatformRole }
): string {
  if (options.platformRole !== "platform_admin") {
    throw new HttpError(
      403,
      "PLATFORM_ADMIN_REQUIRED",
      "仅平台管理员可配置或使用服务端环境变量密钥（apiKeyEnv）。"
    );
  }
  return assertAllowedProviderApiKeyEnvName(rawName);
}

/**
 * 安全读取服务端环境变量（仅允许通过白名单校验的变量名，防止历史脏数据外泄控制面内部密钥）。
 * @author ding.shichen
 */
export function resolveSafeProviderEnv(
  rawName: string,
  envLookup?: (key: string) => string | undefined
): string | undefined {
  const normalized = rawName.trim();
  if (!isAllowedProviderApiKeyEnvName(normalized)) {
    return undefined;
  }
  const fn = envLookup ?? ((k: string) => process.env[k]);
  return fn(normalized);
}
