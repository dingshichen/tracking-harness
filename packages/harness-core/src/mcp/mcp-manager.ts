import type { StructuredToolInterface } from "@langchain/core/tools";
import { MCPAdapter, type Connection } from "@langchain/mcp-adapters";
import type { ContextAssetItem, McpServerConfig } from "@tracking-harness/protocol";
import { estimateTextTokens } from "../utils/tokens.js";

export interface LoadedMcpToolset {
  tools: StructuredToolInterface[];
  assets: ContextAssetItem[];
  serverToolCounts: Record<string, number>;
  close: () => Promise<void>;
}

/**
 * 封装 @langchain/mcp-adapters 的 MCPAdapter，以动态连接已启用的 MCP 服务器
 * 并统计每个工具的 token 开销，用于 Context Window 白盒遥测。
 */
export class HarnessMcpManager {
  async loadEnabledTools(servers: readonly McpServerConfig[]): Promise<LoadedMcpToolset> {
    const enabled = servers.filter((s) => s.enabled);
    if (enabled.length === 0) {
      return {
        tools: [],
        assets: [],
        serverToolCounts: {},
        close: async () => {}
      };
    }

    const connections: Record<string, Connection> = {};
    for (const srv of enabled) {
      if (srv.transport === "stdio" && srv.command) {
        connections[srv.id] = {
          transport: "stdio",
          command: srv.command,
          args: srv.args ?? [],
          env: srv.env
        };
      } else if (srv.transport === "streamable_http" && srv.url) {
        connections[srv.id] = {
          transport: "http",
          url: srv.url,
          headers: srv.headers
        };
      } else if (srv.transport === "sse" && srv.url) {
        connections[srv.id] = {
          transport: "sse",
          url: srv.url,
          headers: srv.headers
        };
      }
    }

    if (Object.keys(connections).length === 0) {
      return {
        tools: [],
        assets: [],
        serverToolCounts: {},
        close: async () => {}
      };
    }

    const adapter = new MCPAdapter({
      servers: connections,
      onConnectionError: "ignore",
      prefixToolNameWithServerName: true
    });

    try {
      const tools = (await adapter.listTools()) as unknown as StructuredToolInterface[];
      const assets: ContextAssetItem[] = [];
      const serverToolCounts: Record<string, number> = {};

      for (const tool of tools) {
        const prefix = tool.name.includes("__") ? tool.name.split("__")[0]! : "mcp";
        serverToolCounts[prefix] = (serverToolCounts[prefix] ?? 0) + 1;
        const schemaStr = JSON.stringify(tool.schema ?? {});
        const tokens = estimateTextTokens(`${tool.name}\n${tool.description}\n${schemaStr}`);
        assets.push({
          id: `mcp:${tool.name}`,
          name: tool.name,
          source: prefix,
          tokens
        });
      }

      return {
        tools,
        assets,
        serverToolCounts,
        close: async () => {
          await adapter.close();
        }
      };
    } catch {
      await adapter.close().catch(() => {});
      return {
        tools: [],
        assets: [],
        serverToolCounts: {},
        close: async () => {}
      };
    }
  }
}
