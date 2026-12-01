import {
  isMaskedMcpValue,
  isSafeMcpEnvReferenceValue,
  isSensitiveMcpKey
} from "./mcp.js";
import type { McpServerConfig, WorkspaceMcpIssue } from "./models.js";

/**
 * 工作区项目级 MCP 配置文件相对路径。
 * @author ding.shichen
 */
export const WORKSPACE_MCP_RELATIVE_PATH = ".tracking-harness/mcp.json";

/**
 * 工作区 `.tracking-harness/mcp.json` 加载结果。
 * @author ding.shichen
 */
export interface WorkspaceMcpLoadResult {
  exists: boolean;
  sourcePath: string;
  servers: McpServerConfig[];
  issues: WorkspaceMcpIssue[];
}

/**
 * 项目级 MCP 连接器的稀疏本机覆盖结构（仅保存用户在本地覆盖的字段）。
 * @author ding.shichen
 */
export type ProjectMcpLocalOverride = Partial<
  Pick<
    McpServerConfig,
    | "name"
    | "description"
    | "transport"
    | "command"
    | "args"
    | "env"
    | "secretEnvKeys"
    | "url"
    | "headers"
    | "secretHeaderKeys"
    | "oauth"
    | "templateId"
    | "enabled"
    | "toolCount"
    | "resourceCount"
    | "promptCount"
    | "lastTestedAt"
    | "lastTestStatus"
    | "lastTestError"
  >
>;

const ENV_TEMPLATE_TOKEN_RE = /\$\{(?:env:)?([A-Za-z_][A-Za-z0-9_]*)\}/g;

const PLAINTEXT_SECRET_VALUE_PATTERNS: readonly RegExp[] = [
  /^(?:Bearer|Basic|Token)\s+(?!\$\{(?:env:)?[A-Za-z_][A-Za-z0-9_]*\}$)\S+/i,
  /\bsk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{8,}\b/,
  /\bgh[pousr]_[A-Za-z0-9]{8,}\b/,
  /\bgithub_pat_[A-Za-z0-9_]{8,}\b/,
  /\bctx7sk-[A-Za-z0-9_-]{6,}\b/,
  /\bxox[baprs]-[A-Za-z0-9-]{8,}\b/,
  /\bAIza[A-Za-z0-9_-]{12,}\b/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\bnpm_[A-Za-z0-9]{12,}\b/,
  /\bglpat-[A-Za-z0-9_-]{12,}\b/,
  /-----BEGIN\s+[A-Z0-9\s]*PRIVATE KEY-----/i,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{6,}\b/,
  /https?:\/\/[^:@\s/]+:[^@\s/]+@/i
];

const SENSITIVE_URL_QUERY_KEYS = new Set([
  "token",
  "api_key",
  "api-key",
  "apikey",
  "key",
  "secret",
  "access_token",
  "auth",
  "password",
  "passwd",
  "pwd",
  "client_secret"
]);

const SENSITIVE_ARG_FLAG_RE =
  /^--?(token|api[-_]?key|apikey|secret|password|passwd|pwd|auth|authorization|bearer|client[-_]?secret)(?:=(.+))?$/i;

const FORBIDDEN_SECRET_ENTRY_KEYS = [
  "apiKey",
  "api_key",
  "token",
  "accessToken",
  "access_token",
  "refreshToken",
  "refresh_token",
  "secret",
  "password",
  "clientSecret",
  "client_secret"
] as const;

function stripUtf8Bom(raw: string): string {
  return raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function sanitizeLabelForMessage(raw: string, fallback = "未命名连接器"): string {
  const trimmed = raw.trim();
  if (!trimmed) return fallback;
  if (looksLikePlaintextSecretValue(trimmed) || isMaskedMcpValue(trimmed)) {
    return fallback;
  }
  return trimmed.slice(0, 64);
}

/**
 * 判断文本值是否疑似包含明文密钥、令牌、私钥或带凭据的 URL。
 * @author ding.shichen
 */
export function looksLikePlaintextSecretValue(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed) return false;
  if (isSafeMcpEnvReferenceValue(trimmed)) return false;
  return PLAINTEXT_SECRET_VALUE_PATTERNS.some((re) => re.test(trimmed));
}

/** 中控镜像编译 protocol 时不带 Node 类型，不能直接写 `process`。 */
function defaultMcpEnvSource(): Readonly<Record<string, string | undefined>> {
  const proc = (globalThis as { process?: { env?: Readonly<Record<string, string | undefined>> } }).process;
  return proc?.env ?? {};
}

/**
 * 在内存中解析 MCP 配置字符串中的 `${VAR}` / `${env:VAR}` 环境变量引用。
 * 纯引用或 `Bearer ${VAR}` 形态在环境变量缺失或为空时返回 `resolved: undefined`。
 *
 * @author ding.shichen
 */
export function resolveMcpEnvTemplateString(
  value: string,
  envSource: Readonly<Record<string, string | undefined>> = defaultMcpEnvSource()
): {
  resolved: string | undefined;
  referencedKeys: string[];
  missingKeys: string[];
  usedSecretValues: string[];
} {
  const referencedKeys: string[] = [];
  const missingKeys: string[] = [];
  const usedSecretValues: string[] = [];

  const trimmed = value.trim();
  if (!trimmed) {
    return { resolved: value, referencedKeys, missingKeys, usedSecretValues };
  }

  let hasTokens = false;
  const resolvedText = value.replace(ENV_TEMPLATE_TOKEN_RE, (_full, varName: string) => {
    hasTokens = true;
    if (!referencedKeys.includes(varName)) {
      referencedKeys.push(varName);
    }
    const envVal = envSource[varName];
    if (typeof envVal === "string" && envVal.length > 0) {
      if (!usedSecretValues.includes(envVal)) {
        usedSecretValues.push(envVal);
      }
      return envVal;
    }
    if (!missingKeys.includes(varName)) {
      missingKeys.push(varName);
    }
    return "";
  });

  if (!hasTokens) {
    return { resolved: value, referencedKeys, missingKeys, usedSecretValues };
  }

  if (isSafeMcpEnvReferenceValue(trimmed) && missingKeys.length > 0) {
    return { resolved: undefined, referencedKeys, missingKeys, usedSecretValues };
  }

  return {
    resolved: resolvedText.trim().length > 0 ? resolvedText : undefined,
    referencedKeys,
    missingKeys,
    usedSecretValues
  };
}

function normalizeTransport(raw: unknown, hasCommand: boolean, hasUrl: boolean): McpServerConfig["transport"] | null {
  if (typeof raw === "string") {
    const clean = raw.trim().toLowerCase();
    if (clean === "stdio") return "stdio";
    if (clean === "sse") return "sse";
    if (clean === "streamable_http" || clean === "http" || clean === "streamable-http") {
      return "streamable_http";
    }
    return null;
  }
  if (hasCommand && !hasUrl) return "stdio";
  if (hasUrl) return "streamable_http";
  return null;
}

function parseKeyList(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const key = item.trim();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(key);
  }
  return out;
}

function validateUrlSecurity(
  rawUrl: string,
  serverId: string,
  serverName: string,
  issues: WorkspaceMcpIssue[]
): string | undefined {
  const trimmed = rawUrl.trim();
  if (!trimmed) return undefined;

  if (looksLikePlaintextSecretValue(trimmed) || isMaskedMcpValue(trimmed)) {
    issues.push({
      code: "plaintext_secret_rejected",
      serverId,
      serverName,
      field: "url",
      message: `项目连接器「${serverName}」的 url 包含疑似明文凭据，已拒绝加载该字段。`
    });
    return undefined;
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    issues.push({
      code: "invalid_server_entry",
      serverId,
      serverName,
      field: "url",
      message: `项目连接器「${serverName}」的 url 格式无效，已忽略该地址。`
    });
    return undefined;
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    issues.push({
      code: "invalid_server_entry",
      serverId,
      serverName,
      field: "url",
      message: `项目连接器「${serverName}」的 url 仅支持 http:// 或 https:// 协议。`
    });
    return undefined;
  }

  if (parsed.username || parsed.password) {
    issues.push({
      code: "plaintext_secret_rejected",
      serverId,
      serverName,
      field: "url",
      message: `项目连接器「${serverName}」的 url 不得内嵌用户名或密码，已拒绝加载该字段。`
    });
    return undefined;
  }

  // 中控镜像只加 DOM、不加 DOM.Iterable，URLSearchParams 没有 entries()。
  let rejectedQuery = false;
  parsed.searchParams.forEach((paramVal, paramKey) => {
    if (rejectedQuery) return;
    const lowerKey = paramKey.trim().toLowerCase();
    const valTrimmed = paramVal.trim();
    if (
      (SENSITIVE_URL_QUERY_KEYS.has(lowerKey) || isSensitiveMcpKey(paramKey)) &&
      valTrimmed !== "" &&
      !isSafeMcpEnvReferenceValue(valTrimmed)
    ) {
      issues.push({
        code: "plaintext_secret_rejected",
        serverId,
        serverName,
        field: "url",
        message: `项目连接器「${serverName}」的 url 查询参数包含明文凭据（${paramKey}），已拒绝加载该地址。`
      });
      rejectedQuery = true;
      return;
    }
    if (looksLikePlaintextSecretValue(valTrimmed)) {
      issues.push({
        code: "plaintext_secret_rejected",
        serverId,
        serverName,
        field: "url",
        message: `项目连接器「${serverName}」的 url 包含疑似明文凭据，已拒绝加载该地址。`
      });
      rejectedQuery = true;
    }
  });
  if (rejectedQuery) return undefined;

  return trimmed;
}

function validateArgsSecurity(
  rawArgs: unknown,
  serverId: string,
  serverName: string,
  issues: WorkspaceMcpIssue[]
): string[] | undefined {
  if (rawArgs === undefined) return undefined;
  if (!Array.isArray(rawArgs)) {
    issues.push({
      code: "invalid_server_entry",
      serverId,
      serverName,
      field: "args",
      message: `项目连接器「${serverName}」的 args 必须为字符串数组。`
    });
    return undefined;
  }

  const normalized: string[] = [];
  for (let i = 0; i < rawArgs.length; i += 1) {
    const item = rawArgs[i];
    if (typeof item !== "string") {
      issues.push({
        code: "invalid_server_entry",
        serverId,
        serverName,
        field: "args",
        message: `项目连接器「${serverName}」的 args 包含非字符串元素，已忽略 args。`
      });
      return undefined;
    }
    normalized.push(item);

    if (looksLikePlaintextSecretValue(item) || isMaskedMcpValue(item)) {
      issues.push({
        code: "plaintext_secret_rejected",
        serverId,
        serverName,
        field: "args",
        message: `项目连接器「${serverName}」的 args 包含疑似明文凭据，已拒绝加载启动参数。`
      });
      return undefined;
    }

    const flagMatch = item.match(SENSITIVE_ARG_FLAG_RE);
    if (flagMatch) {
      const inlineVal = flagMatch[2]?.trim();
      if (inlineVal) {
        if (!isSafeMcpEnvReferenceValue(inlineVal)) {
          issues.push({
            code: "plaintext_secret_rejected",
            serverId,
            serverName,
            field: "args",
            message: `项目连接器「${serverName}」的 args 包含明文凭据参数，已拒绝加载启动参数。`
          });
          return undefined;
        }
      } else if (i + 1 < rawArgs.length && typeof rawArgs[i + 1] === "string") {
        const nextVal = (rawArgs[i + 1] as string).trim();
        if (nextVal && !nextVal.startsWith("-") && !isSafeMcpEnvReferenceValue(nextVal)) {
          issues.push({
            code: "plaintext_secret_rejected",
            serverId,
            serverName,
            field: "args",
            message: `项目连接器「${serverName}」的 args 包含明文凭据参数，已拒绝加载启动参数。`
          });
          return undefined;
        }
      }
    }
  }

  return normalized.length > 0 ? normalized : undefined;
}

function parseProjectKvRecord(
  rawRecord: unknown,
  declaredSecretKeys: readonly string[],
  declaredKeyHints: readonly string[],
  section: "env" | "headers",
  serverId: string,
  serverName: string,
  issues: WorkspaceMcpIssue[]
): { record?: Record<string, string>; secretKeys?: string[] } {
  const out: Record<string, string> = {};
  const secretKeys = new Set<string>(declaredSecretKeys);
  const rejectedKeys = new Set<string>();

  for (const keyHint of declaredKeyHints) {
    if (!keyHint) continue;
    out[keyHint] = "";
    if (isSensitiveMcpKey(keyHint) || declaredSecretKeys.includes(keyHint)) {
      secretKeys.add(keyHint);
    }
  }

  if (rawRecord !== undefined) {
    if (!isPlainObject(rawRecord)) {
      issues.push({
        code: "invalid_server_entry",
        serverId,
        serverName,
        field: section,
        message: `项目连接器「${serverName}」的 ${section} 必须为键值对象。`
      });
    } else {
      for (const [rawKey, rawVal] of Object.entries(rawRecord)) {
        const key = rawKey.trim();
        if (!key) continue;
        if (typeof rawVal !== "string") {
          issues.push({
            code: "invalid_server_entry",
            serverId,
            serverName,
            field: `${section}.${key}`,
            message: `项目连接器「${serverName}」的 ${section}.${key} 值必须为字符串，已忽略该字段。`
          });
          continue;
        }
        const trimmedVal = rawVal.trim();
        const keyIsSensitive = isSensitiveMcpKey(key) || secretKeys.has(key);

        if (isMaskedMcpValue(trimmedVal)) {
          rejectedKeys.add(key);
          issues.push({
            code: "plaintext_secret_rejected",
            serverId,
            serverName,
            field: `${section}.${key}`,
            message: `项目连接器「${serverName}」的 ${section}.${key} 不得填写脱敏掩码或凭据，已拒绝加载该字段。`
          });
          continue;
        }

        if (keyIsSensitive) {
          if (trimmedVal === "" || isSafeMcpEnvReferenceValue(trimmedVal)) {
            secretKeys.add(key);
            out[key] = trimmedVal;
          } else {
            rejectedKeys.add(key);
            issues.push({
              code: "plaintext_secret_rejected",
              serverId,
              serverName,
              field: `${section}.${key}`,
              message: `项目连接器「${serverName}」的 ${section}.${key} 检测到疑似明文凭据，已拒绝加载（请改用 \${环境变量名} 或在本机设置填写）。`
            });
          }
          continue;
        }

        if (looksLikePlaintextSecretValue(trimmedVal)) {
          rejectedKeys.add(key);
          issues.push({
            code: "plaintext_secret_rejected",
            serverId,
            serverName,
            field: `${section}.${key}`,
            message: `项目连接器「${serverName}」的 ${section}.${key} 检测到疑似明文凭据，已拒绝加载该字段。`
          });
          continue;
        }

        out[key] = rawVal;
      }
    }
  }

  for (const sKey of secretKeys) {
    if (!(sKey in out) && !rejectedKeys.has(sKey)) {
      out[sKey] = "";
    }
  }

  const finalSecretKeys = Array.from(secretKeys).filter(
    (sKey) => !rejectedKeys.has(sKey) || declaredSecretKeys.includes(sKey)
  );

  return {
    record: Object.keys(out).length > 0 ? out : undefined,
    secretKeys: finalSecretKeys.length > 0 ? finalSecretKeys : undefined
  };
}

function rejectForbiddenPlaintextFields(
  entry: Record<string, unknown>,
  serverId: string,
  serverName: string,
  issues: WorkspaceMcpIssue[]
): void {
  for (const key of FORBIDDEN_SECRET_ENTRY_KEYS) {
    const raw = entry[key];
    if (typeof raw === "string" && raw.trim() && !isSafeMcpEnvReferenceValue(raw)) {
      issues.push({
        code: "plaintext_secret_rejected",
        serverId,
        serverName,
        field: key,
        message: `项目连接器「${serverName}」包含明文字段 ${key}，已拒绝加载该凭据。`
      });
    }
  }
  if (isPlainObject(entry.oauth)) {
    for (const key of FORBIDDEN_SECRET_ENTRY_KEYS) {
      const raw = entry.oauth[key];
      if (typeof raw === "string" && raw.trim() && !isSafeMcpEnvReferenceValue(raw)) {
        issues.push({
          code: "plaintext_secret_rejected",
          serverId,
          serverName,
          field: `oauth.${key}`,
          message: `项目连接器「${serverName}」的 oauth.${key} 不得包含明文凭据，已拒绝加载该字段。`
        });
      }
    }
  }
}

/**
 * 解析并校验工作区 `.tracking-harness/mcp.json` 内容，严格拦截疑似明文密钥且绝不在异常信息中回显明文。
 * @author ding.shichen
 */
export function parseWorkspaceMcpJson(
  rawText: string,
  sourcePath: string = WORKSPACE_MCP_RELATIVE_PATH
): WorkspaceMcpLoadResult {
  const issues: WorkspaceMcpIssue[] = [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(stripUtf8Bom(rawText));
  } catch {
    return {
      exists: true,
      sourcePath,
      servers: [],
      issues: [
        {
          code: "invalid_json",
          message: "工作区 .tracking-harness/mcp.json 解析失败：JSON 格式无效，已忽略项目级连接器。"
        }
      ]
    };
  }

  let rawEntries: Array<{ idHint?: string; raw: unknown }> = [];
  if (Array.isArray(parsed)) {
    rawEntries = parsed.map((raw) => ({ raw }));
  } else if (isPlainObject(parsed)) {
    const container = parsed.mcpServers ?? parsed.servers;
    if (Array.isArray(container)) {
      rawEntries = container.map((raw) => ({ raw }));
    } else if (isPlainObject(container)) {
      rawEntries = Object.entries(container).map(([idHint, raw]) => ({ idHint, raw }));
    } else {
      return {
        exists: true,
        sourcePath,
        servers: [],
        issues: [
          {
            code: "invalid_schema",
            message:
              "工作区 .tracking-harness/mcp.json 结构无效：应包含 mcpServers 数组/映射或连接器数组。"
          }
        ]
      };
    }
  } else {
    return {
      exists: true,
      sourcePath,
      servers: [],
      issues: [
        {
          code: "invalid_schema",
          message: "工作区 .tracking-harness/mcp.json 顶层必须为 JSON 对象或数组。"
        }
      ]
    };
  }

  const servers: McpServerConfig[] = [];
  const seenIds = new Set<string>();

  for (let idx = 0; idx < rawEntries.length; idx += 1) {
    const { idHint, raw } = rawEntries[idx]!;
    if (!isPlainObject(raw)) {
      issues.push({
        code: "invalid_server_entry",
        serverId: idHint,
        message: `项目连接器条目 #${idx + 1} 必须为对象，已跳过。`
      });
      continue;
    }

    const rawId = typeof raw.id === "string" && raw.id.trim() ? raw.id.trim() : idHint?.trim() ?? "";
    if (!rawId || looksLikePlaintextSecretValue(rawId)) {
      issues.push({
        code: "invalid_server_entry",
        message: `项目连接器条目 #${idx + 1} 缺少有效 id，已跳过。`
      });
      continue;
    }

    const rawName = typeof raw.name === "string" && raw.name.trim() ? raw.name.trim() : rawId;
    const safeName = sanitizeLabelForMessage(rawName, rawId);
    if (seenIds.has(rawId)) {
      issues.push({
        code: "invalid_server_entry",
        serverId: rawId,
        serverName: safeName,
        message: `项目连接器「${safeName}」存在重复 id，已跳过重复项。`
      });
      continue;
    }

    const rawCommand = typeof raw.command === "string" ? raw.command.trim() : "";
    const rawUrl = typeof raw.url === "string" ? raw.url.trim() : "";
    const transport = normalizeTransport(raw.transport, Boolean(rawCommand), Boolean(rawUrl));
    if (!transport) {
      issues.push({
        code: "invalid_server_entry",
        serverId: rawId,
        serverName: safeName,
        field: "transport",
        message: `项目连接器「${safeName}」缺少或包含不支持的 transport，已跳过。`
      });
      continue;
    }

    rejectForbiddenPlaintextFields(raw, rawId, safeName, issues);

    let command: string | undefined;
    if (rawCommand) {
      if (looksLikePlaintextSecretValue(rawCommand) || isMaskedMcpValue(rawCommand)) {
        issues.push({
          code: "plaintext_secret_rejected",
          serverId: rawId,
          serverName: safeName,
          field: "command",
          message: `项目连接器「${safeName}」的 command 包含疑似明文凭据，已拒绝加载。`
        });
      } else {
        command = rawCommand;
      }
    }

    const args = validateArgsSecurity(raw.args, rawId, safeName, issues);
    const url = rawUrl ? validateUrlSecurity(rawUrl, rawId, safeName, issues) : undefined;

    const declaredSecretEnvKeys = parseKeyList(raw.secretEnvKeys);
    const declaredEnvKeyHints = parseKeyList(raw.envKeys);
    const parsedEnv = parseProjectKvRecord(
      raw.env,
      declaredSecretEnvKeys,
      declaredEnvKeyHints,
      "env",
      rawId,
      safeName,
      issues
    );

    const declaredSecretHeaderKeys = parseKeyList(raw.secretHeaderKeys);
    const declaredHeaderKeyHints = parseKeyList(raw.headerKeys);
    const parsedHeaders = parseProjectKvRecord(
      raw.headers,
      declaredSecretHeaderKeys,
      declaredHeaderKeyHints,
      "headers",
      rawId,
      safeName,
      issues
    );

    const description =
      typeof raw.description === "string" && raw.description.trim()
        ? looksLikePlaintextSecretValue(raw.description)
          ? undefined
          : raw.description.trim()
        : undefined;
    const templateId =
      typeof raw.templateId === "string" && raw.templateId.trim() ? raw.templateId.trim() : undefined;
    const enabled = typeof raw.enabled === "boolean" ? raw.enabled : true;

    seenIds.add(rawId);
    servers.push({
      id: rawId,
      name: safeName,
      ...(description ? { description } : {}),
      transport,
      ...(command ? { command } : {}),
      ...(args ? { args } : {}),
      ...(parsedEnv.record ? { env: parsedEnv.record } : {}),
      ...(parsedEnv.secretKeys ? { secretEnvKeys: parsedEnv.secretKeys } : {}),
      ...(url ? { url } : {}),
      ...(parsedHeaders.record ? { headers: parsedHeaders.record } : {}),
      ...(parsedHeaders.secretKeys ? { secretHeaderKeys: parsedHeaders.secretKeys } : {}),
      ...(templateId ? { templateId } : {}),
      enabled,
      toolCount: 0,
      scope: "project",
      sourcePath
    });
  }

  return {
    exists: true,
    sourcePath,
    servers,
    issues
  };
}

function mergeKvMapsPreservingNonEmptyUserValues(
  projectMap?: Record<string, string>,
  userMap?: Record<string, string>
): Record<string, string> | undefined {
  if (!projectMap && !userMap) return undefined;
  const merged: Record<string, string> = {};
  if (projectMap) {
    for (const [key, val] of Object.entries(projectMap)) {
      merged[key] = val;
    }
  }
  if (userMap) {
    for (const [key, val] of Object.entries(userMap)) {
      // 不得用项目文件里的空值覆盖用户已保存的值（尤其是密钥）
      if (val !== "" || !(key in merged)) {
        merged[key] = val;
      }
    }
  }
  return Object.keys(merged).length > 0 ? merged : undefined;
}

function mergeStringKeyUnion(a?: readonly string[], b?: readonly string[]): string[] | undefined {
  const set = new Set<string>([...(a ?? []), ...(b ?? [])]);
  return set.size > 0 ? Array.from(set) : undefined;
}

function mergeSingleProjectServerWithLocal(
  projectServer: McpServerConfig,
  local?: ProjectMcpLocalOverride | McpServerConfig,
  forceLocalOverrideFlag?: boolean
): McpServerConfig {
  if (!local) {
    return {
      ...projectServer,
      scope: "project",
      hasLocalOverride: false,
      sourcePath: projectServer.sourcePath ?? WORKSPACE_MCP_RELATIVE_PATH
    };
  }

  const nextTransport = local.transport ?? projectServer.transport;
  const useStdio = nextTransport === "stdio";
  const mergedEnv = useStdio
    ? mergeKvMapsPreservingNonEmptyUserValues(projectServer.env, local.env)
    : undefined;
  const mergedHeaders = !useStdio
    ? mergeKvMapsPreservingNonEmptyUserValues(projectServer.headers, local.headers)
    : undefined;
  const mergedSecretEnvKeys = useStdio
    ? mergeStringKeyUnion(projectServer.secretEnvKeys, local.secretEnvKeys)
    : undefined;
  const mergedSecretHeaderKeys = !useStdio
    ? mergeStringKeyUnion(projectServer.secretHeaderKeys, local.secretHeaderKeys)
    : undefined;

  const hasOverride =
    forceLocalOverrideFlag !== undefined
      ? forceLocalOverrideFlag
      : hasMeaningfulProjectOverride(local);

  return {
    ...projectServer,
    name: local.name?.trim() ? local.name : projectServer.name,
    description: local.description ?? projectServer.description,
    transport: nextTransport,
    command: useStdio ? (local.command?.trim() ? local.command : projectServer.command) : undefined,
    args: useStdio
      ? local.args && local.args.length > 0
        ? local.args
        : projectServer.args
      : undefined,
    env: mergedEnv,
    secretEnvKeys: mergedSecretEnvKeys,
    url: !useStdio ? (local.url?.trim() ? local.url : projectServer.url) : undefined,
    headers: mergedHeaders,
    secretHeaderKeys: mergedSecretHeaderKeys,
    oauth: local.oauth ?? projectServer.oauth,
    templateId: local.templateId ?? projectServer.templateId,
    enabled: local.enabled ?? projectServer.enabled,
    toolCount: local.toolCount ?? projectServer.toolCount,
    ...((local.resourceCount ?? projectServer.resourceCount) !== undefined
      ? { resourceCount: local.resourceCount ?? projectServer.resourceCount }
      : {}),
    ...((local.promptCount ?? projectServer.promptCount) !== undefined
      ? { promptCount: local.promptCount ?? projectServer.promptCount }
      : {}),
    lastTestedAt: local.lastTestedAt ?? projectServer.lastTestedAt,
    lastTestStatus: local.lastTestStatus ?? projectServer.lastTestStatus,
    lastTestError: local.lastTestError ?? projectServer.lastTestError,
    scope: "project",
    hasLocalOverride: hasOverride,
    sourcePath: projectServer.sourcePath ?? WORKSPACE_MCP_RELATIVE_PATH
  };
}

/**
 * 合并用户持久化 MCP 列表、项目 `.tracking-harness/mcp.json` 定义与当前工作区稀疏覆盖。
 * 保持用户已保存密钥和启停状态不被项目文件的空值或默认状态覆盖。
 *
 * @author ding.shichen
 */
export function mergeProjectAndUserMcpServers(
  userServers: readonly McpServerConfig[],
  projectServers: readonly McpServerConfig[],
  projectOverrides: Readonly<Record<string, ProjectMcpLocalOverride>> = {}
): McpServerConfig[] {
  const projectById = new Map(projectServers.map((s) => [s.id, s]));
  const merged: McpServerConfig[] = [];
  const seenIds = new Set<string>();

  for (const userSrv of userServers) {
    seenIds.add(userSrv.id);
    const projectMatch = projectById.get(userSrv.id);
    if (projectMatch) {
      merged.push(mergeSingleProjectServerWithLocal(projectMatch, userSrv, true));
    } else {
      merged.push(userSrv);
    }
  }

  for (const projSrv of projectServers) {
    if (seenIds.has(projSrv.id)) continue;
    const override = projectOverrides[projSrv.id];
    merged.push(mergeSingleProjectServerWithLocal(projSrv, override));
  }

  return merged;
}

/**
 * 判断项目连接器覆盖记录是否包含任意非空有效字段。
 * @author ding.shichen
 */
export function hasMeaningfulProjectOverride(override?: ProjectMcpLocalOverride | null): boolean {
  if (!override) return false;
  return Object.keys(override).length > 0;
}

function kvDiffersFromBase(
  incoming?: Record<string, string>,
  base?: Record<string, string>
): Record<string, string> | undefined {
  if (!incoming) return undefined;
  const diff: Record<string, string> = {};
  for (const [key, val] of Object.entries(incoming)) {
    const baseVal = base?.[key];
    if (baseVal === undefined) {
      if (val !== "") diff[key] = val;
    } else if (val !== baseVal) {
      diff[key] = val;
    }
  }
  return Object.keys(diff).length > 0 ? diff : undefined;
}

/**
 * 仅提取项目专属连接器相对于 `.tracking-harness/mcp.json` 基础定义的本机差异覆盖；
 * 若完全无差异则返回 `null`，避免把项目文件配置冗余持久化到用户设置中。
 *
 * @author ding.shichen
 */
export function computeProjectMcpOverride(
  projectBase: McpServerConfig,
  incoming: McpServerConfig,
  prevOverride?: ProjectMcpLocalOverride
): ProjectMcpLocalOverride | null {
  const out: ProjectMcpLocalOverride = {};

  if (incoming.enabled !== projectBase.enabled) {
    out.enabled = incoming.enabled;
  }
  if (incoming.name !== projectBase.name && incoming.name.trim()) {
    out.name = incoming.name;
  }
  if ((incoming.description ?? undefined) !== (projectBase.description ?? undefined)) {
    out.description = incoming.description;
  }
  if (incoming.transport !== projectBase.transport) {
    out.transport = incoming.transport;
  }
  if (incoming.transport === "stdio") {
    if ((incoming.command ?? "") !== (projectBase.command ?? "") && incoming.command?.trim()) {
      out.command = incoming.command;
    }
    if (JSON.stringify(incoming.args ?? []) !== JSON.stringify(projectBase.args ?? [])) {
      out.args = incoming.args;
    }
    const diffEnv = kvDiffersFromBase(incoming.env, projectBase.env);
    if (diffEnv) {
      out.env = diffEnv;
    }
    const extraSecretEnv = (incoming.secretEnvKeys ?? []).filter(
      (k) => !(projectBase.secretEnvKeys ?? []).includes(k)
    );
    if (extraSecretEnv.length > 0) {
      out.secretEnvKeys = extraSecretEnv;
    }
  } else {
    if ((incoming.url ?? "") !== (projectBase.url ?? "") && incoming.url?.trim()) {
      out.url = incoming.url;
    }
    const diffHeaders = kvDiffersFromBase(incoming.headers, projectBase.headers);
    if (diffHeaders) {
      out.headers = diffHeaders;
    }
    const extraSecretHeaders = (incoming.secretHeaderKeys ?? []).filter(
      (k) => !(projectBase.secretHeaderKeys ?? []).includes(k)
    );
    if (extraSecretHeaders.length > 0) {
      out.secretHeaderKeys = extraSecretHeaders;
    }
    if (incoming.oauth) {
      out.oauth = incoming.oauth;
    }
  }

  if (incoming.templateId && incoming.templateId !== projectBase.templateId) {
    out.templateId = incoming.templateId;
  }

  const toolCount = incoming.toolCount ?? prevOverride?.toolCount ?? 0;
  const resourceCount = incoming.resourceCount ?? prevOverride?.resourceCount;
  const promptCount = incoming.promptCount ?? prevOverride?.promptCount;
  const lastTestedAt = incoming.lastTestedAt ?? prevOverride?.lastTestedAt;
  const lastTestStatus = incoming.lastTestStatus ?? prevOverride?.lastTestStatus;
  const lastTestError =
    incoming.lastTestStatus === "error"
      ? (incoming.lastTestError ?? prevOverride?.lastTestError)
      : undefined;

  if (toolCount > 0) {
    out.toolCount = toolCount;
  }
  if (resourceCount !== undefined && resourceCount >= 0) {
    out.resourceCount = resourceCount;
  }
  if (promptCount !== undefined && promptCount >= 0) {
    out.promptCount = promptCount;
  }
  if (lastTestedAt) {
    out.lastTestedAt = lastTestedAt;
  }
  if (lastTestStatus) {
    out.lastTestStatus = lastTestStatus;
  }
  if (lastTestError) {
    out.lastTestError = lastTestError;
  }

  return hasMeaningfulProjectOverride(out) ? out : null;
}

/**
 * 剥离仅用于前端/合并视图的瞬态项目作用域字段，便于安全持久化到用户设置仓储。
 * @author ding.shichen
 */
export function stripProjectMcpTransientFields(server: McpServerConfig): McpServerConfig {
  const { scope: _scope, hasLocalOverride: _hasLocal, sourcePath: _src, ...rest } = server;
  return rest;
}
