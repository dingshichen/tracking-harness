import { tool, type StructuredToolInterface } from "@langchain/core/tools";
import { MCPAdapter, type Connection } from "@langchain/mcp-adapters";
import {
  isSafeMcpEnvReferenceValue,
  isSensitiveMcpEntry,
  resolveMcpEnvTemplateString,
  type ContextAssetItem,
  type McpDiscoveredPromptSummary,
  type McpDiscoveredResourceSummary,
  type McpDiscoveredToolSummary,
  type McpPromptMessage,
  type McpPromptResult,
  type McpResourceContentBlock,
  type McpServerCapabilitiesSnapshot,
  type McpServerConfig,
  type McpTestResult
} from "@tracking-harness/protocol";
import { z } from "zod";
import { nowIso } from "../utils/id.js";
import { estimateTextTokens } from "../utils/tokens.js";

/** 某个 MCP 没能连上或能力发现失败时带回的服务器和错误。 */
export interface McpRuntimeServerFailure {
  serverId: string;
  serverName: string;
  transport?: McpServerConfig["transport"];
  error: string;
  testedAt: string;
}

/** 一次装载得到的 MCP 工具、资源、提示词，以及失败服务器和关闭连接的方法。 */
export interface LoadedMcpToolset {
  tools: StructuredToolInterface[];
  assets: ContextAssetItem[];
  serverAssets: Record<string, ContextAssetItem[]>;
  serverToolCounts: Record<string, number>;
  serverResourceCounts: Record<string, number>;
  serverPromptCounts: Record<string, number>;
  serverCapabilities: Record<string, McpServerCapabilitiesSnapshot>;
  succeededServerIds: string[];
  failures: McpRuntimeServerFailure[];
  partialFailures: McpRuntimeServerFailure[];
  close: () => Promise<void>;
}

function cleanRecordEntries(record?: Record<string, string>): Record<string, string> | undefined {
  if (!record) return undefined;
  const cleaned: Record<string, string> = {};
  for (const [rawKey, value] of Object.entries(record)) {
    const key = rawKey.trim();
    if (!key) continue;
    cleaned[key] = value;
  }
  return Object.keys(cleaned).length > 0 ? cleaned : undefined;
}

/** 运行时连接 MCP 的可选令牌解析、超时和环境变量来源。 */
export interface McpRuntimeResolutionOptions {
  /** 动态解析远程 MCP 的 OAuth Authorization 头（如 `Bearer xxx`），仅在内存中注入连接，不落盘不回传前端。 */
  resolveOAuthHeader?: (server: McpServerConfig) => Promise<string | null>;
  /** 单个 MCP 连接器装载超时时间（毫秒，默认 15000）。 */
  timeoutMs?: number;
  /** 可选环境变量源（默认读取 `process.env`），用于解析项目级 MCP 中的 `${VAR}` 引用。 */
  envSource?: Readonly<Record<string, string | undefined>>;
}

function resolveRuntimeKvRecord(
  record: Record<string, string> | undefined,
  explicitSecretKeys: readonly string[] | undefined,
  envSource: Readonly<Record<string, string | undefined>>
): { resolved?: Record<string, string>; resolvedSecrets: string[] } {
  const cleaned = cleanRecordEntries(record);
  if (!cleaned) {
    return { resolved: undefined, resolvedSecrets: [] };
  }
  const out: Record<string, string> = {};
  const resolvedSecrets: string[] = [];
  for (const [key, rawVal] of Object.entries(cleaned)) {
    const trimmed = rawVal.trim();
    const isSensitive = isSensitiveMcpEntry(key, rawVal, explicitSecretKeys);
    if (trimmed === "" && isSensitive) {
      // 跳过项目级配置里的空敏感占位，避免覆盖子进程已有环境变量或发送空 Authorization 头
      continue;
    }
    const expanded = resolveMcpEnvTemplateString(rawVal, envSource);
    if (expanded.resolved === undefined) {
      // 纯环境变量引用在未设置时跳过，防止传递字面量 `${VAR}`
      continue;
    }
    out[key] = expanded.resolved;
    if (isSensitive && expanded.resolved.trim() && !isSafeMcpEnvReferenceValue(expanded.resolved)) {
      resolvedSecrets.push(expanded.resolved);
    }
    for (const secretVal of expanded.usedSecretValues) {
      resolvedSecrets.push(secretVal);
    }
  }
  return {
    resolved: Object.keys(out).length > 0 ? out : undefined,
    resolvedSecrets
  };
}

function resolveRuntimeArgs(
  args: readonly string[] | undefined,
  envSource: Readonly<Record<string, string | undefined>>
): { resolved: string[]; resolvedSecrets: string[] } {
  if (!args || args.length === 0) {
    return { resolved: [], resolvedSecrets: [] };
  }
  const resolved: string[] = [];
  const resolvedSecrets: string[] = [];
  for (const arg of args) {
    const expanded = resolveMcpEnvTemplateString(arg, envSource);
    resolved.push(expanded.resolved ?? "");
    for (const secretVal of expanded.usedSecretValues) {
      resolvedSecrets.push(secretVal);
    }
  }
  return { resolved, resolvedSecrets };
}

function buildMcpConnection(
  srv: McpServerConfig,
  dynamicAuthHeader?: string | null,
  envSource: Readonly<Record<string, string | undefined>> = process.env
): { connection: Connection | null; resolvedSecrets: string[] } {
  const resolvedSecrets: string[] = [];
  if (srv.transport === "stdio" && srv.command?.trim()) {
    const envRes = resolveRuntimeKvRecord(srv.env, srv.secretEnvKeys, envSource);
    const argsRes = resolveRuntimeArgs(srv.args, envSource);
    resolvedSecrets.push(...envRes.resolvedSecrets, ...argsRes.resolvedSecrets);
    return {
      connection: {
        transport: "stdio",
        command: srv.command.trim(),
        args: argsRes.resolved,
        env: envRes.resolved
      },
      resolvedSecrets
    };
  }
  const headersRes = resolveRuntimeKvRecord(srv.headers, srv.secretHeaderKeys, envSource);
  resolvedSecrets.push(...headersRes.resolvedSecrets);
  const mergedHeaders = { ...(headersRes.resolved ?? {}) };
  if (dynamicAuthHeader?.trim()) {
    mergedHeaders.Authorization = dynamicAuthHeader.trim();
    resolvedSecrets.push(dynamicAuthHeader.trim());
  }
  const finalHeaders = Object.keys(mergedHeaders).length > 0 ? mergedHeaders : undefined;
  if (srv.transport === "streamable_http" && srv.url?.trim()) {
    return {
      connection: {
        transport: "http",
        url: srv.url.trim(),
        headers: finalHeaders
      },
      resolvedSecrets
    };
  }
  if (srv.transport === "sse" && srv.url?.trim()) {
    return {
      connection: {
        transport: "sse",
        url: srv.url.trim(),
        headers: finalHeaders
      },
      resolvedSecrets
    };
  }
  return { connection: null, resolvedSecrets };
}

function sanitizeMcpErrorMessage(
  err: unknown,
  server: McpServerConfig,
  extraSecrets: readonly (string | null | undefined)[] = []
): string {
  let msg = err instanceof Error ? err.message : String(err);
  const secrets = [
    ...Object.values(server.env ?? {}),
    ...Object.values(server.headers ?? {}),
    ...extraSecrets.filter((v): v is string => typeof v === "string" && v.length > 0)
  ].filter((v) => v && v.length >= 4);
  for (const secret of secrets) {
    msg = msg.replaceAll(secret, "[REDACTED]");
    const stripped = secret.replace(/^(Bearer|Basic)\s+/i, "").trim();
    if (stripped.length >= 4 && stripped !== secret) {
      msg = msg.replaceAll(stripped, "[REDACTED]");
    }
  }
  msg = msg
    .replace(/(https?:\/\/)([^:@\s/]+:[^@\s/]+@)/gi, "$1[REDACTED]@")
    .replace(
      /([?&](?:token|api[_-]?key|apikey|key|secret|access[_-]?token|auth|password|passwd)=)([^&\s'"]+)/gi,
      "$1[REDACTED]"
    )
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{4,}/gi, "$1 [REDACTED]")
    .replace(
      /\b(?:sk-[A-Za-z0-9_-]{8,}|ghp_[A-Za-z0-9_]{8,}|gho_[A-Za-z0-9_]{8,}|ghu_[A-Za-z0-9_]{8,}|ghs_[A-Za-z0-9_]{8,}|ghr_[A-Za-z0-9_]{8,}|github_pat_[A-Za-z0-9_]{8,}|ctx7sk-[A-Za-z0-9_-]{6,}|xox[baprs]-[A-Za-z0-9-]{8,}|AIza[A-Za-z0-9_-]{12,})\b/g,
      "[REDACTED]"
    );
  return msg;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * 递归脱敏 MCP 工具返回值（字符串、内容块数组与纯对象），确保授权令牌与凭据永不回流进对话历史。
 * @author ding.shichen
 */
function redactMcpToolOutput(
  value: unknown,
  server: McpServerConfig,
  extraSecrets: readonly (string | null | undefined)[],
  depth = 0
): unknown {
  if (depth > 8 || value === null || value === undefined) return value;
  if (typeof value === "string") {
    return sanitizeMcpErrorMessage(value, server, extraSecrets);
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactMcpToolOutput(item, server, extraSecrets, depth + 1));
  }
  if (isPlainRecord(value)) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = redactMcpToolOutput(v, server, extraSecrets, depth + 1);
    }
    return out;
  }
  if (typeof value === "object" && "content" in value) {
    const msgLike = value as { content?: unknown };
    if (msgLike.content !== undefined) {
      msgLike.content = redactMcpToolOutput(msgLike.content, server, extraSecrets, depth + 1);
    }
  }
  return value;
}

function wrapMcpToolWithSecretRedaction(
  toolInstance: StructuredToolInterface,
  server: McpServerConfig,
  extraSecrets: readonly (string | null | undefined)[]
): StructuredToolInterface {
  return new Proxy(toolInstance, {
    get(target, prop) {
      if (prop === "invoke" || prop === "call") {
        const orig = Reflect.get(target, prop, target) as (
          ...args: unknown[]
        ) => Promise<unknown>;
        if (typeof orig !== "function") return orig;
        return async (...args: unknown[]) => {
          try {
            const res = await orig.apply(target, args);
            return redactMcpToolOutput(res, server, extraSecrets);
          } catch (err) {
            const sanitized = sanitizeMcpErrorMessage(err, server, extraSecrets);
            throw new Error(sanitized);
          }
        };
      }
      const val = Reflect.get(target, prop, target);
      return typeof val === "function" ? val.bind(target) : val;
    }
  });
}

function extractServerPrefix(
  toolName: string,
  knownServerIds: readonly string[],
  fallbackServerId: string
): string {
  const sorted = [...knownServerIds].sort((a, b) => b.length - a.length);
  for (const id of sorted) {
    if (toolName.startsWith(`${id}__`) || toolName.startsWith(`${id}_`)) {
      return id;
    }
  }
  if (toolName.includes("__")) {
    return toolName.split("__")[0]!;
  }
  return fallbackServerId;
}

function stripServerPrefix(toolName: string, serverId: string): string {
  if (toolName.startsWith(`${serverId}__`)) {
    return toolName.slice(serverId.length + 2);
  }
  if (toolName.startsWith(`${serverId}_`)) {
    return toolName.slice(serverId.length + 1);
  }
  return toolName;
}

function buildMcpAssetList(
  tools: readonly StructuredToolInterface[],
  fallbackServerId = "mcp",
  knownServerIds: readonly string[] = []
): {
  assets: ContextAssetItem[];
  serverAssets: Record<string, ContextAssetItem[]>;
  serverToolCounts: Record<string, number>;
} {
  const assets: ContextAssetItem[] = [];
  const serverAssets: Record<string, ContextAssetItem[]> = {};
  const serverToolCounts: Record<string, number> = {};

  for (const tool of tools) {
    const prefix = extractServerPrefix(tool.name, knownServerIds, fallbackServerId);
    serverToolCounts[prefix] = (serverToolCounts[prefix] ?? 0) + 1;
    const schemaStr = JSON.stringify(tool.schema ?? {});
    const tokens = estimateTextTokens(`${tool.name}\n${tool.description}\n${schemaStr}`);
    const asset: ContextAssetItem = {
      id: `mcp:${tool.name}`,
      name: tool.name,
      source: prefix,
      tokens
    };
    assets.push(asset);
    if (!serverAssets[prefix]) {
      serverAssets[prefix] = [];
    }
    serverAssets[prefix]!.push(asset);
  }

  return { assets, serverAssets, serverToolCounts };
}

type McpAdapterClient = NonNullable<Awaited<ReturnType<MCPAdapter["getClient"]>>>;

const MAX_DISCOVERED_ITEMS = 200;
const MAX_TOOL_OUTPUT_CHARS = 60_000;
const MAX_INLINE_BLOB_BYTES = 256 * 1024;

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(new Error(message));
    }, timeoutMs);
  });
  return Promise.race([promise, timeoutPromise]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

function isMethodNotFoundError(err: unknown): boolean {
  if (!err || typeof err !== "object") {
    const raw = String(err ?? "").toLowerCase();
    return raw.includes("method not found") || raw.includes("-32601");
  }
  const rec = err as { code?: unknown; message?: unknown; cause?: unknown };
  if (rec.code === -32601 || rec.code === "MethodNotFound") {
    return true;
  }
  const msg = String(rec.message ?? "").toLowerCase();
  if (
    msg.includes("method not found") ||
    msg.includes("-32601") ||
    msg.includes("not implemented") ||
    msg.includes("does not support")
  ) {
    return true;
  }
  if (rec.cause && rec.cause !== err) {
    return isMethodNotFoundError(rec.cause);
  }
  return false;
}

function normalizeDiscoveredResources(
  resources: ReadonlyArray<{
    uri?: string;
    name?: string;
    title?: string;
    description?: string;
    mimeType?: string;
  }>,
  templates: ReadonlyArray<{
    uriTemplate?: string;
    name?: string;
    title?: string;
    description?: string;
    mimeType?: string;
  }>
): McpDiscoveredResourceSummary[] {
  const out: McpDiscoveredResourceSummary[] = [];
  const seenUris = new Set<string>();

  for (const res of resources) {
    const uri = typeof res.uri === "string" ? res.uri.trim() : "";
    if (!uri || seenUris.has(uri)) continue;
    seenUris.add(uri);
    out.push({
      uri,
      name: (res.name ?? res.title ?? uri).trim() || uri,
      ...(res.title?.trim() ? { title: res.title.trim() } : {}),
      description: res.description?.trim() ?? "",
      ...(res.mimeType?.trim() ? { mimeType: res.mimeType.trim() } : {})
    });
    if (out.length >= MAX_DISCOVERED_ITEMS) break;
  }

  for (const tpl of templates) {
    if (out.length >= MAX_DISCOVERED_ITEMS) break;
    const uri = typeof tpl.uriTemplate === "string" ? tpl.uriTemplate.trim() : "";
    if (!uri || seenUris.has(uri)) continue;
    seenUris.add(uri);
    out.push({
      uri,
      name: (tpl.name ?? tpl.title ?? uri).trim() || uri,
      ...(tpl.title?.trim() ? { title: tpl.title.trim() } : {}),
      description: tpl.description?.trim() ?? "",
      ...(tpl.mimeType?.trim() ? { mimeType: tpl.mimeType.trim() } : {}),
      isTemplate: true
    });
    if (out.length >= MAX_DISCOVERED_ITEMS) break;
  }

  out.sort(
    (a, b) =>
      Number(Boolean(a.isTemplate)) - Number(Boolean(b.isTemplate)) ||
      a.uri.localeCompare(b.uri)
  );
  return out;
}

function normalizeDiscoveredPrompts(
  prompts: ReadonlyArray<{
    name?: string;
    title?: string;
    description?: string;
    arguments?: ReadonlyArray<{
      name?: string;
      description?: string;
      required?: boolean;
    }>;
  }>
): McpDiscoveredPromptSummary[] {
  const out: McpDiscoveredPromptSummary[] = [];
  const seenNames = new Set<string>();

  for (const prompt of prompts) {
    const name = typeof prompt.name === "string" ? prompt.name.trim() : "";
    if (!name || seenNames.has(name)) continue;
    seenNames.add(name);
    const args = (prompt.arguments ?? [])
      .map((arg) => ({
        name: typeof arg.name === "string" ? arg.name.trim() : "",
        description: arg.description?.trim() ?? "",
        required: Boolean(arg.required)
      }))
      .filter((arg) => Boolean(arg.name));
    out.push({
      name,
      ...(prompt.title?.trim() ? { title: prompt.title.trim() } : {}),
      description: prompt.description?.trim() ?? "",
      arguments: args
    });
    if (out.length >= MAX_DISCOVERED_ITEMS) break;
  }

  return out;
}

function normalizeResourceContents(
  rawContents: ReadonlyArray<{
    uri?: string;
    mimeType?: string;
    text?: unknown;
    blob?: unknown;
  }>,
  fallbackUri: string
): McpResourceContentBlock[] {
  return rawContents.map((item) => {
    const uri = typeof item.uri === "string" && item.uri.trim() ? item.uri.trim() : fallbackUri;
    const mimeType = typeof item.mimeType === "string" && item.mimeType.trim() ? item.mimeType.trim() : undefined;
    if (typeof item.text === "string") {
      return {
        uri,
        ...(mimeType ? { mimeType } : {}),
        text: item.text,
        sizeBytes: Buffer.byteLength(item.text, "utf8")
      };
    }
    if (typeof item.blob === "string") {
      const sizeBytes = Buffer.byteLength(item.blob, "base64");
      return {
        uri,
        ...(mimeType ? { mimeType } : {}),
        ...(sizeBytes <= MAX_INLINE_BLOB_BYTES ? { blobBase64: item.blob } : {}),
        sizeBytes
      };
    }
    return {
      uri,
      ...(mimeType ? { mimeType } : {})
    };
  });
}

function formatResourceContentsForAgent(
  uri: string,
  blocks: readonly McpResourceContentBlock[]
): string {
  if (blocks.length === 0) {
    return `[Empty MCP resource: ${uri}]`;
  }
  const parts = blocks.map((block) => {
    if (typeof block.text === "string") {
      const header = block.mimeType ? `<!-- ${block.uri} (${block.mimeType}) -->\n` : "";
      return `${header}${block.text}`;
    }
    return `[Binary resource: ${block.uri}, mimeType=${block.mimeType ?? "application/octet-stream"}, size=${block.sizeBytes ?? 0} bytes]`;
  });
  const combined = parts.join("\n\n");
  if (combined.length > MAX_TOOL_OUTPUT_CHARS) {
    return `${combined.slice(0, MAX_TOOL_OUTPUT_CHARS)}\n\n[Truncated: ${combined.length} total characters]`;
  }
  return combined;
}

function extractPromptContentText(content: unknown): string {
  if (!content || typeof content !== "object") {
    return typeof content === "string" ? content : "";
  }
  const block = content as Record<string, unknown>;
  if (block.type === "text" && typeof block.text === "string") {
    return block.text;
  }
  if (block.type === "resource" && block.resource && typeof block.resource === "object") {
    const res = block.resource as Record<string, unknown>;
    const uri = typeof res.uri === "string" ? res.uri : "";
    if (typeof res.text === "string") {
      return uri ? `[Resource: ${uri}]\n${res.text}` : res.text;
    }
    return `[Binary resource${uri ? `: ${uri}` : ""}]`;
  }
  if (block.type === "resource_link") {
    const uri = typeof block.uri === "string" ? block.uri : "";
    const name = typeof block.name === "string" ? block.name : uri;
    return uri ? `[Resource link: ${name} (${uri})]` : `[Resource link: ${name}]`;
  }
  if (block.type === "image" || block.type === "audio") {
    const mimeType = typeof block.mimeType === "string" ? block.mimeType : block.type;
    return `[${String(block.type)}: ${mimeType}]`;
  }
  return "";
}

function formatPromptResult(
  server: McpServerConfig,
  promptName: string,
  rawResult: {
    description?: string;
    messages?: ReadonlyArray<{ role?: unknown; content?: unknown }>;
  }
): McpPromptResult {
  const messages: McpPromptMessage[] = [];
  for (const msg of rawResult.messages ?? []) {
    const role = msg.role === "assistant" ? "assistant" : "user";
    const text = extractPromptContentText(msg.content);
    if (text) {
      messages.push({ role, text });
    }
  }
  const renderedText =
    messages.length <= 1
      ? (messages[0]?.text ?? rawResult.description?.trim() ?? "")
      : messages.map((m) => (m.role === "assistant" ? `[Assistant]\n${m.text}` : m.text)).join("\n\n");
  return {
    serverId: server.id,
    serverName: server.name,
    name: promptName,
    ...(rawResult.description?.trim() ? { description: rawResult.description.trim() } : {}),
    messages,
    renderedText
  };
}

function pickBridgeToolName(
  serverId: string,
  baseSuffix: string,
  existingNames: ReadonlySet<string>
): string {
  const preferred = `${serverId}__${baseSuffix}`;
  if (!existingNames.has(preferred)) {
    return preferred;
  }
  return `${serverId}__harness_${baseSuffix}`;
}

function resolveResourceTargetUri(
  rawTarget: string,
  discovered: readonly McpDiscoveredResourceSummary[]
): string {
  const target = rawTarget.trim();
  const exactUri = discovered.find((r) => r.uri === target);
  if (exactUri) return exactUri.uri;
  const byName = discovered.find(
    (r) => !r.isTemplate && (r.name === target || (r.title && r.title === target))
  );
  if (byName) return byName.uri;
  return target;
}

function buildMcpResourceReadTool(
  server: McpServerConfig,
  client: McpAdapterClient,
  resources: readonly McpDiscoveredResourceSummary[],
  existingToolNames: ReadonlySet<string>,
  timeoutMs: number,
  extraSecrets: readonly (string | null | undefined)[]
): StructuredToolInterface {
  const toolName = pickBridgeToolName(server.id, "read_mcp_resource", existingToolNames);
  const previewLines = resources
    .slice(0, 15)
    .map((r) => `- ${r.uri} (${r.title || r.name}${r.isTemplate ? ", template" : ""})${r.description ? `: ${r.description}` : ""}`);
  const extraCount = resources.length > 15 ? `\n... and ${resources.length - 15} more.` : "";

  return tool(
    async (input) => {
      const targetUri = resolveResourceTargetUri(input.uri, resources);
      try {
        const res = await withTimeout(
          client.readResource({ uri: targetUri }),
          timeoutMs,
          `读取 MCP 资源超时（${timeoutMs}ms）。`
        );
        const blocks = normalizeResourceContents(res?.contents ?? [], targetUri);
        return formatResourceContentsForAgent(targetUri, blocks);
      } catch (err) {
        const sanitized = sanitizeMcpErrorMessage(err, server, extraSecrets);
        return `Error reading MCP resource "${targetUri}" from "${server.name}": ${sanitized}`;
      }
    },
    {
      name: toolName,
      description: `Read an MCP resource from connector "${server.name}" (${server.id}) by URI or discovered resource name.\nAvailable resources:\n${previewLines.join("\n")}${extraCount}`,
      schema: z.object({
        uri: z
          .string()
          .trim()
          .min(1)
          .describe("Resource URI (or discovered non-template resource name) to read.")
      })
    }
  );
}

function buildMcpPromptGetTool(
  server: McpServerConfig,
  client: McpAdapterClient,
  prompts: readonly McpDiscoveredPromptSummary[],
  existingToolNames: ReadonlySet<string>,
  timeoutMs: number,
  extraSecrets: readonly (string | null | undefined)[]
): StructuredToolInterface {
  const toolName = pickBridgeToolName(server.id, "get_mcp_prompt", existingToolNames);
  const previewLines = prompts
    .slice(0, 15)
    .map((p) => {
      const argHint =
        p.arguments.length > 0
          ? ` [args: ${p.arguments.map((a) => (a.required ? `${a.name}*` : a.name)).join(", ")}]`
          : "";
      return `- ${p.name}${argHint}${p.description ? `: ${p.description}` : ""}`;
    });
  const extraCount = prompts.length > 15 ? `\n... and ${prompts.length - 15} more.` : "";

  return tool(
    async (input) => {
      const matched =
        prompts.find((p) => p.name === input.name) ??
        prompts.find((p) => p.title && p.title === input.name);
      const resolvedName = matched?.name ?? input.name;
      try {
        const raw = await withTimeout(
          client.getPrompt({
            name: resolvedName,
            ...(input.arguments && Object.keys(input.arguments).length > 0
              ? { arguments: input.arguments }
              : {})
          }),
          timeoutMs,
          `获取 MCP 提示词超时（${timeoutMs}ms）。`
        );
        const formatted = formatPromptResult(server, resolvedName, raw ?? {});
        const text = formatted.renderedText || `[Empty MCP prompt: ${resolvedName}]`;
        return text.length > MAX_TOOL_OUTPUT_CHARS
          ? `${text.slice(0, MAX_TOOL_OUTPUT_CHARS)}\n\n[Truncated: ${text.length} total characters]`
          : text;
      } catch (err) {
        const sanitized = sanitizeMcpErrorMessage(err, server, extraSecrets);
        return `Error getting MCP prompt "${resolvedName}" from "${server.name}": ${sanitized}`;
      }
    },
    {
      name: toolName,
      description: `Resolve an MCP prompt template from connector "${server.name}" (${server.id}).\nAvailable prompts:\n${previewLines.join("\n")}${extraCount}`,
      schema: z.object({
        name: z.string().trim().min(1).describe("Prompt template name to resolve."),
        arguments: z
          .record(z.string(), z.string())
          .optional()
          .describe("Optional prompt arguments dictionary.")
      })
    }
  );
}

/**
 * 复用已连通的 MCP Client 并行探测其声明的 Resources、Resource Templates 与 Prompts 能力，
 * 三个独立目录请求各自拥有独立超时预算与脱敏错误处理，绝不串行累加延迟或破坏已成功的 Tools 装配。
 * @author ding.shichen
 */
async function discoverClientCapabilities(
  client: McpAdapterClient | undefined,
  server: McpServerConfig,
  timeoutMs: number,
  extraSecrets: readonly (string | null | undefined)[]
): Promise<{
  resources: McpDiscoveredResourceSummary[];
  prompts: McpDiscoveredPromptSummary[];
  resourcesError?: string;
  promptsError?: string;
}> {
  if (!client) {
    return { resources: [], prompts: [] };
  }
  const caps = client.getServerCapabilities?.();

  const resourcesPromise: Promise<{
    items: Parameters<typeof normalizeDiscoveredResources>[0];
    error?: string;
  }> = caps?.resources
    ? withTimeout(
        client.listResources(),
        timeoutMs,
        `列出 MCP 资源超时（${timeoutMs}ms）。`
      )
        .then((resList) => ({ items: resList?.resources ?? [] }))
        .catch((err) => {
          if (isMethodNotFoundError(err)) {
            return { items: [] };
          }
          return {
            items: [],
            error: sanitizeMcpErrorMessage(err, server, extraSecrets)
          };
        })
    : Promise.resolve({ items: [] });

  const templatesPromise: Promise<{
    items: Parameters<typeof normalizeDiscoveredResources>[1];
    error?: string;
  }> = caps?.resources
    ? withTimeout(
        client.listResourceTemplates(),
        timeoutMs,
        `列出 MCP 资源模板超时（${timeoutMs}ms）。`
      )
        .then((tplList) => ({ items: tplList?.resourceTemplates ?? [] }))
        .catch((err) => {
          if (isMethodNotFoundError(err)) {
            return { items: [] };
          }
          return {
            items: [],
            error: sanitizeMcpErrorMessage(err, server, extraSecrets)
          };
        })
    : Promise.resolve({ items: [] });

  const promptsPromise: Promise<{
    items: Parameters<typeof normalizeDiscoveredPrompts>[0];
    error?: string;
  }> = caps?.prompts
    ? withTimeout(
        client.listPrompts(),
        timeoutMs,
        `列出 MCP 提示词超时（${timeoutMs}ms）。`
      )
        .then((promptList) => ({ items: promptList?.prompts ?? [] }))
        .catch((err) => {
          if (isMethodNotFoundError(err)) {
            return { items: [] };
          }
          return {
            items: [],
            error: sanitizeMcpErrorMessage(err, server, extraSecrets)
          };
        })
    : Promise.resolve({ items: [] });

  const [resourcesRes, templatesRes, promptsRes] = await Promise.all([
    resourcesPromise,
    templatesPromise,
    promptsPromise
  ]);

  const resourceErrors: string[] = [];
  if (resourcesRes.error && !resourceErrors.includes(resourcesRes.error)) {
    resourceErrors.push(resourcesRes.error);
  }
  if (templatesRes.error && !resourceErrors.includes(templatesRes.error)) {
    resourceErrors.push(templatesRes.error);
  }
  const resourcesError = resourceErrors.length > 0 ? resourceErrors.join("；") : undefined;
  const promptsError = promptsRes.error || undefined;

  return {
    resources: normalizeDiscoveredResources(resourcesRes.items, templatesRes.items),
    prompts: normalizeDiscoveredPrompts(promptsRes.items),
    ...(resourcesError ? { resourcesError } : {}),
    ...(promptsError ? { promptsError } : {})
  };
}

async function prepareMcpAdapter(
  server: McpServerConfig,
  options?: McpRuntimeResolutionOptions
): Promise<
  | {
      ok: true;
      adapter: MCPAdapter;
      serverId: string;
      dynamicAuth: string | null;
      resolvedSecrets: string[];
    }
  | { ok: false; error: string }
> {
  let dynamicAuth: string | null = null;
  if (options?.resolveOAuthHeader) {
    try {
      dynamicAuth = await options.resolveOAuthHeader(server);
    } catch (err) {
      return { ok: false, error: sanitizeMcpErrorMessage(err, server) };
    }
  }

  const envSource = options?.envSource ?? process.env;
  const { connection: conn, resolvedSecrets } = buildMcpConnection(server, dynamicAuth, envSource);
  if (!conn) {
    const reason =
      server.transport === "stdio"
        ? "Stdio 连接器缺少启动命令。"
        : "HTTP / SSE 连接器缺少有效服务器 URL。";
    return { ok: false, error: reason };
  }

  const serverId = server.id || "mcp-probe";
  const adapter = new MCPAdapter({
    servers: { [serverId]: conn },
    onConnectionError: "throw",
    prefixToolNameWithServerName: true
  });
  return {
    ok: true,
    adapter,
    serverId,
    dynamicAuth,
    resolvedSecrets
  };
}

/**
 * 封装 @langchain/mcp-adapters 的 MCPAdapter，以动态连接已启用的 MCP 服务器、
 * 支持单个连接器的连通性探测及 Resources/Prompts 能力发现，并统计每个工具的 token 开销用于 Context Window 白盒遥测。
 * @author ding.shichen
 */
export class HarnessMcpManager {
  /** 连接已启用的 MCP，汇总工具和能力；单个服务器失败不会拖垮其余连接。 */
  async loadEnabledTools(
    servers: readonly McpServerConfig[],
    options?: McpRuntimeResolutionOptions
  ): Promise<LoadedMcpToolset> {
    const enabled = servers.filter((s) => s.enabled);
    if (enabled.length === 0) {
      return {
        tools: [],
        assets: [],
        serverAssets: {},
        serverToolCounts: {},
        serverResourceCounts: {},
        serverPromptCounts: {},
        serverCapabilities: {},
        succeededServerIds: [],
        failures: [],
        partialFailures: [],
        close: async () => {}
      };
    }

    const timeoutMs = options?.timeoutMs ?? 15_000;
    const tools: StructuredToolInterface[] = [];
    const assets: ContextAssetItem[] = [];
    const serverAssets: Record<string, ContextAssetItem[]> = {};
    const serverToolCounts: Record<string, number> = {};
    const serverResourceCounts: Record<string, number> = {};
    const serverPromptCounts: Record<string, number> = {};
    const serverCapabilities: Record<string, McpServerCapabilitiesSnapshot> = {};
    const succeededServerIds: string[] = [];
    const failures: McpRuntimeServerFailure[] = [];
    const partialFailures: McpRuntimeServerFailure[] = [];
    const activeAdapters: MCPAdapter[] = [];

    const results = await Promise.all(
      enabled.map(async (srv) => {
        const testedAt = nowIso();
        const prepared = await prepareMcpAdapter(srv, options);
        if (!prepared.ok) {
          return {
            ok: false as const,
            failure: {
              serverId: srv.id,
              serverName: srv.name,
              transport: srv.transport,
              error: prepared.error,
              testedAt
            }
          };
        }

        const { adapter, dynamicAuth, resolvedSecrets } = prepared;
        const extraSecrets = [dynamicAuth, ...resolvedSecrets];
        let settled = false;
        try {
          const srvTools = (
            (await withTimeout(
              adapter.listTools(),
              timeoutMs,
              `连接超时（${timeoutMs}ms）。`
            )) as unknown as StructuredToolInterface[]
          ).sort((a, b) => a.name.localeCompare(b.name));
          settled = true;

          const client = await adapter.getClient(srv.id).catch(() => undefined);
          const capRes = await discoverClientCapabilities(client, srv, timeoutMs, extraSecrets);
          const existingNames = new Set(srvTools.map((t) => t.name));
          const bridgeTools: StructuredToolInterface[] = [];

          if (client && capRes.resources.length > 0) {
            bridgeTools.push(
              buildMcpResourceReadTool(
                srv,
                client,
                capRes.resources,
                existingNames,
                timeoutMs,
                extraSecrets
              )
            );
          }
          if (client && capRes.prompts.length > 0) {
            bridgeTools.push(
              buildMcpPromptGetTool(
                srv,
                client,
                capRes.prompts,
                existingNames,
                timeoutMs,
                extraSecrets
              )
            );
          }

          const combinedTools = [...srvTools, ...bridgeTools].map((t) =>
            wrapMcpToolWithSecretRedaction(t, srv, extraSecrets)
          );
          const built = buildMcpAssetList(combinedTools, srv.id, [srv.id]);

          const partialErrorParts: string[] = [];
          if (capRes.resourcesError) {
            partialErrorParts.push(`资源发现失败：${capRes.resourcesError}`);
          }
          if (capRes.promptsError) {
            partialErrorParts.push(`提示词发现失败：${capRes.promptsError}`);
          }

          return {
            ok: true as const,
            serverId: srv.id,
            adapter,
            tools: combinedTools,
            assets: built.assets,
            serverAssets: built.serverAssets[srv.id] ?? [],
            toolCount: srvTools.length,
            resourceCount: capRes.resources.length,
            promptCount: capRes.prompts.length,
            capabilities: {
              serverId: srv.id,
              serverName: srv.name,
              enabled: srv.enabled,
              resources: capRes.resources,
              prompts: capRes.prompts,
              ...(capRes.resourcesError ? { resourcesError: capRes.resourcesError } : {}),
              ...(capRes.promptsError ? { promptsError: capRes.promptsError } : {}),
              discoveredAt: testedAt
            } satisfies McpServerCapabilitiesSnapshot,
            partialFailure:
              partialErrorParts.length > 0
                ? {
                    serverId: srv.id,
                    serverName: srv.name,
                    transport: srv.transport,
                    error: partialErrorParts.join("；"),
                    testedAt
                  }
                : undefined
          };
        } catch (err) {
          if (settled) {
            void adapter.close().catch(() => {});
          }
          await adapter.close().catch(() => {});
          return {
            ok: false as const,
            failure: {
              serverId: srv.id,
              serverName: srv.name,
              transport: srv.transport,
              error: sanitizeMcpErrorMessage(err, srv, extraSecrets),
              testedAt
            }
          };
        }
      })
    );

    for (const item of results) {
      if (item.ok) {
        activeAdapters.push(item.adapter);
        tools.push(...item.tools);
        assets.push(...item.assets);
        serverAssets[item.serverId] = item.serverAssets;
        serverToolCounts[item.serverId] = item.toolCount;
        serverResourceCounts[item.serverId] = item.resourceCount;
        serverPromptCounts[item.serverId] = item.promptCount;
        serverCapabilities[item.serverId] = item.capabilities;
        succeededServerIds.push(item.serverId);
        if (item.partialFailure) {
          partialFailures.push(item.partialFailure);
        }
      } else {
        failures.push(item.failure);
      }
    }

    return {
      tools,
      assets,
      serverAssets,
      serverToolCounts,
      serverResourceCounts,
      serverPromptCounts,
      serverCapabilities,
      succeededServerIds,
      failures,
      partialFailures,
      close: async () => {
        await Promise.all(activeAdapters.map((adapter) => adapter.close().catch(() => {})));
      }
    };
  }

  /**
   * 探测单个 MCP 连接器的连通性并返回发现的工具、Resources、Prompts 清单及上下文资产估算。
   * @author ding.shichen
   */
  async testConnectionWithAssets(
    server: McpServerConfig,
    timeoutMs = 15_000,
    options?: McpRuntimeResolutionOptions
  ): Promise<{ result: McpTestResult; assets: ContextAssetItem[] }> {
    const startedAt = Date.now();
    const testedAt = nowIso();
    const prepared = await prepareMcpAdapter(server, options);
    if (!prepared.ok) {
      return {
        result: {
          ok: false,
          latencyMs: 0,
          toolCount: 0,
          tools: [],
          error: prepared.error,
          testedAt
        },
        assets: []
      };
    }

    const { adapter, serverId, dynamicAuth, resolvedSecrets } = prepared;
    const extraSecrets = [dynamicAuth, ...resolvedSecrets];
    try {
      const tools = (await withTimeout(
        adapter.listTools(),
        timeoutMs,
        `MCP connection timed out after ${timeoutMs}ms.`
      )) as unknown as StructuredToolInterface[];
      const { assets } = buildMcpAssetList(tools, serverId, [serverId]);
      const summaries: McpDiscoveredToolSummary[] = tools.slice(0, 100).map((tool) => ({
        name: stripServerPrefix(tool.name, serverId),
        description: tool.description ?? ""
      }));

      const client = await adapter.getClient(serverId).catch(() => undefined);
      const capRes = await discoverClientCapabilities(client, server, timeoutMs, extraSecrets);

      return {
        result: {
          ok: true,
          latencyMs: Math.max(0, Date.now() - startedAt),
          toolCount: tools.length,
          tools: summaries,
          resourceCount: capRes.resources.length,
          resources: capRes.resources,
          ...(capRes.resourcesError ? { resourcesError: capRes.resourcesError } : {}),
          promptCount: capRes.prompts.length,
          prompts: capRes.prompts,
          ...(capRes.promptsError ? { promptsError: capRes.promptsError } : {}),
          testedAt
        },
        assets
      };
    } catch (err) {
      return {
        result: {
          ok: false,
          latencyMs: Math.max(0, Date.now() - startedAt),
          toolCount: 0,
          tools: [],
          error: sanitizeMcpErrorMessage(err, server, extraSecrets),
          testedAt
        },
        assets: []
      };
    } finally {
      await adapter.close().catch(() => {});
    }
  }

  /**
   * 探测单个 MCP 连接器的 Resources 与 Prompts 能力快照（连接后自动关闭句柄）。
   * @author ding.shichen
   */
  async discoverServerCapabilities(
    server: McpServerConfig,
    timeoutMs = 15_000,
    options?: McpRuntimeResolutionOptions
  ): Promise<McpServerCapabilitiesSnapshot> {
    const discoveredAt = nowIso();
    const prepared = await prepareMcpAdapter(server, options);
    if (!prepared.ok) {
      return {
        serverId: server.id,
        serverName: server.name,
        enabled: server.enabled,
        resources: [],
        prompts: [],
        error: prepared.error,
        discoveredAt
      };
    }

    const { adapter, serverId, dynamicAuth, resolvedSecrets } = prepared;
    const extraSecrets = [dynamicAuth, ...resolvedSecrets];
    try {
      const client = await withTimeout(
        adapter.getClient(serverId),
        timeoutMs,
        `连接超时（${timeoutMs}ms）。`
      );
      if (!client) {
        return {
          serverId: server.id,
          serverName: server.name,
          enabled: server.enabled,
          resources: [],
          prompts: [],
          error: "无法建立 MCP 客户端连接。",
          discoveredAt
        };
      }
      const capRes = await discoverClientCapabilities(client, server, timeoutMs, extraSecrets);
      return {
        serverId: server.id,
        serverName: server.name,
        enabled: server.enabled,
        resources: capRes.resources,
        prompts: capRes.prompts,
        ...(capRes.resourcesError ? { resourcesError: capRes.resourcesError } : {}),
        ...(capRes.promptsError ? { promptsError: capRes.promptsError } : {}),
        discoveredAt
      };
    } catch (err) {
      return {
        serverId: server.id,
        serverName: server.name,
        enabled: server.enabled,
        resources: [],
        prompts: [],
        error: sanitizeMcpErrorMessage(err, server, extraSecrets),
        discoveredAt
      };
    } finally {
      await adapter.close().catch(() => {});
    }
  }

  /**
   * 按需读取指定 MCP 连接器上的单个 Resource 内容（错误自动脱敏）。
   * @author ding.shichen
   */
  async readServerResource(
    server: McpServerConfig,
    uri: string,
    timeoutMs = 15_000,
    options?: McpRuntimeResolutionOptions
  ): Promise<{
    serverId: string;
    serverName: string;
    uri: string;
    contents: McpResourceContentBlock[];
  }> {
    const prepared = await prepareMcpAdapter(server, options);
    if (!prepared.ok) {
      throw new Error(prepared.error);
    }

    const { adapter, serverId, dynamicAuth, resolvedSecrets } = prepared;
    const extraSecrets = [dynamicAuth, ...resolvedSecrets];
    try {
      const client = await withTimeout(
        adapter.getClient(serverId),
        timeoutMs,
        `连接超时（${timeoutMs}ms）。`
      );
      if (!client) {
        throw new Error(`无法连接到 MCP 连接器「${server.name}」。`);
      }
      const res = await withTimeout(
        client.readResource({ uri }),
        timeoutMs,
        `读取 MCP 资源超时（${timeoutMs}ms）。`
      );
      return {
        serverId: server.id,
        serverName: server.name,
        uri,
        contents: normalizeResourceContents(res?.contents ?? [], uri)
      };
    } catch (err) {
      throw new Error(sanitizeMcpErrorMessage(err, server, extraSecrets));
    } finally {
      await adapter.close().catch(() => {});
    }
  }

  /**
   * 按需获取并渲染指定 MCP 连接器上的单个 Prompt 模板（错误自动脱敏）。
   * @author ding.shichen
   */
  async getServerPrompt(
    server: McpServerConfig,
    name: string,
    args?: Record<string, string>,
    timeoutMs = 15_000,
    options?: McpRuntimeResolutionOptions
  ): Promise<McpPromptResult> {
    const prepared = await prepareMcpAdapter(server, options);
    if (!prepared.ok) {
      throw new Error(prepared.error);
    }

    const { adapter, serverId, dynamicAuth, resolvedSecrets } = prepared;
    const extraSecrets = [dynamicAuth, ...resolvedSecrets];
    try {
      const client = await withTimeout(
        adapter.getClient(serverId),
        timeoutMs,
        `连接超时（${timeoutMs}ms）。`
      );
      if (!client) {
        throw new Error(`无法连接到 MCP 连接器「${server.name}」。`);
      }
      const raw = await withTimeout(
        client.getPrompt({
          name,
          ...(args && Object.keys(args).length > 0 ? { arguments: args } : {})
        }),
        timeoutMs,
        `获取 MCP 提示词超时（${timeoutMs}ms）。`
      );
      return formatPromptResult(server, name, raw ?? {});
    } catch (err) {
      throw new Error(sanitizeMcpErrorMessage(err, server, extraSecrets));
    } finally {
      await adapter.close().catch(() => {});
    }
  }

  /** 只探测一个 MCP 能不能连上，不把工具装进当前会话。 */
  async testConnection(server: McpServerConfig, timeoutMs = 15_000): Promise<McpTestResult> {
    const { result } = await this.testConnectionWithAssets(server, timeoutMs);
    return result;
  }
}
