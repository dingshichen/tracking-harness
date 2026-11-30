import type { StructuredToolInterface } from "@langchain/core/tools";
import { MCPAdapter, type Connection } from "@langchain/mcp-adapters";
import type {
  ContextAssetItem,
  McpDiscoveredToolSummary,
  McpServerConfig,
  McpTestResult
} from "@tracking-harness/protocol";
import { nowIso } from "../utils/id.js";
import { estimateTextTokens } from "../utils/tokens.js";

export interface McpRuntimeServerFailure {
  serverId: string;
  serverName: string;
  transport?: McpServerConfig["transport"];
  error: string;
  testedAt: string;
}

export interface LoadedMcpToolset {
  tools: StructuredToolInterface[];
  assets: ContextAssetItem[];
  serverAssets: Record<string, ContextAssetItem[]>;
  serverToolCounts: Record<string, number>;
  succeededServerIds: string[];
  failures: McpRuntimeServerFailure[];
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

export interface McpRuntimeResolutionOptions {
  /** 动态解析远程 MCP 的 OAuth Authorization 头（如 `Bearer xxx`），仅在内存中注入连接，不落盘不回传前端。 */
  resolveOAuthHeader?: (server: McpServerConfig) => Promise<string | null>;
  /** 单个 MCP 连接器装载超时时间（毫秒，默认 15000）。 */
  timeoutMs?: number;
}

function buildMcpConnection(
  srv: McpServerConfig,
  dynamicAuthHeader?: string | null
): Connection | null {
  if (srv.transport === "stdio" && srv.command?.trim()) {
    return {
      transport: "stdio",
      command: srv.command.trim(),
      args: srv.args ?? [],
      env: cleanRecordEntries(srv.env)
    };
  }
  const mergedHeaders = cleanRecordEntries(srv.headers) ?? {};
  if (dynamicAuthHeader?.trim()) {
    mergedHeaders.Authorization = dynamicAuthHeader.trim();
  }
  const finalHeaders = Object.keys(mergedHeaders).length > 0 ? mergedHeaders : undefined;
  if (srv.transport === "streamable_http" && srv.url?.trim()) {
    return {
      transport: "http",
      url: srv.url.trim(),
      headers: finalHeaders
    };
  }
  if (srv.transport === "sse" && srv.url?.trim()) {
    return {
      transport: "sse",
      url: srv.url.trim(),
      headers: finalHeaders
    };
  }
  return null;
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
      /\b(?:sk-[A-Za-z0-9_-]{8,}|ghp_[A-Za-z0-9]{8,}|gho_[A-Za-z0-9]{8,}|github_pat_[A-Za-z0-9_]{8,}|ctx7sk-[A-Za-z0-9_-]{6,}|xox[baprs]-[A-Za-z0-9-]{8,}|AIza[A-Za-z0-9_-]{12,})\b/g,
      "[REDACTED]"
    );
  return msg;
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

/**
 * 封装 @langchain/mcp-adapters 的 MCPAdapter，以动态连接已启用的 MCP 服务器、
 * 支持单个连接器的连通性探测，并统计每个工具的 token 开销用于 Context Window 白盒遥测。
 * @author ding.shichen
 */
export class HarnessMcpManager {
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
        succeededServerIds: [],
        failures: [],
        close: async () => {}
      };
    }

    const timeoutMs = options?.timeoutMs ?? 15_000;
    const tools: StructuredToolInterface[] = [];
    const assets: ContextAssetItem[] = [];
    const serverAssets: Record<string, ContextAssetItem[]> = {};
    const serverToolCounts: Record<string, number> = {};
    const succeededServerIds: string[] = [];
    const failures: McpRuntimeServerFailure[] = [];
    const activeAdapters: MCPAdapter[] = [];

    const results = await Promise.all(
      enabled.map(async (srv) => {
        const testedAt = nowIso();
        let dynamicAuth: string | null = null;
        if (options?.resolveOAuthHeader) {
          try {
            dynamicAuth = await options.resolveOAuthHeader(srv);
          } catch (err) {
            return {
              ok: false as const,
              failure: {
                serverId: srv.id,
                serverName: srv.name,
                transport: srv.transport,
                error: sanitizeMcpErrorMessage(err, srv),
                testedAt
              }
            };
          }
        }

        const conn = buildMcpConnection(srv, dynamicAuth);
        if (!conn) {
          const reason =
            srv.transport === "stdio"
              ? "Stdio 连接器缺少启动命令。"
              : "HTTP / SSE 连接器缺少有效服务器 URL。";
          return {
            ok: false as const,
            failure: {
              serverId: srv.id,
              serverName: srv.name,
              transport: srv.transport,
              error: reason,
              testedAt
            }
          };
        }

        const adapter = new MCPAdapter({
          servers: { [srv.id]: conn },
          onConnectionError: "throw",
          prefixToolNameWithServerName: true
        });

        let timer: ReturnType<typeof setTimeout> | null = null;
        let settled = false;
        try {
          const timeoutPromise = new Promise<never>((_resolve, reject) => {
            timer = setTimeout(() => {
              settled = true;
              reject(new Error(`连接超时（${timeoutMs}ms）。`));
            }, timeoutMs);
          });
          const srvTools = (await Promise.race([
            adapter.listTools(),
            timeoutPromise
          ])) as unknown as StructuredToolInterface[];
          settled = true;
          const built = buildMcpAssetList(srvTools, srv.id, [srv.id]);
          return {
            ok: true as const,
            serverId: srv.id,
            adapter,
            tools: srvTools,
            assets: built.assets,
            serverAssets: built.serverAssets[srv.id] ?? [],
            toolCount: srvTools.length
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
              error: sanitizeMcpErrorMessage(err, srv, [dynamicAuth]),
              testedAt
            }
          };
        } finally {
          if (timer) clearTimeout(timer);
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
        succeededServerIds.push(item.serverId);
      } else {
        failures.push(item.failure);
      }
    }

    return {
      tools,
      assets,
      serverAssets,
      serverToolCounts,
      succeededServerIds,
      failures,
      close: async () => {
        await Promise.all(activeAdapters.map((adapter) => adapter.close().catch(() => {})));
      }
    };
  }

  /**
   * 探测单个 MCP 连接器的连通性并返回发现的工具清单及上下文资产估算。
   * @author ding.shichen
   */
  async testConnectionWithAssets(
    server: McpServerConfig,
    timeoutMs = 15_000,
    options?: McpRuntimeResolutionOptions
  ): Promise<{ result: McpTestResult; assets: ContextAssetItem[] }> {
    const startedAt = Date.now();
    const testedAt = nowIso();
    const dynamicAuth = options?.resolveOAuthHeader
      ? await options.resolveOAuthHeader(server).catch(() => null)
      : null;
    const conn = buildMcpConnection(server, dynamicAuth);
    if (!conn) {
      const reason =
        server.transport === "stdio"
          ? "Command is required for stdio transport."
          : "Valid http(s):// Server URL is required for HTTP/SSE transport.";
      return {
        result: {
          ok: false,
          latencyMs: 0,
          toolCount: 0,
          tools: [],
          error: reason,
          testedAt
        },
        assets: []
      };
    }

    const serverId = server.id || "mcp-probe";
    const adapter = new MCPAdapter({
      servers: { [serverId]: conn },
      onConnectionError: "throw",
      prefixToolNameWithServerName: true
    });

    let timer: ReturnType<typeof setTimeout> | null = null;
    try {
      const timeoutPromise = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`MCP connection timed out after ${timeoutMs}ms.`));
        }, timeoutMs);
      });
      const tools = (await Promise.race([
        adapter.listTools(),
        timeoutPromise
      ])) as unknown as StructuredToolInterface[];
      const { assets } = buildMcpAssetList(tools, serverId, [serverId]);
      const summaries: McpDiscoveredToolSummary[] = tools.slice(0, 100).map((tool) => ({
        name: stripServerPrefix(tool.name, serverId),
        description: tool.description ?? ""
      }));

      return {
        result: {
          ok: true,
          latencyMs: Math.max(0, Date.now() - startedAt),
          toolCount: tools.length,
          tools: summaries,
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
          error: sanitizeMcpErrorMessage(err, server, [dynamicAuth]),
          testedAt
        },
        assets: []
      };
    } finally {
      if (timer) clearTimeout(timer);
      await adapter.close().catch(() => {});
    }
  }

  async testConnection(server: McpServerConfig, timeoutMs = 15_000): Promise<McpTestResult> {
    const { result } = await this.testConnectionWithAssets(server, timeoutMs);
    return result;
  }
}
